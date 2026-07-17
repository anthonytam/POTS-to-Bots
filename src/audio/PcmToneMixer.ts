import { PassThrough } from "node:stream";

/**
 * Stable PCM junction between ffmpeg and Discord.
 *
 * Discord's Opus pipeline reads from this stream (not from ffmpeg directly), so
 * a transcoder restart does not tear down Discord playback. Dial-pad tones are
 * written here so they are audible even when the caller is silent.
 */
export class PcmToneMixer extends PassThrough {
  inject(pcm: Buffer): void {
    if (pcm.length === 0 || this.destroyed) {
      return;
    }
    this.write(pcm);
  }
}
