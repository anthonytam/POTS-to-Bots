import type prism from "prism-media";
import type { VoiceConnection } from "@discordjs/voice";
import type { VoiceChannel } from "discord.js";
import type { Logger } from "../logging/logger.js";
import type { AudioPipeline } from "./AudioPipeline.js";
import { asteriskCodec } from "./asteriskCodec.js";
import {
  AsteriskRtpSink,
  rtpEndpointFromUnicastLocalVars,
} from "./AsteriskRtpSink.js";
import type { AsteriskExternalMediaSource } from "./AsteriskExternalMediaSource.js";
import { DiscordAudioSource } from "./DiscordAudioSource.js";
import { createDiscordToAsteriskTranscoder } from "./transcode.js";

export interface DiscordToAsteriskPipelineOptions {
  connection: VoiceConnection;
  voiceChannel: VoiceChannel;
  botUserId: string;
  mediaSource: AsteriskExternalMediaSource;
  asteriskFormat: string;
  unicastRtpVars?: Record<string, string | null>;
  logger: Logger;
}

/**
 * Return audio path: Discord voice users -> mix -> ffmpeg transcode -> RTP -> Asterisk.
 */
export class DiscordToAsteriskAudioPipeline implements AudioPipeline {
  private readonly options: DiscordToAsteriskPipelineOptions;
  private readonly log: Logger;
  private discordSource: DiscordAudioSource | null = null;
  private transcoder: prism.FFmpeg | null = null;
  private rtpSink: AsteriskRtpSink | null = null;
  private stopped = false;

  constructor(options: DiscordToAsteriskPipelineOptions) {
    this.options = options;
    this.log = options.logger.child({ component: "discord-to-asterisk-pipeline" });
  }

  async start(): Promise<void> {
    const codec = asteriskCodec(this.options.asteriskFormat);
    const asteriskLocal = this.options.unicastRtpVars
      ? rtpEndpointFromUnicastLocalVars(this.options.unicastRtpVars)
      : null;

    this.discordSource = new DiscordAudioSource(
      this.options.connection,
      {
        botUserId: this.options.botUserId,
        voiceChannel: this.options.voiceChannel,
      },
      this.log,
    );

    const transcoder = createDiscordToAsteriskTranscoder(codec);
    this.transcoder = transcoder;

    transcoder.on("error", (err) => {
      this.log.error({ err }, "Return-path transcoder error (ffmpeg may have exited)");
    });
    transcoder.on("close", (code: number | null) => {
      if (code !== 0 && !this.stopped) {
        this.log.warn({ code }, "Return-path transcoder exited unexpectedly");
      }
    });

    this.rtpSink = new AsteriskRtpSink({
      socket: this.options.mediaSource.socket,
      codec,
      asteriskLocal,
      logger: this.log,
    });

    this.options.mediaSource.onRtpReceived((packet, rinfo) => {
      this.rtpSink?.noteInboundRtp(
        packet,
        rinfo ? { address: rinfo.address, port: rinfo.port } : undefined,
      );
    });

    this.discordSource.stream.pipe(transcoder);
    this.rtpSink.attachPcmStream(transcoder);
    this.discordSource.start();

    this.log.info(
      { codec: codec.name, rtpPayloadType: codec.rtpPayloadType },
      "Started Discord -> Asterisk return audio pipeline",
    );
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    const discordSource = this.discordSource;
    const transcoder = this.transcoder;

    discordSource?.stop();
    this.discordSource = null;

    this.rtpSink?.stop();
    this.rtpSink = null;

    if (transcoder) {
      try {
        discordSource?.stream.unpipe(transcoder);
        transcoder.destroy();
      } catch (err) {
        this.log.warn({ err }, "Error destroying return-path transcoder");
      }
      this.transcoder = null;
    }

    this.log.info("Stopped Discord -> Asterisk return audio pipeline");
  }
}
