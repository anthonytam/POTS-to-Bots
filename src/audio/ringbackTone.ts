import {
  DISCORD_CHANNELS,
  DISCORD_SAMPLE_RATE,
} from "./transcode.js";

/** US ringback: 440 Hz + 480 Hz. */
const RING_LOW_HZ = 440;
const RING_HIGH_HZ = 480;
/** ~20% of the original 0.18 level — ringback was too hot in Discord. */
const DEFAULT_AMPLITUDE = 0.036;

/** Classic North American cadence: 2s on / 4s off. */
export const RINGBACK_ON_MS = 2000;
export const RINGBACK_OFF_MS = 4000;

/** Short frames so stopRingback takes effect within ~20ms (not a queued 2s burst). */
export const RINGBACK_FRAME_MS = 20;

const SILENCE_FRAME = Buffer.alloc(
  Math.floor((DISCORD_SAMPLE_RATE * RINGBACK_FRAME_MS) / 1000) *
    DISCORD_CHANNELS *
    2,
);

/** Pre-zeroed PCM frame used to keep Discord's player from going Idle. */
export function silencePcmFrame(): Buffer {
  return SILENCE_FRAME;
}

/**
 * Synthesizes one short ringback PCM frame (Discord StreamType.Raw:
 * 48 kHz, stereo, signed 16-bit little-endian).
 *
 * `phaseSample` continues the sine phase across frames to avoid clicks.
 */
export function synthesizeRingbackFrame(
  phaseSample: number,
  options?: { durationMs?: number; amplitude?: number },
): { pcm: Buffer; nextPhaseSample: number } {
  const durationMs = options?.durationMs ?? RINGBACK_FRAME_MS;
  const amplitude = options?.amplitude ?? DEFAULT_AMPLITUDE;
  const sampleCount = Math.floor((DISCORD_SAMPLE_RATE * durationMs) / 1000);
  const pcm = Buffer.alloc(sampleCount * DISCORD_CHANNELS * 2);

  for (let i = 0; i < sampleCount; i++) {
    const t = (phaseSample + i) / DISCORD_SAMPLE_RATE;
    const sample =
      amplitude *
      (Math.sin(2 * Math.PI * RING_LOW_HZ * t) +
        Math.sin(2 * Math.PI * RING_HIGH_HZ * t));
    const int16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    const offset = i * DISCORD_CHANNELS * 2;
    pcm.writeInt16LE(int16, offset);
    pcm.writeInt16LE(int16, offset + 2);
  }

  return { pcm, nextPhaseSample: phaseSample + sampleCount };
}
