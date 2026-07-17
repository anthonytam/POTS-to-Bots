import { StreamType } from "@discordjs/voice";
import type prism from "prism-media";
import type { Logger } from "../logging/logger.js";
import type { AudioPipeline } from "./AudioPipeline.js";
import { asteriskCodec } from "./asteriskCodec.js";
import type { AsteriskExternalMediaSource } from "./AsteriskExternalMediaSource.js";
import type { DiscordAudioSink } from "./DiscordAudioSink.js";
import { synthesizeDtmfTone } from "./dtmfTone.js";
import { PcmToneMixer } from "./PcmToneMixer.js";
import {
  RINGBACK_FRAME_MS,
  RINGBACK_OFF_MS,
  RINGBACK_ON_MS,
  silencePcmFrame,
  synthesizeRingbackFrame,
} from "./ringbackTone.js";
import { createAsteriskToDiscordTranscoder } from "./transcode.js";

export interface RtpToDiscordStartOptions {
  /**
   * When false, only the Discord mixer/keepalive runs (for outbound ringback).
   * Asterisk RTP is not decoded until setRtpEnabled(true).
   */
  rtpEnabled?: boolean;
}

/**
 * Inbound pipeline: Asterisk RTP -> ffmpeg transcode -> tone mix -> Discord.
 *
 * The tone mixer is the stable stream Discord's Opus pipeline reads from, so a
 * transient ffmpeg exit (e.g. from non-audio RTP) can be restarted without
 * tearing down Discord playback.
 *
 * A 20ms PCM keepalive runs for the life of the pipeline so Discord's player
 * never starves into Idle during ringback gaps or before RTP arrives.
 */
export class AsteriskRtpToDiscordAudioPipeline implements AudioPipeline {
  private readonly source: AsteriskExternalMediaSource;
  private readonly sink: DiscordAudioSink;
  private readonly asteriskFormat: string;
  private readonly log: Logger;
  private readonly mixer = new PcmToneMixer();
  private transcoder: prism.FFmpeg | null = null;
  private sourceDataHandler: ((chunk: Buffer) => void) | null = null;
  private stopped = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private ringbackPlaying = false;
  private ringbackPhaseSample = 0;
  private ringbackElapsedMs = 0;
  private rtpEnabled = true;
  /** Drop initial RTP after enabling so bridge settle / CN does not blast Discord. */
  private rtpWarmupPacketsRemaining = 0;

  constructor(
    source: AsteriskExternalMediaSource,
    sink: DiscordAudioSink,
    asteriskFormat: string,
    logger: Logger,
  ) {
    this.source = source;
    this.sink = sink;
    this.asteriskFormat = asteriskFormat;
    this.log = logger.child({ component: "rtp-audio-pipeline" });
  }

  async start(options?: RtpToDiscordStartOptions): Promise<void> {
    this.rtpEnabled = options?.rtpEnabled ?? true;
    const codec = asteriskCodec(this.asteriskFormat);
    this.log.info(
      { codec: codec.name, rtpEnabled: this.rtpEnabled },
      "Starting RTP -> Discord audio pipeline",
    );

    if (codec.rtpPayloadType !== null) {
      this.source.setExpectedPayloadType(codec.rtpPayloadType);
    }

    this.mixer.on("error", (err) => {
      this.log.error({ err }, "Tone mixer error");
    });

    if (this.rtpEnabled) {
      this.startTranscoder();
    }
    this.sink.play(this.mixer, StreamType.Raw);
    this.startKeepalive();
  }

  /** Writes a synthesized dial-pad tone into the Discord audio stream. */
  playDtmf(digit: string): void {
    if (this.stopped) {
      return;
    }
    const tone = synthesizeDtmfTone(digit);
    if (!tone) {
      this.log.debug({ digit }, "Ignoring unknown DTMF digit for tone playback");
      return;
    }
    this.mixer.inject(tone);
    this.log.info({ digit }, "Playing DTMF tone into Discord");
  }

  /** Starts a looping US-cadence ringback tone into Discord until stopped. */
  startRingback(): void {
    if (this.stopped || this.ringbackPlaying) {
      return;
    }
    this.ringbackPlaying = true;
    this.ringbackPhaseSample = 0;
    this.ringbackElapsedMs = 0;
    this.log.info("Starting ringback tone into Discord");
  }

  /** Stops local ringback (e.g. when the far end answers). Takes effect next frame. */
  stopRingback(): void {
    if (!this.ringbackPlaying) {
      return;
    }
    this.ringbackPlaying = false;
    this.log.info("Stopped ringback tone");
  }

  /**
   * Enables/disables Asterisk RTP → Discord. Disabling tears down ffmpeg so a
   * later enable starts a fresh transcoder (avoids starved-ffmpeg glitches).
   */
  setRtpEnabled(enabled: boolean): void {
    if (this.stopped || this.rtpEnabled === enabled) {
      return;
    }
    this.rtpEnabled = enabled;
    this.log.info({ enabled }, "RTP → Discord forwarding changed");

    if (enabled) {
      this.stopRingback();
      // Brief settle after bridge; keep small so Follow Me ring music is not clipped.
      this.rtpWarmupPacketsRemaining = 5;
      this.startTranscoder();
      return;
    }

    this.rtpWarmupPacketsRemaining = 0;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.teardownTranscoder();
  }

  /**
   * Feeds Discord continuously: silence by default, ringback frames while
   * ringing. Without this, StreamType.Raw underruns put the player in Idle and
   * later RTP never becomes audible.
   */
  private startKeepalive(): void {
    if (this.keepaliveTimer) {
      return;
    }
    this.keepaliveTimer = setInterval(() => {
      if (this.stopped) {
        return;
      }

      if (this.ringbackPlaying) {
        const cycleMs = RINGBACK_ON_MS + RINGBACK_OFF_MS;
        const inTone = this.ringbackElapsedMs % cycleMs < RINGBACK_ON_MS;
        this.ringbackElapsedMs += RINGBACK_FRAME_MS;
        if (inTone) {
          const { pcm, nextPhaseSample } = synthesizeRingbackFrame(
            this.ringbackPhaseSample,
          );
          this.ringbackPhaseSample = nextPhaseSample;
          this.mixer.inject(pcm);
          return;
        }
      }

      this.mixer.inject(silencePcmFrame());
    }, RINGBACK_FRAME_MS);
    this.keepaliveTimer.unref?.();
  }

  private startTranscoder(): void {
    if (this.stopped || !this.rtpEnabled) {
      return;
    }

    this.teardownTranscoder();

    const codec = asteriskCodec(this.asteriskFormat);
    const transcoder = createAsteriskToDiscordTranscoder(codec);
    this.transcoder = transcoder;

    let failed = false;
    const onFailure = (err?: Error) => {
      if (this.stopped || !this.rtpEnabled || this.transcoder !== transcoder || failed) {
        return;
      }
      failed = true;
      if (err) {
        this.log.error(
          { err },
          "Transcoder error (ffmpeg may have exited); restarting",
        );
      } else {
        this.log.warn("Transcoder ended unexpectedly; restarting");
      }
      this.scheduleRestart();
    };

    transcoder.on("error", (err: Error) => onFailure(err));
    transcoder.on("end", () => onFailure());

    const onSourceData = (chunk: Buffer) => {
      if (
        this.stopped ||
        !this.rtpEnabled ||
        this.transcoder !== transcoder ||
        failed
      ) {
        return;
      }
      if (this.rtpWarmupPacketsRemaining > 0) {
        this.rtpWarmupPacketsRemaining--;
        return;
      }
      try {
        transcoder.write(chunk);
      } catch (err) {
        onFailure(err instanceof Error ? err : new Error(String(err)));
      }
    };
    this.source.on("data", onSourceData);
    this.sourceDataHandler = onSourceData;

    transcoder.pipe(this.mixer, { end: false });
  }

  private scheduleRestart(): void {
    if (this.stopped || !this.rtpEnabled || this.restartTimer) {
      return;
    }
    this.teardownTranscoder();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped || !this.rtpEnabled) {
        return;
      }
      this.log.info("Restarting RTP -> Discord transcoder");
      this.startTranscoder();
    }, 100);
  }

  private teardownTranscoder(): void {
    if (this.sourceDataHandler) {
      this.source.off("data", this.sourceDataHandler);
      this.sourceDataHandler = null;
    }

    const transcoder = this.transcoder;
    this.transcoder = null;
    if (!transcoder) {
      return;
    }
    try {
      transcoder.unpipe(this.mixer);
      transcoder.removeAllListeners("error");
      transcoder.removeAllListeners("end");
      transcoder.destroy();
    } catch (err) {
      this.log.debug({ err }, "Error tearing down transcoder");
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.ringbackPlaying = false;
    this.rtpEnabled = false;

    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    this.sink.stop();
    this.teardownTranscoder();

    try {
      this.mixer.destroy();
    } catch {
      // already closed
    }

    this.source.setExpectedPayloadType(null);
    this.log.info("Stopped RTP -> Discord audio pipeline");
  }
}
