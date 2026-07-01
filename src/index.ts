import "dotenv/config";
import type { Channel, Client } from "ari-client";
import { loadConfig } from "./config/loadConfig.js";
import { createLogger, type Logger } from "./logging/logger.js";
import { connectAri } from "./asterisk/ariClient.js";
import { CallSession } from "./asterisk/callSession.js";
import { DiscordClient } from "./discord/discordClient.js";
import { DiscordVoiceConnectionManager } from "./discord/voiceConnectionManager.js";
import { logExternalMediaNetworkHints } from "./util/network.js";
import { AppError } from "./util/errors.js";
import type { AppConfig } from "./config/schema.js";

/**
 * POTS to Bots entrypoint.
 *
 * Wires up config -> logging -> Discord -> Asterisk ARI, then handles inbound
 * calls one at a time. First draft: one-way caller audio into Discord.
 */
class App {
  private readonly config: AppConfig;
  private readonly log: Logger;
  private readonly discord: DiscordClient;
  private readonly voiceManager: DiscordVoiceConnectionManager;

  private ari: Client | null = null;
  private activeSession: CallSession | null = null;
  /** Channel ids we create internally (external media) and must NOT treat as
   * inbound calls when they enter Stasis. */
  private readonly internalChannelIds = new Set<string>();
  private shuttingDown = false;

  constructor(config: AppConfig, logger: Logger) {
    this.config = config;
    this.log = logger;
    this.discord = new DiscordClient(config.discord, logger);
    this.voiceManager = new DiscordVoiceConnectionManager(this.discord, logger);
  }

  async start(): Promise<void> {
    await this.discord.login();

    const voiceChannelIds = Object.values(this.config.channels).map(
      (c) => c.voiceChannelId,
    );
    await this.discord.validateChannels(
      this.config.discord.guildId,
      voiceChannelIds,
    );

    const em = this.config.asterisk.externalMedia;
    logExternalMediaNetworkHints(
      em.advertisedHost,
      em.portStart,
      em.portEnd,
      this.log,
    );

    this.ari = await connectAri(
      this.config.asterisk,
      this.config.app.stasisApp,
      this.log,
    );

    this.registerStasisHandlers(this.ari);
    this.ari.start(this.config.app.stasisApp);

    this.log.info(
      { stasisApp: this.config.app.stasisApp },
      `${this.config.app.name} is online. Dial responsibly.`,
    );
  }

  private registerStasisHandlers(ari: Client): void {
    ari.on("StasisStart", (_event: unknown, channel: Channel) => {
      void this.handleStasisStart(channel);
    });
  }

  private async handleStasisStart(channel: Channel): Promise<void> {
    // External media channels we created also enter Stasis; ignore them.
    if (this.internalChannelIds.has(channel.id)) {
      this.log.debug(
        { channelId: channel.id },
        "Ignoring internal (external media) channel StasisStart",
      );
      return;
    }

    // Single-call guard: gracefully reject a second concurrent caller.
    if (this.activeSession || this.voiceManager.hasActiveSession()) {
      this.log.warn(
        { channelId: channel.id },
        "A call is already active; rejecting new caller",
      );
      await channel.hangup().catch(() => undefined);
      return;
    }

    const session = new CallSession(channel, {
      client: this.ari!,
      config: this.config,
      voiceManager: this.voiceManager,
      logger: this.log,
      onFinished: (finished) => {
        if (this.activeSession === finished) {
          this.activeSession = null;
        }
      },
      registerInternalChannel: (id) => this.internalChannelIds.add(id),
    });
    this.activeSession = session;

    await session.start();
  }

  async shutdown(reason: string): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    this.log.info({ reason }, "Shutting down");

    if (this.activeSession) {
      await this.activeSession.cleanup("shutdown").catch(() => undefined);
      this.activeSession = null;
    }

    if (this.ari) {
      try {
        this.ari.stop();
      } catch (err) {
        this.log.warn({ err }, "Error stopping ARI");
      }
      this.ari = null;
    }

    await this.discord.destroy().catch(() => undefined);
    this.log.info("Shutdown complete");
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ level: config.app.logLevel });

  const app = new App(config, logger);

  const shutdown = (reason: string) => {
    app
      .shutdown(reason)
      .catch((err) => logger.error({ err }, "Error during shutdown"))
      .finally(() => process.exit(0));
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "Unhandled promise rejection");
  });

  await app.start();
}

main().catch((err) => {
  // Config/logger may not exist yet, so use a bare logger for startup errors.
  const logger = createLogger();
  if (err instanceof AppError) {
    logger.error({ err: { name: err.name, message: err.message } }, err.message);
  } else {
    logger.error({ err }, "Fatal startup error");
  }
  process.exit(1);
});
