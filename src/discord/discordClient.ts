import { generateDependencyReport } from "@discordjs/voice";
import { Client, GatewayIntentBits, type Guild } from "discord.js";
import type { Logger } from "../logging/logger.js";
import { DiscordError } from "../util/errors.js";
import type { AppConfig, ChannelConfig } from "../config/schema.js";

/**
 * Thin wrapper around the discord.js Client that owns login/lifecycle.
 *
 * We only need the Guilds and GuildVoiceStates intents for joining voice
 * channels; no message content intent is required for the first draft.
 */
export class DiscordClient {
  readonly client: Client;
  private readonly log: Logger;
  private readonly config: AppConfig["discord"];
  private ready = false;

  constructor(config: AppConfig["discord"], logger: Logger) {
    this.config = config;
    this.log = logger.child({ component: "discord-client" });
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });

    this.client.on("error", (err) => {
      this.log.error({ err }, "Discord client error");
    });
    this.client.on("warn", (msg) => {
      this.log.warn({ msg }, "Discord client warning");
    });
  }

  /** Logs in and resolves once the client is ready. */
  async login(): Promise<void> {
    if (this.ready) {
      return;
    }

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onReady = () => {
        this.ready = true;
        this.log.info(
          { user: this.client.user?.tag },
          "Discord bot logged in and ready",
        );
        this.log.debug(
          { report: generateDependencyReport() },
          "Voice dependency report",
        );
        resolvePromise();
      };

      this.client.once("clientReady", onReady);

      this.client.login(this.config.token).catch((err) => {
        this.client.off("clientReady", onReady);
        const detail =
          err instanceof Error
            ? err.message
            : typeof err === "string"
              ? err
              : undefined;
        rejectPromise(
          new DiscordError(
            detail ? `Discord login failed: ${detail}` : "Discord login failed",
            { cause: err },
          ),
        );
      });
    });
  }

  /**
   * Validates that each configured guild exists and its voice channel is
   * present and is actually a voice channel. Logs warnings for anything
   * missing rather than hard-failing, since a caller may only ever use a
   * subset of channels.
   */
  async validateChannels(channels: ChannelConfig[]): Promise<void> {
    const guildIds = [...new Set(channels.map((c) => c.guildId))];
    const guilds = new Map<string, Guild>();

    for (const guildId of guildIds) {
      const guild = await this.client.guilds.fetch(guildId).catch(() => null);
      if (!guild) {
        throw new DiscordError(
          `Configured Discord guild "${guildId}" not found or bot is not a member`,
        );
      }
      guilds.set(guildId, guild);
    }

    for (const { guildId, voiceChannelId, name } of channels) {
      const guild = guilds.get(guildId)!;
      const channel = await guild.channels
        .fetch(voiceChannelId)
        .catch(() => null);
      if (!channel) {
        this.log.warn(
          { guildId, voiceChannelId, name },
          "Configured voice channel not found",
        );
        continue;
      }
      if (!channel.isVoiceBased()) {
        this.log.warn(
          { guildId, voiceChannelId, name, type: channel.type },
          "Configured channel is not a voice channel",
        );
      }
    }

    this.log.info(
      {
        guilds: [...guilds.values()].map((g) => ({ guildId: g.id, guildName: g.name })),
        channelCount: channels.length,
      },
      "Validated Discord guilds and channels",
    );
  }

  async destroy(): Promise<void> {
    this.ready = false;
    await this.client.destroy();
    this.log.info("Discord client destroyed");
  }
}
