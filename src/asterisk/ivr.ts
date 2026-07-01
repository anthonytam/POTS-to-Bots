import type { Channel, Client } from "ari-client";
import type { Logger } from "../logging/logger.js";
import type { AppConfig, ChannelConfig } from "../config/schema.js";

export interface IvrResult {
  digit: string;
  channel: ChannelConfig;
}

/**
 * Buffers DTMF digits arriving on a channel and lets callers await the next
 * one with or without a timeout.
 */
class DtmfCollector {
  private readonly queue: string[] = [];
  private waiter: ((digit: string) => void) | null = null;
  private readonly handler: (event: { digit?: string }) => void;

  constructor(private readonly channel: Channel) {
    this.handler = (event) => {
      const digit = event?.digit;
      if (!digit) {
        return;
      }
      if (this.waiter) {
        const resolve = this.waiter;
        this.waiter = null;
        resolve(digit);
      } else {
        this.queue.push(digit);
      }
    };
    this.channel.on("ChannelDtmfReceived", this.handler);
  }

  /** Waits indefinitely for the next digit. */
  wait(): Promise<string> {
    const buffered = this.queue.shift();
    if (buffered !== undefined) {
      return Promise.resolve(buffered);
    }
    return new Promise<string>((resolve) => {
      this.waiter = resolve;
    });
  }

  /** Cancels a pending wait() without consuming a queued digit. */
  cancelWait(): void {
    this.waiter = null;
  }

  /** Waits up to timeoutMs for a digit. Resolves null on timeout. */
  next(timeoutMs: number): Promise<string | null> {
    const buffered = this.queue.shift();
    if (buffered !== undefined) {
      return Promise.resolve(buffered);
    }
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve(null);
      }, timeoutMs);

      this.waiter = (digit: string) => {
        clearTimeout(timer);
        resolve(digit);
      };
    });
  }

  dispose(): void {
    this.channel.removeListener("ChannelDtmfReceived", this.handler);
    this.waiter = null;
  }
}

interface PromptHandle {
  finished: Promise<void>;
  stop(): Promise<void>;
}

/**
 * Starts playback without waiting for it to finish. Call stop() to interrupt.
 */
async function startPrompt(
  client: Client,
  channel: Channel,
  media: string,
  log: Logger,
): Promise<PromptHandle> {
  const playback = client.Playback();
  let finished = false;

  const finishedPromise = new Promise<void>((resolve, reject) => {
    playback.once("PlaybackFinished", () => {
      finished = true;
      resolve();
    });
    channel.play({ media }, playback).catch((err: unknown) => {
      log.error({ err, media }, "Failed to start playback");
      reject(err);
    });
  });

  return {
    finished: finishedPromise,
    async stop() {
      if (finished) {
        return;
      }
      try {
        await playback.stop();
      } catch (err) {
        log.debug({ err, media }, "Playback stop failed (may have already ended)");
      }
      finished = true;
    },
  };
}

/**
 * Plays a prompt while listening for DTMF. A digit pressed during playback
 * stops the prompt immediately; if playback ends first, waits for a digit with
 * the configured post-prompt timeout.
 */
async function collectDigitDuringPrompt(
  client: Client,
  channel: Channel,
  media: string,
  collector: DtmfCollector,
  digitTimeoutMs: number,
  log: Logger,
): Promise<string | null> {
  const prompt = await startPrompt(client, channel, media, log);

  const duringPlayback = await Promise.race([
    collector.wait().then((digit) => ({ kind: "digit" as const, digit })),
    prompt.finished.then(() => ({ kind: "finished" as const })),
  ]);

  if (duringPlayback.kind === "digit") {
    await prompt.stop();
    return duringPlayback.digit;
  }

  collector.cancelWait();
  const digit = await collector.next(digitTimeoutMs);
  await prompt.stop();
  return digit;
}

/**
 * Runs the IVR loop:
 *   greeting -> wait for digit -> map to channel.
 *   invalid digit or timeout retries up to maxAttempts.
 *
 * Returns the selected channel, or null if the caller should be hung up
 * (too many failed/timed-out attempts).
 */
export async function runIvr(params: {
  client: Client;
  channel: Channel;
  ivr: AppConfig["ivr"];
  channels: AppConfig["channels"];
  logger: Logger;
}): Promise<IvrResult | null> {
  const { client, channel, ivr, channels, logger } = params;
  const log = logger.child({ component: "ivr" });
  const collector = new DtmfCollector(channel);
  const promptForDigit = (media: string) =>
    collectDigitDuringPrompt(
      client,
      channel,
      media,
      collector,
      ivr.digitTimeoutMs,
      log,
    );

  const resolveSelection = (digit: string): IvrResult | null => {
    const selected = channels[digit];
    if (!selected) {
      return null;
    }
    log.info(
      { selectedDigit: digit, discordChannelName: selected.name },
      "Caller selected a channel",
    );
    return { digit, channel: selected };
  };

  try {
    for (let attempt = 1; attempt <= ivr.maxAttempts; attempt++) {
      log.debug({ attempt }, "IVR attempt");

      let digit = await promptForDigit(ivr.greetingSound);

      if (digit === null) {
        log.info({ attempt }, "No DTMF received before timeout");
        digit = await promptForDigit(ivr.timeoutSound);
      } else if (!channels[digit]) {
        log.info({ selectedDigit: digit }, "Invalid selection");
        digit = await promptForDigit(ivr.invalidSound);
      } else {
        return resolveSelection(digit) as IvrResult;
      }

      const bargeInSelection = digit !== null ? resolveSelection(digit) : null;
      if (bargeInSelection) {
        return bargeInSelection;
      }

      if (digit !== null) {
        log.info({ selectedDigit: digit }, "Invalid selection");
        digit = await promptForDigit(ivr.invalidSound);
        const invalidBargeInSelection =
          digit !== null ? resolveSelection(digit) : null;
        if (invalidBargeInSelection) {
          return invalidBargeInSelection;
        }
      }
    }

    log.info({ maxAttempts: ivr.maxAttempts }, "Exhausted IVR attempts");
    return null;
  } finally {
    collector.dispose();
  }
}
