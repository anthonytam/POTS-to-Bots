import {
  ChannelType,
  REST,
  Routes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Client,
  type GuildMember,
  type RESTPostAPIApplicationCommandsJSONBody,
} from "discord.js";
import type { Logger } from "../logging/logger.js";
import type { AppConfig } from "../config/schema.js";
import { AppError } from "../util/errors.js";

export const CALL_IN_COMMAND = "call-in";

export type CallInHandler = (params: {
  interaction: ChatInputCommandInteraction;
  number: string;
  guildId: string;
  voiceChannelId: string;
  voiceChannelName: string;
  requestedBy: string;
}) => Promise<void>;

/** Builds the slash command payload registered with Discord. */
export function buildSlashCommands(): RESTPostAPIApplicationCommandsJSONBody[] {
  return [
    new SlashCommandBuilder()
      .setName(CALL_IN_COMMAND)
      .setDescription(
        "Join your voice channel and call a phone number (you will hear ringing)",
      )
      .addStringOption((opt) =>
        opt
          .setName("number")
          .setDescription("Phone number to dial")
          .setRequired(true)
          .setMaxLength(32),
      )
      .toJSON(),
  ];
}

/**
 * Registers guild-scoped slash commands for every guild the bot is in.
 * Guild commands propagate immediately (unlike global commands).
 */
export async function registerSlashCommands(params: {
  client: Client;
  token: string;
  logger: Logger;
}): Promise<void> {
  const { client, token, logger } = params;
  const log = logger.child({ component: "slash-commands" });

  if (!client.user) {
    throw new AppError("Cannot register slash commands before Discord login");
  }

  const applicationId = client.application?.id ?? client.user.id;
  const body = buildSlashCommands();
  const rest = new REST({ version: "10" }).setToken(token);

  const guilds = [...client.guilds.cache.values()];
  if (guilds.length === 0) {
    log.warn("Bot is not in any guilds; slash commands were not registered");
    return;
  }

  for (const guild of guilds) {
    try {
      await rest.put(Routes.applicationGuildCommands(applicationId, guild.id), {
        body,
      });
      log.info(
        { guildId: guild.id, guildName: guild.name, commands: body.map((c) => c.name) },
        "Registered guild slash commands",
      );
    } catch (err) {
      log.error(
        { err, guildId: guild.id, guildName: guild.name },
        "Failed to register guild slash commands",
      );
    }
  }
}

/**
 * Attaches interactionCreate handling for /call-in.
 * Returns a disposer that removes the listener.
 */
export function attachSlashCommandHandler(params: {
  client: Client;
  config: AppConfig;
  logger: Logger;
  onCallIn: CallInHandler;
}): () => void {
  const { client, config, logger, onCallIn } = params;
  const log = logger.child({ component: "slash-commands" });

  const listener = (interaction: unknown) => {
    void handleInteraction(interaction, config, log, onCallIn);
  };

  client.on("interactionCreate", listener);
  return () => {
    client.off("interactionCreate", listener);
  };
}

async function handleInteraction(
  interaction: unknown,
  config: AppConfig,
  log: Logger,
  onCallIn: CallInHandler,
): Promise<void> {
  if (
    !interaction ||
    typeof interaction !== "object" ||
    !("isChatInputCommand" in interaction)
  ) {
    return;
  }

  const chat = interaction as ChatInputCommandInteraction;
  if (!chat.isChatInputCommand() || chat.commandName !== CALL_IN_COMMAND) {
    return;
  }

  if (!config.outbound) {
    await chat.reply({
      content:
        "Outbound dialing is not configured. Add an `outbound` section to pots-to-bots.yaml.",
      ephemeral: true,
    });
    return;
  }

  if (!chat.guildId || !chat.guild) {
    await chat.reply({
      content: "This command can only be used in a server.",
      ephemeral: true,
    });
    return;
  }

  const number = chat.options.getString("number", true);
  const member = await resolveGuildMember(chat);
  const voice = member?.voice.channel;

  if (!voice || voice.type !== ChannelType.GuildVoice) {
    await chat.reply({
      content: "Join a voice channel first, then run `/call-in`.",
      ephemeral: true,
    });
    return;
  }

  log.info(
    {
      userId: chat.user.id,
      userTag: chat.user.tag,
      guildId: chat.guildId,
      voiceChannelId: voice.id,
      voiceChannelName: voice.name,
      number,
    },
    "Received /call-in",
  );

  await chat.deferReply({ ephemeral: true });

  try {
    await onCallIn({
      interaction: chat,
      number,
      guildId: chat.guildId,
      voiceChannelId: voice.id,
      voiceChannelName: voice.name,
      requestedBy: `${chat.user.tag} (${chat.user.id})`,
    });
  } catch (err) {
    log.error({ err }, "/call-in handler failed");
    const message =
      err instanceof AppError
        ? err.message
        : "Failed to start the call. Check the bridge logs.";
    if (chat.deferred || chat.replied) {
      await chat.editReply({ content: message }).catch(() => undefined);
    } else {
      await chat.reply({ content: message, ephemeral: true }).catch(() => undefined);
    }
  }
}

async function resolveGuildMember(
  interaction: ChatInputCommandInteraction,
): Promise<GuildMember | null> {
  if (interaction.member && "voice" in interaction.member) {
    return interaction.member as GuildMember;
  }
  if (!interaction.guild) {
    return null;
  }
  return interaction.guild.members.fetch(interaction.user.id).catch(() => null);
}
