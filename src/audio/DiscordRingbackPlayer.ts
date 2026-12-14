import { StreamType } from "@discordjs/voice";
import { PassThrough } from "node:stream";
import type { Logger } from "../logging/logger.js";
import type { DiscordAudioSink } from "./DiscordAudioSink.js";
import {
  RINGBACK_FRAME_MS,
  RINGBACK_OFF_MS,
  RINGBACK_ON_MS,
  silencePcmFrame,
  synthesizeRingbackFrame,
} from "./ringbackTone.js";

/**
 * Outbound-only local ringback into Discord. Uses its own PCM stream so it
 * cannot interfere with the Asterisk RTP → Discord pipeline used by inbound.
 */
export class DiscordRingbackPlayer {
  private readonly log: Logger;
  private readonly stream = new PassThrough();
  private timer: ReturnType<typeof setInterval> | null = null;
  private phaseSample = 0;
  private elapsedMs = 0;
  private stopped = false;

  constructor(logger: Logger) {
    this.log = logger.child({ component: "discord-ringback" });
  }

  start(sink: DiscordAudioSink): void {
    if (this.stopped || this.timer) {
      return;
    }

    this.stream.on("error", (err) => {
      this.log.error({ err }, "Ringback stream error");
    });

    sink.play(this.stream, StreamType.Raw);
    this.log.info("Starting local ringback into Discord");

    this.timer = setInterval(() => {
      if (this.stopped) {
        return;
      }
      const cycleMs = RINGBACK_ON_MS + RINGBACK_OFF_MS;
      const inTone = this.elapsedMs % cycleMs < RINGBACK_ON_MS;
      this.elapsedMs += RINGBACK_FRAME_MS;
      if (inTone) {
        const { pcm, nextPhaseSample } = synthesizeRingbackFrame(this.phaseSample);
        this.phaseSample = nextPhaseSample;
        this.write(pcm);
        return;
      }
      this.write(silencePcmFrame());
    }, RINGBACK_FRAME_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      this.stream.destroy();
    } catch {
      // already closed
    }
    this.log.info("Stopped local ringback");
  }

  private write(pcm: Buffer): void {
    if (this.stopped || this.stream.destroyed) {
      return;
    }
    this.stream.write(pcm);
  }
}
