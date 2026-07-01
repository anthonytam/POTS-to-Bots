import { Readable } from "node:stream";

/** Clamps a summed PCM sample to signed 16-bit range. */
function clampInt16(value: number): number {
  return Math.max(-32_768, Math.min(32_767, value));
}

/**
 * Mixes multiple signed 16-bit little-endian PCM streams into one output
 * stream at a fixed frame size. Used to combine Discord voice users before
 * transcoding toward Asterisk.
 */
export class PcmMixer extends Readable {
  private readonly frameBytes: number;
  private readonly userBuffers = new Map<string, Buffer>();
  private readonly tickMs: number;
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;

  /**
   * @param sampleRate   Samples per second (e.g. 48_000).
   * @param channels     Channel count (Discord voice is stereo).
   * @param frameMs      Frame duration in milliseconds (20ms matches Opus).
   */
  constructor(sampleRate: number, channels: number, frameMs = 20) {
    super();
    this.tickMs = frameMs;
    // int16 = 2 bytes per sample.
    this.frameBytes = Math.floor((sampleRate * channels * frameMs) / 1000) * 2;
  }

  /** Registers or replaces a user's pending PCM buffer queue. */
  addUser(userId: string): void {
    if (!this.userBuffers.has(userId)) {
      this.userBuffers.set(userId, Buffer.alloc(0));
    }
  }

  removeUser(userId: string): void {
    this.userBuffers.delete(userId);
  }

  /** Appends decoded PCM from one Discord user. */
  pushFromUser(userId: string, chunk: Buffer): void {
    const existing = this.userBuffers.get(userId);
    if (!existing) {
      return;
    }
    this.userBuffers.set(userId, Buffer.concat([existing, chunk]));
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.interval = setInterval(() => this.emitFrame(), this.tickMs);
  }

  stop(): void {
    if (!this.running) {
      return;
    }
    this.running = false;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    this.userBuffers.clear();
    this.push(null);
  }

  private emitFrame(): void {
    if (!this.running) {
      return;
    }

    const frame = this.mixFrame();
    const ok = this.push(frame);
    if (!ok) {
      // Realtime path: drop backpressure rather than block the mixer tick.
    }
  }

  private mixFrame(): Buffer {
    const frame = Buffer.alloc(this.frameBytes);
    const contributors: Buffer[] = [];

    for (const [userId, buf] of this.userBuffers) {
      if (buf.length >= this.frameBytes) {
        contributors.push(buf.subarray(0, this.frameBytes));
        this.userBuffers.set(userId, buf.subarray(this.frameBytes));
      } else if (buf.length > 0) {
        const padded = Buffer.alloc(this.frameBytes);
        buf.copy(padded);
        contributors.push(padded);
        this.userBuffers.set(userId, Buffer.alloc(0));
      }
    }

    if (contributors.length === 0) {
      return frame;
    }

    for (let i = 0; i < this.frameBytes; i += 2) {
      let sum = 0;
      for (const contributor of contributors) {
        sum += contributor.readInt16LE(i);
      }
      frame.writeInt16LE(clampInt16(sum), i);
    }

    return frame;
  }

  override _read(): void {
    // Frames are pushed on the interval timer.
  }
}
