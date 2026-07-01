import prism from "prism-media";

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
 * Creates an ffmpeg transform stream that converts raw PCM in the given input
 * format to the raw PCM format Discord's StreamType.Raw expects.
 *
 * Uses prism-media's FFmpeg wrapper, which spawns the system ffmpeg binary.
 * The `-f` reader options tell ffmpeg how to interpret the raw byte stream
 * (raw PCM has no header).
 */
export function createPcmToDiscordTranscoder(
  input: PcmInputFormat,
): prism.FFmpeg {
  return new prism.FFmpeg({
    args: [
      "-loglevel",
      "error",
      // Input: raw PCM on stdin (prism-media wires stdin to pipe:0).
      "-f",
      input.sampleFormat,
      "-ar",
      String(input.sampleRate),
      "-ac",
      String(input.channels),
      "-i",
      "pipe:0",
      // Output: raw PCM in Discord's expected format.
      // prism-media appends "pipe:1" automatically — do not add it here.
      "-f",
      "s16le",
      "-ar",
      String(DISCORD_SAMPLE_RATE),
      "-ac",
      String(DISCORD_CHANNELS),
    ],
  });
}
