import "dotenv/config";
import type { Channel, Client, StasisStartEvent } from "ari-client";
import { loadConfig } from "./config/loadConfig.js";
import { createLogger, type Logger } from "./logging/logger.js";
import { connectAri } from "./asterisk/ariClient.js";
import { CallSession } from "./asterisk/callSession.js";
import { OutboundCallSession } from "./asterisk/outboundCallSession.js";
import { DiscordClient } from "./discord/discordClient.js";
import { DiscordVoiceConnectionManager } from "./discord/voiceConnectionManager.js";
import {
  attachSlashCommandHandler,
  registerSlashCommands,
} from "./discord/slashCommands.js";
import { logExternalMediaNetworkHints } from "./util/network.js";
import { AppError } from "./util/errors.js";
import type { AppConfig } from "./config/schema.js";

type ActiveSession = CallSession | OutboundCallSession;

/**
 * POTS to Bots entrypoint.
 *
 * Wires up config -> logging -> Discord -> Asterisk ARI, then handles inbound
 * calls and Discord `/call-in` outbound dials one at a time.
 */
class App {
  private readonly config: AppConfig;
  private readonly log: Logger;
  private readonly discord: DiscordClient;
  private readonly voiceManager: DiscordVoiceConnectionManager;

  private ari: Client | null = null;
  private activeSession: ActiveSession | null = null;
  /** Channel ids we create internally (external media) and must NOT treat as
   * inbound calls when they enter Stasis. */
  private readonly internalChannelIds = new Set<string>();
  /** Far-end channels created for `/call-in` (ignored by inbound handler). */
  private readonly outboundChannelIds = new Set<string>();
  private detachSlashCommands: (() => void) | null = null;
  private detachVoiceSessionEnded: (() => void) | null = null;
  private shuttingDown = false;

  constructor(config: AppConfig, logger: Logger) {
    this.config = config;
    this.log = logger;
    this.discord = new DiscordClient(config.discord, logger);
    this.voiceManager = new DiscordVoiceConnectionManager(this.discord, logger);
    this.detachVoiceSessionEnded = this.voiceManager.onSessionEnded((reason) => {
      void this.handleDiscordVoiceSessionEnded(reason);
    });
  }

  async start(): Promise<void> {
    // Connect ARI before Discord so a Discord hang/failure still surfaces the
    // Asterisk status clearly, and inbound Stasis is ready as soon as possible.
    this.ari = await connectAri(
      this.config.asterisk,
      this.config.app.stasisApp,
      this.log,
    );
    this.registerStasisHandlers(this.ari);
    this.ari.start(this.config.app.stasisApp);

    await this.discord.login();

    await this.discord.validateChannels(
      Object.values(this.config.channels),
    );

    await registerSlashCommands({
      client: this.discord.client,
      token: this.config.discord.token,
      logger: this.log,
    });

    this.detachSlashCommands = attachSlashCommandHandler({
      client: this.discord.client,
      config: this.config,
      logger: this.log,
      onCallIn: (params) => this.handleCallIn(params),
    });

    const em = this.config.asterisk.externalMedia;
    logExternalMediaNetworkHints(
      em.advertisedHost,
      em.portStart,
      em.portEnd,
      this.log,
    );

    this.log.info(
      {
        stasisApp: this.config.app.stasisApp,
        outboundEnabled: Boolean(this.config.outbound),
      },
      `${this.config.app.name} is online. Dial responsibly.`,
    );
  }

  private registerStasisHandlers(ari: Client): void {
    ari.on("StasisStart", (event: StasisStartEvent, channel: Channel) => {
      void this.handleStasisStart(event, channel);
    });
  }

  private async handleStasisStart(
    event: StasisStartEvent,
    channel: Channel,
  ): Promise<void> {
    // External media channels we created also enter Stasis; ignore them.
    if (this.internalChannelIds.has(channel.id)) {
      this.log.debug(
        { channelId: channel.id },
        "Ignoring internal (external media) channel StasisStart",
      );
      return;
    }

    // Outbound far-end channels from /call-in are owned by OutboundCallSession.
    if (
      this.outboundChannelIds.has(channel.id) ||
      event.args?.includes("outbound")
    ) {
      this.log.debug(
        { channelId: channel.id, args: event.args },
        "Ignoring outbound channel StasisStart",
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

  private async handleCallIn(params: {
    number: string;
    guildId: string;
    voiceChannelId: string;
    voiceChannelName: string;
    requestedBy: string;
    interaction: { editReply: (options: { content: string }) => Promise<unknown> };
  }): Promise<void> {
    if (!this.ari) {
      throw new AppError("Asterisk ARI is not connected yet");
    }
    if (!this.config.outbound) {
      throw new AppError("Outbound dialing is not configured");
    }
    if (this.activeSession || this.voiceManager.hasActiveSession()) {
      throw new AppError(
        "A call is already active. Hang up or wait for it to finish.",
      );
    }

    const session = new OutboundCallSession(
      {
        rawNumber: params.number,
        guildId: params.guildId,
        voiceChannelId: params.voiceChannelId,
        requestedBy: params.requestedBy,
      },
      {
        client: this.ari,
        config: this.config,
        voiceManager: this.voiceManager,
        logger: this.log,
        onFinished: (finished) => {
          if (this.activeSession === finished) {
            this.activeSession = null;
          }
        },
        registerInternalChannel: (id) => this.internalChannelIds.add(id),
        registerOutboundChannel: (id) => this.outboundChannelIds.add(id),
        unregisterOutboundChannel: (id) => this.outboundChannelIds.delete(id),
      },
    );
    this.activeSession = session;

    try {
      const { number } = await session.start();
      await params.interaction.editReply({
        content: `Calling **${number}** into **${params.voiceChannelName}**. You should hear ringing shortly.`,
      });
    } catch (err) {
      if (this.activeSession === session) {
        this.activeSession = null;
      }
      throw err;
    }
  }

  private async handleDiscordVoiceSessionEnded(reason: string): Promise<void> {
    const session = this.activeSession;
    if (!session) {
      return;
    }
    this.log.warn({ reason }, "Discord voice session ended; cleaning up call");
    await session.cleanup(reason).catch((err) => {
      this.log.warn({ err, reason }, "Error cleaning up after Discord disconnect");
    });
    if (this.activeSession === session) {
      this.activeSession = null;
    }
  }

  async shutdown(reason: string): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    this.log.info({ reason }, "Shutting down");

    if (this.detachSlashCommands) {
      this.detachSlashCommands();
      this.detachSlashCommands = null;
    }

    if (this.detachVoiceSessionEnded) {
      this.detachVoiceSessionEnded();
      this.detachVoiceSessionEnded = null;
    }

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
    const cause =
      err.cause instanceof Error
        ? { name: err.cause.name, message: err.cause.message }
        : err.cause !== undefined
          ? { message: String(err.cause) }
          : undefined;
    logger.error(
      { err: { name: err.name, message: err.message, cause } },
      err.message,
    );
  } else {
    logger.error({ err }, "Fatal startup error");
  }
  process.exit(1);
});
