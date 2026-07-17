import {
  AudioPlayerStatus,
  VoiceConnectionStatus,
  createAudioPlayer,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
} from "@discordjs/voice";
import { ChannelType, type VoiceChannel } from "discord.js";
import type { Logger } from "../logging/logger.js";
import { DiscordError } from "../util/errors.js";
import type { DiscordClient } from "./discordClient.js";
import type { ActiveVoiceSession } from "./types.js";

const CONNECTION_READY_TIMEOUT_MS = 20_000;

/**
 * Manages the bot's voice connection. First draft assumes a single active
 * voice session at a time; a guard rejects a second concurrent join.
 */
export class DiscordVoiceConnectionManager {
  private readonly log: Logger;
  private readonly discord: DiscordClient;
  private active: ActiveVoiceSession | null = null;
  private readonly sessionEndedCallbacks = new Set<(reason: string) => void>();

  constructor(discord: DiscordClient, logger: Logger) {
    this.discord = discord;
    this.log = logger.child({ component: "voice-manager" });
  }

  hasActiveSession(): boolean {
    return this.active !== null;
  }

  getActiveSession(): ActiveVoiceSession | null {
    return this.active;
  }

  /**
   * Notifies callers when Discord tears down the voice connection outside our
   * own cleanup path (for example, the bot is kicked/disconnected from VC).
   */
  onSessionEnded(callback: (reason: string) => void): () => void {
    this.sessionEndedCallbacks.add(callback);
    return () => {
      this.sessionEndedCallbacks.delete(callback);
    };
  }

  getPlayer(): AudioPlayer | null {
    return this.active?.player ?? null;
  }

  /** Logged-in bot user id (for filtering self from receive subscriptions). */
  get discordUserId(): string | null {
    return this.discord.client.user?.id ?? null;
  }

  /**
   * Joins a voice channel, creates an audio player, and subscribes the
   * connection to it. Returns the active session.
   *
   * Throws CallBusy-style DiscordError if a session is already active.
   */
  async join(guildId: string, voiceChannelId: string): Promise<ActiveVoiceSession> {
    if (this.active) {
      throw new DiscordError(
        "A voice session is already active; refusing to start another",
      );
    }

    const guild = await this.discord.client.guilds
      .fetch(guildId)
      .catch((err) => {
        throw new DiscordError(`Failed to fetch guild "${guildId}"`, {
          cause: err,
        });
      });

    const channel = await guild.channels.fetch(voiceChannelId).catch((err) => {
      throw new DiscordError(
        `Failed to fetch voice channel "${voiceChannelId}"`,
        { cause: err },
      );
    });

    if (!channel || channel.type !== ChannelType.GuildVoice) {
      throw new DiscordError(
        `Channel "${voiceChannelId}" does not exist or is not a voice channel`,
      );
    }

    const voiceChannel = channel as VoiceChannel;

    const permissions = voiceChannel.permissionsFor(guild.members.me!);
    if (!permissions?.has("Connect") || !permissions.has("Speak")) {
      throw new DiscordError(
        `Bot lacks Connect/Speak permission in channel "${voiceChannel.name}"`,
      );
    }

    this.log.info(
      { guildId, voiceChannelId, channelName: voiceChannel.name },
      "Joining Discord voice channel",
    );

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      // Not self-deafened so the receiver can hear channel users for return audio.
      selfDeaf: false,
      selfMute: false,
    });

    this.attachConnectingDiagnostics(connection);

    try {
      await entersState(
        connection,
        VoiceConnectionStatus.Ready,
        CONNECTION_READY_TIMEOUT_MS,
      );
    } catch (err) {
      this.log.error(
        {
          status: connection.state.status,
          reason: connection.state.status === VoiceConnectionStatus.Disconnected
            ? connection.state.reason
            : undefined,
        },
        "Voice connection timed out before becoming ready",
      );
      connection.destroy();
      throw new DiscordError("Voice connection failed to become ready", {
        cause: err,
      });
    }

    const player = this.createPlayer();
    connection.subscribe(player);

    this.active = {
      guildId: guild.id,
      channel: voiceChannel,
      connection,
      player,
    };

    this.attachConnectionHandlers(connection);

    this.log.info(
      { voiceChannelId, channelName: voiceChannel.name },
      "Voice connection ready",
    );

    return this.active;
  }

  private createPlayer(): AudioPlayer {
    const player = createAudioPlayer();
    player.on("error", (err) => {
      this.log.error({ err }, "Audio player error");
    });
    player.on(AudioPlayerStatus.Idle, () => {
      this.log.debug("Audio player idle");
    });
    player.on(AudioPlayerStatus.Playing, () => {
      this.log.debug("Audio player playing");
    });
    return player;
  }

  /** Logs state transitions while waiting for Ready (helps diagnose DAVE/UDP issues). */
  private attachConnectingDiagnostics(connection: VoiceConnection): void {
    const logTransition = (status: VoiceConnectionStatus) => {
      this.log.debug({ status }, "Voice connection state changed");
    };
    logTransition(connection.state.status);
    for (const status of Object.values(VoiceConnectionStatus)) {
      connection.on(status, () => logTransition(status));
    }
  }

  private attachConnectionHandlers(connection: VoiceConnection): void {
    let notifiedEnded = false;
    const notifyEnded = (reason: string) => {
      if (notifiedEnded || this.active?.connection !== connection) {
        return;
      }
      notifiedEnded = true;
      this.active = null;
      for (const callback of this.sessionEndedCallbacks) {
        callback(reason);
      }
    };

    connection.on("error", (err) => {
      this.log.error({ err }, "Voice connection error");
    });
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      this.log.warn("Voice connection disconnected");
      notifyEnded("discord-disconnected");
    });
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      this.log.info("Voice connection destroyed");
      notifyEnded("discord-destroyed");
    });
  }

  /** Stops playback, leaves the channel, and clears the active session. */
  async leave(reason: string): Promise<void> {
    const session = this.active;
    if (!session) {
      return;
    }
    this.active = null;

    this.log.info(
      { reason, channelName: session.channel.name },
      "Leaving Discord voice channel",
    );

    try {
      session.player.stop(true);
    } catch (err) {
      this.log.warn({ err }, "Error stopping audio player");
    }

    try {
      if (session.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        session.connection.destroy();
      }
    } catch (err) {
      this.log.warn({ err }, "Error destroying voice connection");
    }
  }
}
