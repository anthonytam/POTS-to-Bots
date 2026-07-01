import type { Socket } from "node:dgram";
import type { Readable } from "node:stream";
import type { AsteriskCodec } from "./asteriskCodec.js";
import type { Logger } from "../logging/logger.js";

const RTP_HEADER_BYTES = 12;

export interface RtpEndpoint {
  address: string;
  port: number;
}

export interface AsteriskRtpSinkOptions {
  socket: Socket;
  codec: AsteriskCodec;
  /** Asterisk UNICASTRTP_LOCAL_* — preferred RTP destination when routable. */
  asteriskLocal?: RtpEndpoint | null;
  logger: Logger;
}

function isLoopback(address: string): boolean {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "0.0.0.0" ||
    address.toLowerCase() === "localhost"
  );
}

/**
 * Consumes encoded Asterisk media (e.g. ulaw), packetizes it as RTP with a
 * static payload type, and sends it to Asterisk on the shared UDP socket.
 */
export class AsteriskRtpSink {
  private readonly socket: Socket;
  private readonly codec: AsteriskCodec;
  private readonly log: Logger;
  private readonly asteriskLocal: RtpEndpoint | null;
  private symmetricRemote: RtpEndpoint | null = null;
  private readonly payloadType: number;
  private readonly frameBytes: number;
  private sequence = 0;
  private timestamp = 0;
  private readonly ssrc: number;
  private pcmBuffer = Buffer.alloc(0);
  private stream: Readable | null = null;
  private stopped = false;
  private packetsSent = 0;
  private warnedNoDestination = false;
  private warnedNoPcm = false;

  constructor(options: AsteriskRtpSinkOptions) {
    this.socket = options.socket;
    this.codec = options.codec;
    this.asteriskLocal =
      options.asteriskLocal && !isLoopback(options.asteriskLocal.address)
        ? options.asteriskLocal
        : null;
    this.log = options.logger.child({ component: "asterisk-rtp-sink" });

    if (options.codec.rtpPayloadType === null) {
      throw new Error(
        `Format "${options.codec.name}" has no static RTP payload type; return audio will not work`,
      );
    }
    this.payloadType = options.codec.rtpPayloadType;
    this.frameBytes = options.codec.frameBytes20ms;
    this.ssrc = (Math.random() * 0xffff_ffff) >>> 0;

    if (this.asteriskLocal) {
      this.log.info(
        { asteriskLocal: this.asteriskLocal, payloadType: this.payloadType },
        "Return RTP destination (Asterisk UNICASTRTP_LOCAL)",
      );
    }
  }

  /** Learns symmetric remote from an inbound RTP packet (fallback destination). */
  noteInboundRtp(_packet: Buffer, rinfo?: RtpEndpoint): void {
    if (rinfo && !this.symmetricRemote) {
      this.symmetricRemote = rinfo;
      this.log.info(
        { symmetricRemote: rinfo },
        "Learned symmetric RTP source from inbound packet",
      );
    }
  }

  attachPcmStream(stream: Readable): void {
    this.stream = stream;
    stream.on("data", (chunk: Buffer) => this.onMedia(chunk));
    stream.on("end", () => {
      this.log.debug("Return media stream ended");
    });
    stream.on("error", (err) => {
      this.log.error({ err }, "Return media stream error");
    });
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.pcmBuffer = Buffer.alloc(0);
    if (this.stream) {
      this.stream.removeAllListeners("data");
      this.stream.removeAllListeners("end");
      this.stream.removeAllListeners("error");
      this.stream = null;
    }
    this.log.info({ packetsSent: this.packetsSent }, "Stopped Asterisk RTP sink");
  }

  private destination(): RtpEndpoint | null {
    return this.asteriskLocal ?? this.symmetricRemote;
  }

  private onMedia(chunk: Buffer): void {
    if (this.stopped) {
      return;
    }
    if (!this.warnedNoPcm && chunk.length > 0) {
      this.warnedNoPcm = true;
      this.log.info(
        { bytes: chunk.length, codec: this.codec.name },
        "Return-path transcoder producing media",
      );
    }
    this.pcmBuffer = Buffer.concat([this.pcmBuffer, chunk]);
    while (this.pcmBuffer.length >= this.frameBytes) {
      const frame = this.pcmBuffer.subarray(0, this.frameBytes);
      this.pcmBuffer = this.pcmBuffer.subarray(this.frameBytes);
      this.sendFrame(frame);
    }
  }

  private sendFrame(payload: Buffer): void {
    const remote = this.destination();
    if (!remote) {
      if (!this.warnedNoDestination) {
        this.warnedNoDestination = true;
        this.log.warn(
          "Cannot send return RTP yet — waiting for Asterisk UNICASTRTP_LOCAL or inbound RTP",
        );
      }
      return;
    }

    const packet = this.buildRtpPacket(payload);
    this.socket.send(packet, remote.port, remote.address, (err) => {
      if (err) {
        this.log.error({ err, remote }, "Failed to send RTP packet to Asterisk");
      }
    });

    this.packetsSent++;
    if (this.packetsSent === 1) {
      this.log.info(
        {
          remote,
          payloadBytes: payload.length,
          payloadType: this.payloadType,
          codec: this.codec.name,
        },
        "First RTP packet sent to Asterisk (Discord -> caller)",
      );
    } else if (this.packetsSent % 500 === 0) {
      this.log.debug({ packetsSent: this.packetsSent }, "Return RTP packets sent");
    }
  }

  private buildRtpPacket(payload: Buffer): Buffer {
    const header = Buffer.alloc(RTP_HEADER_BYTES);
    header[0] = 0x80;
    header[1] = this.payloadType & 0x7f;
    header.writeUInt16BE(this.sequence & 0xffff, 2);
    header.writeUInt32BE(this.timestamp >>> 0, 4);
    header.writeUInt32BE(this.ssrc >>> 0, 8);

    this.sequence = (this.sequence + 1) & 0xffff;
    const samplesPerFrame =
      this.codec.name === "ulaw" || this.codec.name === "alaw"
        ? this.frameBytes
        : this.frameBytes / (this.codec.channels * 2);
    this.timestamp = (this.timestamp + samplesPerFrame) >>> 0;

    return Buffer.concat([header, payload]);
  }
}

/** Builds an RTP endpoint from Asterisk UNICASTRTP_LOCAL_* channel vars. */
export function rtpEndpointFromUnicastLocalVars(
  vars: Record<string, string | null>,
): RtpEndpoint | null {
  const address = vars.UNICASTRTP_LOCAL_ADDRESS;
  const portRaw = vars.UNICASTRTP_LOCAL_PORT;
  if (!address || !portRaw) {
    return null;
  }
  const port = Number(portRaw);
  if (!Number.isFinite(port) || port <= 0) {
    return null;
  }
  return { address, port };
}
