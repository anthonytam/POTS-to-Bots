import type { AudioPlayer, VoiceConnection } from "@discordjs/voice";
import type { VoiceChannel } from "discord.js";

/**
 * Represents an active voice session: the joined channel, its connection,
 * and the audio player attached to it. Owned by DiscordVoiceConnectionManager.
 */
export interface ActiveVoiceSession {
  guildId: string;
  channel: VoiceChannel;
  connection: VoiceConnection;
  player: AudioPlayer;
}
