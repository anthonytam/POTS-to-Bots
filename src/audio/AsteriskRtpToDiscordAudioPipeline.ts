import { StreamType } from "@discordjs/voice";
import type prism from "prism-media";
import type { Logger } from "../logging/logger.js";
import type { AudioPipeline } from "./AudioPipeline.js";
import { asteriskCodec } from "./asteriskCodec.js";
import type { AsteriskExternalMediaSource } from "./AsteriskExternalMediaSource.js";
import type { DiscordAudioSink } from "./DiscordAudioSink.js";
import { synthesizeDtmfTone } from "./dtmfTone.js";
import { PcmToneMixer } from "./PcmToneMixer.js";
import { createAsteriskToDiscordTranscoder } from "./transcode.js";

/**
 * Asterisk RTP -> ffmpeg transcode -> tone mix -> Discord.
 *
 * Kept free of outbound ringback/keepalive so inbound calls are not polluted.
 * Dial-pad tones are mixed in via {@link playDtmf}.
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

  async start(): Promise<void> {
    const codec = asteriskCodec(this.asteriskFormat);
    this.log.info({ codec: codec.name }, "Starting RTP -> Discord audio pipeline");

    if (codec.rtpPayloadType !== null) {
      this.source.setExpectedPayloadType(codec.rtpPayloadType);
    }

    this.mixer.on("error", (err) => {
      this.log.error({ err }, "Tone mixer error");
    });

    this.startTranscoder();
    this.sink.play(this.mixer, StreamType.Raw);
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

  private startTranscoder(): void {
    if (this.stopped) {
      return;
    }

    this.teardownTranscoder();

    const codec = asteriskCodec(this.asteriskFormat);
    const transcoder = createAsteriskToDiscordTranscoder(codec);
    this.transcoder = transcoder;

    let failed = false;
    const onFailure = (err?: Error) => {
      if (this.stopped || this.transcoder !== transcoder || failed) {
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
    // prism maps 'end' to ffmpeg stdout — that fires when the process exits.
    transcoder.on("end", () => onFailure());

    // Manual data pump (not .pipe) so a dead ffmpeg stdin does not destroy the
    // RTP source Readable via pipe teardown semantics.
    const onSourceData = (chunk: Buffer) => {
      if (this.stopped || this.transcoder !== transcoder || failed) {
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
    // Enable only after the consumer is attached so early/stale RTP is not
    // buffered in the Readable and dumped into ffmpeg on first play.
    this.source.enablePayloadStream();

    transcoder.pipe(this.mixer, { end: false });
  }

  private scheduleRestart(): void {
    if (this.stopped || this.restartTimer) {
      return;
    }
    this.teardownTranscoder();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped) {
        return;
      }
      this.log.info("Restarting RTP -> Discord transcoder");
      this.startTranscoder();
    }, 100);
  }

  private teardownTranscoder(): void {
    this.source.disablePayloadStream();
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

    this.source.disablePayloadStream();
    this.source.setExpectedPayloadType(null);
    this.log.info("Stopped RTP -> Discord audio pipeline");
  }
}
