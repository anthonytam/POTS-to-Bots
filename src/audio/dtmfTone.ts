import {
  DISCORD_CHANNELS,
  DISCORD_SAMPLE_RATE,
} from "./transcode.js";

/** Standard DTMF low/high frequency pairs (Hz). */
const DTMF_FREQUENCIES: Record<string, [number, number]> = {
  "1": [697, 1209],
  "2": [697, 1336],
  "3": [697, 1477],
  A: [697, 1633],
  "4": [770, 1209],
  "5": [770, 1336],
  "6": [770, 1477],
  B: [770, 1633],
  "7": [852, 1209],
  "8": [852, 1336],
  "9": [852, 1477],
  C: [852, 1633],
  "*": [941, 1209],
  "0": [941, 1336],
  "#": [941, 1477],
  D: [941, 1633],
};

const DEFAULT_DURATION_MS = 200;
const DEFAULT_AMPLITUDE = 0.04;

/**
 * Synthesizes a DTMF digit as Discord StreamType.Raw PCM
 * (48 kHz, stereo, signed 16-bit little-endian).
 */
export function synthesizeDtmfTone(
  digit: string,
  options?: { durationMs?: number; amplitude?: number },
): Buffer | null {
  const freqs = DTMF_FREQUENCIES[digit];
  if (!freqs) {
    return null;
  }

  const durationMs = options?.durationMs ?? DEFAULT_DURATION_MS;
  const amplitude = options?.amplitude ?? DEFAULT_AMPLITUDE;
  const [lowHz, highHz] = freqs;
  const sampleCount = Math.floor((DISCORD_SAMPLE_RATE * durationMs) / 1000);
  const pcm = Buffer.alloc(sampleCount * DISCORD_CHANNELS * 2);

  for (let i = 0; i < sampleCount; i++) {
    const t = i / DISCORD_SAMPLE_RATE;
    // Soft attack/release to avoid clicks in Discord.
    const attack = Math.min(1, i / (DISCORD_SAMPLE_RATE * 0.01));
    const release = Math.min(1, (sampleCount - i) / (DISCORD_SAMPLE_RATE * 0.01));
    const envelope = Math.min(attack, release);
    const sample =
      amplitude *
      envelope *
      (Math.sin(2 * Math.PI * lowHz * t) + Math.sin(2 * Math.PI * highHz * t));
    const int16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    const offset = i * DISCORD_CHANNELS * 2;
    pcm.writeInt16LE(int16, offset);
    pcm.writeInt16LE(int16, offset + 2);
  }

  return pcm;
}
