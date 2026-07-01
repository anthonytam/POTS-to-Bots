import { AudioPipelineError } from "../util/errors.js";

/**
 * Asterisk external media codec metadata.
 *
 * IMPORTANT: Asterisk only accepts *return* RTP for codecs with a static
 * payload type (ulaw=0, alaw=8, g722=9). Dynamic payloads such as slin16
 * (typically PT 118) work inbound but Asterisk silently drops return RTP.
 * See: https://community.asterisk.org/t/dont-hear-audio-streamed-back-to-external-media-channel/94897
 */
export interface AsteriskCodec {
  /** Config / ARI format string. */
  name: string;
  /** ffmpeg raw input/output format name. */
  ffmpegFormat: string;
  sampleRate: number;
  channels: number;
  /** Static RTP payload type for outbound packets (null = dynamic / return broken). */
  rtpPayloadType: number | null;
  /** 20 ms RTP payload size in bytes. */
  frameBytes20ms: number;
}

const CODECS: Record<string, AsteriskCodec> = {
  ulaw: {
    name: "ulaw",
    ffmpegFormat: "mulaw",
    sampleRate: 8_000,
    channels: 1,
    rtpPayloadType: 0,
    frameBytes20ms: 160,
  },
  alaw: {
    name: "alaw",
    ffmpegFormat: "alaw",
    sampleRate: 8_000,
    channels: 1,
    rtpPayloadType: 8,
    frameBytes20ms: 160,
  },
  slin: {
    name: "slin",
    ffmpegFormat: "s16be",
    sampleRate: 8_000,
    channels: 1,
    rtpPayloadType: null,
    frameBytes20ms: 320,
  },
  slin16: {
    name: "slin16",
    ffmpegFormat: "s16be",
    sampleRate: 16_000,
    channels: 1,
    rtpPayloadType: null,
    frameBytes20ms: 640,
  },
};

export function asteriskCodec(format: string): AsteriskCodec {
  const codec = CODECS[format];
  if (!codec) {
    throw new AudioPipelineError(
      `Unsupported external media format "${format}". Use ulaw or alaw for two-way RTP.`,
    );
  }
  return codec;
}

/** True when Asterisk can accept return RTP for this format. */
export function supportsBidirectionalRtp(format: string): boolean {
  return asteriskCodec(format).rtpPayloadType !== null;
}
