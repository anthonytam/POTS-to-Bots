import prism from "prism-media";
import type { AsteriskCodec } from "./asteriskCodec.js";

/**
 * Discord voice expects 48kHz, 2-channel, signed 16-bit little-endian PCM
 * when feeding StreamType.Raw. These constants describe that target format.
 */
export const DISCORD_SAMPLE_RATE = 48_000;
export const DISCORD_CHANNELS = 2;

export interface PcmInputFormat {
  /** ffmpeg input sample format, e.g. "s16le" or "s16be". */
  sampleFormat: string;
  sampleRate: number;
  channels: number;
}

/**
 * Creates an ffmpeg transform stream that converts Asterisk external media
 * audio to the raw PCM format Discord's StreamType.Raw expects.
 */
export function createAsteriskToDiscordTranscoder(
  codec: AsteriskCodec,
): prism.FFmpeg {
  return new prism.FFmpeg({
    args: [
      "-loglevel",
      "error",
      // Raw telephony RTP can include brief gaps/glitches around DTMF; keep
      // ffmpeg alive instead of exiting on corrupt/short frames.
      "-fflags",
      "+discardcorrupt+genpts",
      "-err_detect",
      "ignore_err",
      "-f",
      codec.ffmpegFormat,
      "-ar",
      String(codec.sampleRate),
      "-ac",
      String(codec.channels),
      "-i",
      "pipe:0",
      "-f",
      "s16le",
      "-ar",
      String(DISCORD_SAMPLE_RATE),
      "-ac",
      String(DISCORD_CHANNELS),
    ],
  });
}

/**
 * Converts mixed Discord voice PCM to the format Asterisk external media
 * expects for outbound RTP.
 */
export function createDiscordToAsteriskTranscoder(
  codec: AsteriskCodec,
): prism.FFmpeg {
  return new prism.FFmpeg({
    args: [
      "-loglevel",
      "error",
      "-f",
      "s16le",
      "-ar",
      String(DISCORD_SAMPLE_RATE),
      "-ac",
      String(DISCORD_CHANNELS),
      "-i",
      "pipe:0",
      "-af",
      "pan=mono|c0=0.5*c0+0.5*c1",
      "-f",
      codec.ffmpegFormat,
      "-ar",
      String(codec.sampleRate),
      "-ac",
      String(codec.channels),
    ],
  });
}
