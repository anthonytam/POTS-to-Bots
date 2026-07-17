import type { Channel, Client } from "ari-client";
import type { Logger } from "../logging/logger.js";
import type { AppConfig } from "../config/schema.js";
import type { DiscordVoiceConnectionManager } from "../discord/voiceConnectionManager.js";
import type { ActiveVoiceSession } from "../discord/types.js";
import { DiscordAudioSink } from "../audio/DiscordAudioSink.js";
import { AsteriskExternalMediaSource } from "../audio/AsteriskExternalMediaSource.js";
import { AsteriskRtpToDiscordAudioPipeline } from "../audio/AsteriskRtpToDiscordAudioPipeline.js";
import { DiscordToAsteriskAudioPipeline } from "../audio/DiscordToAsteriskAudioPipeline.js";
import type { AudioPipeline } from "../audio/AudioPipeline.js";
import { AsteriskError } from "../util/errors.js";
import {
  setupExternalMediaBridge,
  teardownExternalMedia,
  type ExternalMediaResources,
} from "./externalMedia.js";
import { buildOutboundEndpoint } from "./outboundDial.js";
import { cryptoRandomId } from "./types.js";

export interface OutboundCallRequest {
  rawNumber: string;
  guildId: string;
  voiceChannelId: string;
  /** Discord user who invoked /call-in (for logs). */
  requestedBy: string;
}

export interface OutboundCallSessionDeps {
  client: Client;
  config: AppConfig;
  voiceManager: DiscordVoiceConnectionManager;
  logger: Logger;
  onFinished: (session: OutboundCallSession) => void;
  registerInternalChannel: (channelId: string) => void;
  /** Mark the outbound far-end channel so App ignores its StasisStart. */
  registerOutboundChannel: (channelId: string) => void;
  unregisterOutboundChannel: (channelId: string) => void;
}

/**
 * Discord-initiated outbound call:
 * join VC → local ringback → ARI originate → on answer, bridge into external media.
 *
 * We use originate (not create+dial) so the channel enters Stasis when the
 * dialplan answers — including FreePBX Follow Me auto-answer that plays ring
 * music before a human picks up. Synthetic ringback runs until the bridge is
 * up and Asterisk RTP (ring music or voice) replaces it.
 */
export class OutboundCallSession {
  readonly sessionId = cryptoRandomId();
  private readonly deps: OutboundCallSessionDeps;
  private readonly request: OutboundCallRequest;
  private readonly log: Logger;

  private farChannel: Channel | null = null;
  private outboundChannelId: string | null = null;
  private inboundPipeline: AudioPipeline | null = null;
  private returnPipeline: AudioPipeline | null = null;
  private externalMedia: ExternalMediaResources | null = null;
  private mediaSource: AsteriskExternalMediaSource | null = null;
  private voiceSession: ActiveVoiceSession | null = null;
  private cleanedUp = false;
  /** True once the far-end channel is bridged (may be Follow Me auto-answer). */
  private bridged = false;
  private ringbackDone = false;

  private readonly onHangup: () => void;
  private readonly onStasisStart: (
    event: { args?: string[]; channel?: { id?: string } },
    channel: Channel,
  ) => void;
  private readonly onChannelDestroyed: (
    event: { channel?: { id?: string } },
    channel?: Channel,
  ) => void;
  private readonly onDtmf: (event: { digit?: string }) => void;

  constructor(request: OutboundCallRequest, deps: OutboundCallSessionDeps) {
    this.request = request;
    this.deps = deps;
    this.log = deps.logger.child({
      component: "outbound-call-session",
      sessionId: this.sessionId,
      requestedBy: request.requestedBy,
      guildId: request.guildId,
      voiceChannelId: request.voiceChannelId,
    });

    this.onHangup = () => {
      this.log.info("Far-end channel left Stasis");
      void this.cleanup("far-end-hangup");
    };
    this.onStasisStart = (_event, channel) => {
      if (!this.outboundChannelId || channel.id !== this.outboundChannelId) {
        return;
      }
      void this.onFarEndAnswered(channel);
    };
    this.onChannelDestroyed = (event, channel) => {
      const id = channel?.id ?? event.channel?.id;
      if (!this.outboundChannelId || id !== this.outboundChannelId) {
        return;
      }
      if (this.bridged) {
        return;
      }
      this.log.info("Outbound channel destroyed before bridge");
      void this.cleanup("originate-failed");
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
  }

  async start(): Promise<{ number: string; endpoint: string }> {
    const outbound = this.deps.config.outbound;
    if (!outbound) {
      throw new AsteriskError("Outbound dialing is not configured");
    }
    if (this.deps.config.audio.mode !== "rtp") {
      throw new AsteriskError('Outbound dialing requires audio.mode "rtp"');
    }

    const { number, endpoint } = buildOutboundEndpoint(
      this.request.rawNumber,
      outbound,
    );
    this.log.info({ number, endpoint }, "Starting outbound call");

    try {
      const voiceSession = await this.deps.voiceManager.join(
        this.request.guildId,
        this.request.voiceChannelId,
      );
      this.log.info("Joined Discord voice channel");

      await this.setupAsteriskRtp();
      this.voiceSession = voiceSession;
      const sink = new DiscordAudioSink(voiceSession.player, this.log);
      await this.startRingbackAudio(sink);
      this.startRingback();

      this.farChannel = await this.originate(endpoint, number, outbound.callerId);

      return { number, endpoint };
    } catch (err) {
      this.log.error({ err }, "Outbound call session failed to start");
      await this.cleanup("error");
      throw err;
    }
  }

  private async originate(
    endpoint: string,
    number: string,
    callerId: string | undefined,
  ): Promise<Channel> {
    const channelId = `outbound-${this.sessionId}`;
    this.outboundChannelId = channelId;
    this.deps.registerOutboundChannel(channelId);

    this.deps.client.on("StasisStart", this.onStasisStart);
    this.deps.client.on("ChannelDestroyed", this.onChannelDestroyed);

    const timeout = this.deps.config.outbound!.dialTimeoutSec;
    let channel: Channel;
    try {
      channel = await this.deps.client.channels.originate({
        endpoint,
        app: this.deps.config.app.stasisApp,
        appArgs: "outbound",
        channelId,
        timeout,
        ...(callerId ? { callerId } : {}),
      });
    } catch (err) {
      this.deps.unregisterOutboundChannel(channelId);
      this.deps.client.removeListener("StasisStart", this.onStasisStart);
      this.deps.client.removeListener(
        "ChannelDestroyed",
        this.onChannelDestroyed,
      );
      throw new AsteriskError(`Failed to originate call to ${number}`, {
        cause: err,
      });
    }

    this.farChannel = channel;
    this.log.info(
      { channelId: channel.id, endpoint, timeout },
      "Originating outbound call (local ringback until bridged media)",
    );
    return channel;
  }

  /**
   * Dialplan answered (human pickup, voicemail, or Follow Me auto-answer with
   * ring music). Bridge into external media so Discord hears real audio.
   */
  private async onFarEndAnswered(channel: Channel): Promise<void> {
    if (this.bridged || this.cleanedUp) {
      return;
    }
    this.bridged = true;
    this.farChannel = channel;

    if (!this.externalMedia || !this.mediaSource || !this.voiceSession) {
      this.log.error("Audio resources missing when far end entered Stasis");
      await this.cleanup("error");
      return;
    }

    try {
      await this.externalMedia.bridge.addChannel({ channel: channel.id });
    } catch (err) {
      this.log.error({ err }, "Failed to bridge outbound channel");
      await this.cleanup("error");
      return;
    }

    const inbound = this.inboundPipeline;
    if (inbound instanceof AsteriskRtpToDiscordAudioPipeline) {
      // Stop synthetic ringback only as we enable real RTP (Follow Me music or voice).
      inbound.setRtpEnabled(true);
    } else {
      this.stopLocalRingback();
    }

    try {
      await this.startReturnAudio(this.voiceSession);
    } catch (err) {
      this.log.error({ err }, "Failed to start return audio after bridge");
      await this.cleanup("error");
      return;
    }

    channel.once("StasisEnd", this.onHangup);
    channel.on("ChannelDtmfReceived", this.onDtmf);

    this.log.info(
      { channelId: channel.id },
      "Outbound channel bridged; passing through Asterisk audio (Follow Me ring music or talk)",
    );
  }

  private async setupAsteriskRtp(): Promise<void> {
    const em = this.deps.config.asterisk.externalMedia;
    const source = new AsteriskExternalMediaSource(
      { bindHost: em.bindHost, portStart: em.portStart, portEnd: em.portEnd },
      this.log,
    );
    this.mediaSource = source;

    const port = await source.bind();
    source.startReceiveWatchdog(em.advertisedHost, port);

    this.externalMedia = await setupExternalMediaBridge({
      client: this.deps.client,
      stasisApp: this.deps.config.app.stasisApp,
      config: em,
      localRtpPort: port,
      logger: this.log,
      bridgeName: `pots-to-bots-outbound-${this.sessionId}`,
      onInternalChannelId: this.deps.registerInternalChannel,
    });
  }

  /** Ringback-only Discord playback; RTP from Asterisk stays muted until answer. */
  private async startRingbackAudio(sink: DiscordAudioSink): Promise<void> {
    if (!this.mediaSource) {
      throw new Error("RTP path not set up before starting ringback audio");
    }

    const inbound = new AsteriskRtpToDiscordAudioPipeline(
      this.mediaSource,
      sink,
      this.deps.config.asterisk.externalMedia.format,
      this.log,
    );
    this.inboundPipeline = inbound;
    await inbound.start({ rtpEnabled: false });
  }

  private async startReturnAudio(
    voiceSession: ActiveVoiceSession,
  ): Promise<void> {
    if (!this.mediaSource || !this.externalMedia) {
      throw new Error("RTP path not set up before starting return audio");
    }
    if (this.returnPipeline) {
      return;
    }

    const botUserId = this.deps.voiceManager.discordUserId;
    if (!botUserId) {
      throw new Error("Discord bot user id unavailable for return audio");
    }

    this.returnPipeline = new DiscordToAsteriskAudioPipeline({
      connection: voiceSession.connection,
      voiceChannel: voiceSession.channel,
      botUserId,
      mediaSource: this.mediaSource,
      asteriskFormat: this.deps.config.asterisk.externalMedia.format,
      unicastRtpVars: this.externalMedia.unicastRtp,
      logger: this.log,
    });
    await this.returnPipeline.start();
  }

  private startRingback(): void {
    if (this.bridged || this.cleanedUp || this.ringbackDone) {
      return;
    }
    const inbound = this.inboundPipeline;
    if (inbound instanceof AsteriskRtpToDiscordAudioPipeline) {
      inbound.startRingback();
    }
  }

  private stopLocalRingback(): void {
    this.ringbackDone = true;
    const inbound = this.inboundPipeline;
    if (inbound instanceof AsteriskRtpToDiscordAudioPipeline) {
      inbound.stopRingback();
    }
  }

  async cleanup(reason: string): Promise<void> {
    if (this.cleanedUp) {
      return;
    }
    this.cleanedUp = true;
    this.log.info({ reason }, "Cleaning up outbound call session");

    this.deps.client.removeListener("StasisStart", this.onStasisStart);
    this.deps.client.removeListener(
      "ChannelDestroyed",
      this.onChannelDestroyed,
    );

    const far = this.farChannel;
    if (far) {
      far.removeListener("StasisEnd", this.onHangup);
      far.removeListener("ChannelDtmfReceived", this.onDtmf);
      if (this.outboundChannelId) {
        this.deps.unregisterOutboundChannel(this.outboundChannelId);
      }
    } else if (this.outboundChannelId) {
      this.deps.unregisterOutboundChannel(this.outboundChannelId);
    }

    this.stopLocalRingback();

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

    if (far) {
      try {
        await far.hangup();
      } catch {
        // Already gone.
      }
      this.farChannel = null;
    }

    this.deps.onFinished(this);
    this.log.info({ reason }, "Outbound call session cleaned up");
  }
}
