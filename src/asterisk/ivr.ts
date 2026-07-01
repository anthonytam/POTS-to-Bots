import type { Channel, Client } from "ari-client";
import type { Logger } from "../logging/logger.js";
import type { AppConfig, ChannelConfig } from "../config/schema.js";

export interface IvrResult {
  digit: string;
  channel: ChannelConfig;
}

/**
 * Buffers DTMF digits arriving on a channel and lets callers await the next
 * one with a timeout. Digits pressed during a prompt are queued (barge-in
 * friendly) so they aren't lost between prompt playback and the read step.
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

/**
 * Plays a media file on the channel and resolves when playback finishes.
 * Rejects only on ARI errors; a hangup during playback surfaces via the
 * caller's StasisEnd handling rather than here.
 */
async function playPrompt(
  client: Client,
  channel: Channel,
  media: string,
  log: Logger,
): Promise<void> {
  const playback = client.Playback();
  await new Promise<void>((resolve, reject) => {
    playback.once("PlaybackFinished", () => resolve());
    channel.play({ media }, playback).catch((err: unknown) => {
      log.error({ err, media }, "Failed to start playback");
      reject(err);
    });
  });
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

  try {
    for (let attempt = 1; attempt <= ivr.maxAttempts; attempt++) {
      log.debug({ attempt }, "IVR attempt");

      await playPrompt(client, channel, ivr.greetingSound, log);

      const digit = await collector.next(ivr.digitTimeoutMs);

      if (digit === null) {
        log.info({ attempt }, "No DTMF received before timeout");
        await playPrompt(client, channel, ivr.timeoutSound, log);
        continue;
      }

      const selected = channels[digit];
      if (selected) {
        log.info(
          { selectedDigit: digit, discordChannelName: selected.name },
          "Caller selected a channel",
        );
        return { digit, channel: selected };
      }

      log.info({ selectedDigit: digit }, "Invalid selection");
      await playPrompt(client, channel, ivr.invalidSound, log);
    }

    log.info({ maxAttempts: ivr.maxAttempts }, "Exhausted IVR attempts");
    return null;
  } finally {
    collector.dispose();
  }
}
