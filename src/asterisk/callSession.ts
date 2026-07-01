import type { Channel, Client } from "ari-client";
import type { Logger } from "../logging/logger.js";
import type { AppConfig } from "../config/schema.js";
import type { DiscordVoiceConnectionManager } from "../discord/voiceConnectionManager.js";
import { DiscordAudioSink } from "../audio/DiscordAudioSink.js";
import { FileToDiscordAudioPipeline } from "../audio/FileAudioSource.js";
import { AsteriskExternalMediaSource } from "../audio/AsteriskExternalMediaSource.js";
import { AsteriskRtpToDiscordAudioPipeline } from "../audio/AsteriskRtpToDiscordAudioPipeline.js";
import type { AudioPipeline } from "../audio/AudioPipeline.js";
import {
  setupExternalMedia,
  teardownExternalMedia,
  type ExternalMediaResources,
} from "./externalMedia.js";
import { runIvr } from "./ivr.js";
import { describeCaller, type CallContext } from "./types.js";

export interface CallSessionDeps {
  client: Client;
  config: AppConfig;
  voiceManager: DiscordVoiceConnectionManager;
  logger: Logger;
  /** Called when this session finishes (success or failure) so the app can
   * clear its "active call" slot. */
  onFinished: (session: CallSession) => void;
  /** Lets the session register the external media channel id so the app-level
   * StasisStart handler ignores it. */
  registerInternalChannel: (channelId: string) => void;
}

/**
 * Represents one active phone call and owns its full lifecycle:
 * answer -> IVR -> Discord join -> audio pipeline -> cleanup.
 *
 * First draft assumes one active call at a time.
 */
export class CallSession {
  readonly context: CallContext;
  private readonly channel: Channel;
  private readonly deps: CallSessionDeps;
  private readonly log: Logger;

  private pipeline: AudioPipeline | null = null;
  private externalMedia: ExternalMediaResources | null = null;
  private mediaSource: AsteriskExternalMediaSource | null = null;
  private cleanedUp = false;
  private readonly onHangup: () => void;

  constructor(channel: Channel, deps: CallSessionDeps) {
    this.channel = channel;
    this.deps = deps;
    this.context = describeCaller(channel);
    this.log = deps.logger.child({
      component: "call-session",
      sessionId: this.context.sessionId,
      channelId: this.context.channelId,
      callerId: this.context.callerId,
    });

    this.onHangup = () => {
      this.log.info("Caller hung up");
      void this.cleanup("caller-hangup");
    };
    this.channel.once("StasisEnd", this.onHangup);
  }

  /** Runs the call: answer, IVR, Discord join, start audio. */
  async start(): Promise<void> {
    try {
      await this.channel.answer();
      this.log.info("Answered call");

      const result = await runIvr({
        client: this.deps.client,
        channel: this.channel,
        ivr: this.deps.config.ivr,
        channels: this.deps.config.channels,
        logger: this.log,
      });

      if (!result) {
        this.log.info("No valid selection; hanging up");
        await this.cleanup("ivr-no-selection");
        return;
      }

      const selectionLog = this.log.child({
        selectedDigit: result.digit,
        discordChannelId: result.channel.voiceChannelId,
        discordChannelName: result.channel.name,
      });

      // Wire Asterisk RTP before Discord join so media can flow as soon as the
      // caller speaks, and so we can detect a missing RTP path early.
      if (this.deps.config.audio.mode === "rtp") {
        await this.setupAsteriskRtp(selectionLog);
      }

      const session = await this.deps.voiceManager.join(
        this.deps.config.discord.guildId,
        result.channel.voiceChannelId,
      );
      selectionLog.info("Joined Discord voice channel");

      const sink = new DiscordAudioSink(session.player, selectionLog);
      await this.startAudio(sink, selectionLog);

      selectionLog.info("Call bridged to Discord; streaming caller audio");
    } catch (err) {
      this.log.error({ err }, "Call session failed");
      await this.cleanup("error");
    }
  }

  /** Binds the RTP listener and bridges Asterisk external media + snoop. */
  private async setupAsteriskRtp(log: Logger): Promise<void> {
    const em = this.deps.config.asterisk.externalMedia;
    const source = new AsteriskExternalMediaSource(
      { bindHost: em.bindHost, portStart: em.portStart, portEnd: em.portEnd },
      log,
    );
    this.mediaSource = source;

    const port = await source.bind();
    source.startReceiveWatchdog(em.advertisedHost, port);

    this.externalMedia = await setupExternalMedia({
      client: this.deps.client,
      stasisApp: this.deps.config.app.stasisApp,
      callerChannel: this.channel,
      config: em,
      localRtpPort: port,
      logger: log,
      onInternalChannelId: this.deps.registerInternalChannel,
    });
  }

  /** Chooses and starts the configured audio pipeline (file vs rtp). */
  private async startAudio(sink: DiscordAudioSink, log: Logger): Promise<void> {
    const audio = this.deps.config.audio;

    if (audio.mode === "file") {
      // TODO: Test mode proves the Discord audio path without Asterisk RTP.
      this.pipeline = new FileToDiscordAudioPipeline(
        audio.testFilePath!,
        sink,
        log,
      );
      await this.pipeline.start();
      return;
    }

    if (!this.mediaSource || !this.externalMedia) {
      throw new Error("RTP path not set up before starting audio pipeline");
    }

    this.pipeline = new AsteriskRtpToDiscordAudioPipeline(
      this.mediaSource,
      sink,
      this.deps.config.asterisk.externalMedia.format,
      log,
    );
    await this.pipeline.start();
  }

  /**
   * Tears down everything for this call. Idempotent.
   */
  async cleanup(reason: string): Promise<void> {
    if (this.cleanedUp) {
      return;
    }
    this.cleanedUp = true;
    this.log.info({ reason }, "Cleaning up call session");

    this.channel.removeListener("StasisEnd", this.onHangup);

    if (this.pipeline) {
      await this.pipeline.stop().catch((err) => {
        this.log.warn({ err }, "Error stopping audio pipeline");
      });
      this.pipeline = null;
    }

    if (this.mediaSource) {
      this.mediaSource.close();
      this.mediaSource = null;
    }

    await teardownExternalMedia(this.externalMedia, this.log);
    this.externalMedia = null;

    await this.deps.voiceManager.leave(reason).catch((err) => {
      this.log.warn({ err }, "Error leaving Discord voice channel");
    });

    // Hang up the caller channel if it's still up (e.g. IVR gave up).
    try {
      await this.channel.hangup();
    } catch {
      // Already hung up; that's the common path for caller-initiated hangup.
    }

    this.deps.onFinished(this);
    this.log.info({ reason }, "Call session cleaned up");
  }
}
