import { StreamType } from "@discordjs/voice";
import type prism from "prism-media";
import type { Logger } from "../logging/logger.js";
import type { AudioPipeline } from "./AudioPipeline.js";
import { asteriskCodec } from "./asteriskCodec.js";
import type { AsteriskExternalMediaSource } from "./AsteriskExternalMediaSource.js";
import type { DiscordAudioSink } from "./DiscordAudioSink.js";
import { createAsteriskToDiscordTranscoder } from "./transcode.js";

/**
 * Inbound pipeline: Asterisk RTP -> ffmpeg transcode -> Discord.
 *
 *   AsteriskExternalMediaSource -> ffmpeg -> DiscordAudioSink
 */
export class AsteriskRtpToDiscordAudioPipeline implements AudioPipeline {
  private readonly source: AsteriskExternalMediaSource;
  private readonly sink: DiscordAudioSink;
  private readonly asteriskFormat: string;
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
    this.asteriskFormat = asteriskFormat;
    this.log = logger.child({ component: "rtp-audio-pipeline" });
  }

  async start(): Promise<void> {
    const codec = asteriskCodec(this.asteriskFormat);
    this.log.info({ codec: codec.name }, "Starting RTP -> Discord audio pipeline");

    const transcoder = createAsteriskToDiscordTranscoder(codec);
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
