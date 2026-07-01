import { StreamType } from "@discordjs/voice";
import type prism from "prism-media";
import type { Logger } from "../logging/logger.js";
import { AudioPipelineError } from "../util/errors.js";
import type { AudioPipeline } from "./AudioPipeline.js";
import type { AsteriskExternalMediaSource } from "./AsteriskExternalMediaSource.js";
import type { DiscordAudioSink } from "./DiscordAudioSink.js";
import { createPcmToDiscordTranscoder, type PcmInputFormat } from "./transcode.js";

/**
 * Maps an Asterisk external media `format` string to a raw PCM input format
 * for the transcoder. Only linear PCM formats are supported here; compressed
 * codecs would require decoding in AsteriskExternalMediaSource first.
 *
 * TODO: verify slin16 endianness against a live Asterisk (see notes in
 * AsteriskExternalMediaSource). Defaulting to little-endian.
 */
export function pcmFormatForAsterisk(format: string): PcmInputFormat {
  switch (format) {
    case "slin16":
      return { sampleFormat: "s16be", sampleRate: 16_000, channels: 1 };
    case "slin":
      return { sampleFormat: "s16be", sampleRate: 8_000, channels: 1 };
    default:
      throw new AudioPipelineError(
        `Unsupported external media format "${format}". Use slin or slin16, ` +
          `or extend AsteriskExternalMediaSource to decode it.`,
      );
  }
}

/**
 * Real one-way pipeline: Asterisk RTP (PCM) -> ffmpeg transcode -> Discord.
 *
 *   AsteriskExternalMediaSource -> AudioTranscoder (ffmpeg) -> DiscordAudioSink
 *
 * The source must already be bound before start() is called, because Asterisk
 * needs the bound port to send media to.
 */
export class AsteriskRtpToDiscordAudioPipeline implements AudioPipeline {
  private readonly source: AsteriskExternalMediaSource;
  private readonly sink: DiscordAudioSink;
  private readonly inputFormat: PcmInputFormat;
  private readonly log: Logger;
  private transcoder: prism.FFmpeg | null = null;
  private stopped = false;

  constructor(
    source: AsteriskExternalMediaSource,
    sink: DiscordAudioSink,
    asteriskFormat: string,
    logger: Logger,
  ) {
    this.source = source;
    this.sink = sink;
    this.inputFormat = pcmFormatForAsterisk(asteriskFormat);
    this.log = logger.child({ component: "rtp-audio-pipeline" });
  }

  async start(): Promise<void> {
    this.log.info(
      { inputFormat: this.inputFormat },
      "Starting RTP -> Discord audio pipeline",
    );

    const transcoder = createPcmToDiscordTranscoder(this.inputFormat);
    this.transcoder = transcoder;

    transcoder.on("error", (err) => {
      this.log.error({ err }, "Transcoder error (ffmpeg may have exited)");
    });
    transcoder.on("close", (code: number | null) => {
      if (code !== 0 && !this.stopped) {
        this.log.warn({ code }, "Transcoder exited unexpectedly");
      }
    });

    this.source.pipe(transcoder);
    this.sink.play(transcoder, StreamType.Raw);
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    this.sink.stop();
    this.source.close();

    if (this.transcoder) {
      try {
        this.source.unpipe(this.transcoder);
        this.transcoder.destroy();
      } catch (err) {
        this.log.warn({ err }, "Error destroying transcoder");
      }
      this.transcoder = null;
    }

    this.log.info("Stopped RTP -> Discord audio pipeline");
  }
}
