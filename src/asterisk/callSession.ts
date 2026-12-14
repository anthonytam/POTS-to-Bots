import type { Channel, Client } from "ari-client";
import type { Logger } from "../logging/logger.js";
import type { AppConfig } from "../config/schema.js";
import type { DiscordVoiceConnectionManager } from "../discord/voiceConnectionManager.js";
import type { ActiveVoiceSession } from "../discord/types.js";
import { DiscordAudioSink } from "../audio/DiscordAudioSink.js";
import { FileToDiscordAudioPipeline } from "../audio/FileAudioSource.js";
import { AsteriskExternalMediaSource } from "../audio/AsteriskExternalMediaSource.js";
import { AsteriskRtpToDiscordAudioPipeline } from "../audio/AsteriskRtpToDiscordAudioPipeline.js";
import { DiscordToAsteriskAudioPipeline } from "../audio/DiscordToAsteriskAudioPipeline.js";
import type { AudioPipeline } from "../audio/AudioPipeline.js";
import { asteriskCodec } from "../audio/asteriskCodec.js";
import { rtpEndpointFromUnicastLocalVars } from "../audio/AsteriskRtpSink.js";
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

  private inboundPipeline: AudioPipeline | null = null;
  private returnPipeline: AudioPipeline | null = null;
  private externalMedia: ExternalMediaResources | null = null;
  private mediaSource: AsteriskExternalMediaSource | null = null;
  private cleanedUp = false;
  private readonly onHangup: () => void;
  private readonly onDtmf: (event: { digit?: string }) => void;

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
    this.onDtmf = (event) => {
      const digit = event?.digit;
      if (!digit) {
        return;
      }
      const inbound = this.inboundPipeline;
      if (inbound instanceof AsteriskRtpToDiscordAudioPipeline) {
        inbound.playDtmf(digit);
      }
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
        discordGuildId: result.channel.guildId,
        discordChannelId: result.channel.voiceChannelId,
        discordChannelName: result.channel.name,
      });

      // Wire Asterisk RTP before Discord join so media can flow as soon as the
      // caller speaks, and so we can detect a missing RTP path early.
      if (this.deps.config.audio.mode === "rtp") {
        await this.setupAsteriskRtp(selectionLog);
      }

      const session = await this.deps.voiceManager.join(
        result.channel.guildId,
        result.channel.voiceChannelId,
      );
      selectionLog.info("Joined Discord voice channel");

      const sink = new DiscordAudioSink(session.player, selectionLog);
      await this.startAudio(sink, session, selectionLog);

      selectionLog.info("Call bridged to Discord; two-way audio active");
    } catch (err) {
      this.log.error({ err }, "Call session failed");
      await this.cleanup("error");
    }
  }

  /** Binds the RTP listener and bridges Asterisk external media with the caller. */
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

    const codec = asteriskCodec(em.format);
    if (codec.rtpPayloadType !== null) {
      source.setExpectedPayloadType(codec.rtpPayloadType);
    }
    const expectedRemote = rtpEndpointFromUnicastLocalVars(
      this.externalMedia.unicastRtp,
    );
    if (expectedRemote) {
      source.setExpectedRemote(expectedRemote);
    } else {
      log.warn(
        "UNICASTRTP_LOCAL_* missing; cannot pin RTP source (stale UDP may leak in)",
      );
    }
  }

  /** Chooses and starts the configured audio pipelines (file vs rtp). */
  private async startAudio(
    sink: DiscordAudioSink,
    voiceSession: ActiveVoiceSession,
    log: Logger,
  ): Promise<void> {
    const audio = this.deps.config.audio;

    if (audio.mode === "file") {
      // TODO: Test mode proves the Discord audio path without Asterisk RTP.
      this.inboundPipeline = new FileToDiscordAudioPipeline(
        audio.testFilePath!,
        sink,
        log,
      );
      await this.inboundPipeline.start();
      return;
    }

    if (!this.mediaSource || !this.externalMedia) {
      throw new Error("RTP path not set up before starting audio pipeline");
    }

    const botUserId = this.deps.voiceManager.discordUserId;
    if (!botUserId) {
      throw new Error("Discord bot user id unavailable for return audio");
    }

    // Start return path before inbound so RTP listeners are registered before
    // caller audio begins flowing.
    this.returnPipeline = new DiscordToAsteriskAudioPipeline({
      connection: voiceSession.connection,
      voiceChannel: voiceSession.channel,
      botUserId,
      mediaSource: this.mediaSource,
      asteriskFormat: this.deps.config.asterisk.externalMedia.format,
      unicastRtpVars: this.externalMedia.unicastRtp,
      logger: log,
    });
    await this.returnPipeline.start();

    this.inboundPipeline = new AsteriskRtpToDiscordAudioPipeline(
      this.mediaSource,
      sink,
      this.deps.config.asterisk.externalMedia.format,
      log,
    );
    await this.inboundPipeline.start();

    // After the bridge is live, dial-pad presses should be audible in Discord
    // (out-of-band DTMF is not present in the RTP audio stream).
    this.channel.on("ChannelDtmfReceived", this.onDtmf);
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
    this.channel.removeListener("ChannelDtmfReceived", this.onDtmf);

    if (this.returnPipeline) {
      await this.returnPipeline.stop().catch((err) => {
        this.log.warn({ err }, "Error stopping return audio pipeline");
      });
      this.returnPipeline = null;
    }

    if (this.inboundPipeline) {
      await this.inboundPipeline.stop().catch((err) => {
        this.log.warn({ err }, "Error stopping inbound audio pipeline");
      });
      this.inboundPipeline = null;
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
