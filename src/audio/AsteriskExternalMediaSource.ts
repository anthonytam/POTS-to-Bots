import { createSocket, type Socket } from "node:dgram";
import { Readable } from "node:stream";
import type { Logger } from "../logging/logger.js";
import { AudioPipelineError } from "../util/errors.js";
import type { RtpEndpoint } from "./AsteriskRtpSink.js";

/** Minimum RTP header size in bytes (no CSRC identifiers). */
const RTP_HEADER_MIN_BYTES = 12;

export interface ExternalMediaSourceOptions {
  bindHost: string;
  /** Inclusive UDP port range to try binding within. */
  portStart: number;
  portEnd: number;
}

/**
 * Receives Asterisk External Media over RTP on a UDP socket and exposes the
 * decoded payload (raw PCM for slin/slin16) as a Readable stream.
 *
 * RTP framing handled here:
 *   - Strip the 12-byte fixed header + any CSRC identifiers.
 *   - Skip the RTP extension header if the X bit is set.
 *   - Push the remaining payload bytes downstream.
 *
 * NOTE on endianness: RTP L16 is defined big-endian, but Asterisk's slin/
 * slin16 external media payloads are host-endian PCM in practice. The
 * downstream transcoder is told which sample format to assume; if audio comes
 * out as static, flip the sample format (s16le <-> s16be) in the pipeline.
 * TODO: confirm against a live Asterisk and make this authoritative.
 *
 * This source strips RTP headers and passes codec payloads (ulaw, alaw, slin,
 * etc.) to ffmpeg for decoding. Use ulaw/alaw for two-way RTP.
 */
export class AsteriskExternalMediaSource extends Readable {
  private readonly log: Logger;
  private readonly options: ExternalMediaSourceOptions;
  private udpSocket: Socket | null = null;
  private boundPort: number | null = null;
  private isClosed = false;
  private packetsReceived = 0;
  private skippedNonAudioPackets = 0;
  private loggedFirstHeader = false;
  private loggedNonRtp = false;
  private receiveWatchdog: ReturnType<typeof setTimeout> | null = null;
  /** When set, only RTP payloads with this PT are pushed downstream (skips
   * telephone-event / CN / other non-audio packets that would corrupt ffmpeg). */
  private expectedPayloadType: number | null = null;
  /**
   * When set, only accept RTP from this Asterisk endpoint (UNICASTRTP_LOCAL).
   * Port 18000 is reused across calls; a stale sender on another RTP port can
   * otherwise interleave garbage/tone into the Discord path.
   */
  private expectedRemote: RtpEndpoint | null = null;
  /**
   * When false, UDP/RTP is still observed for return-path learning, but payloads
   * are not pushed into the Readable. Prevents buffering stale or early packets
   * into ffmpeg before the Discord transcoder is attached.
   */
  private payloadStreamEnabled = false;
  private droppedBeforeEnable = 0;
  private droppedWrongRemote = 0;
  private readonly rtpListeners = new Set<
    (packet: Buffer, rinfo?: RtpEndpoint) => void
  >();

  constructor(options: ExternalMediaSourceOptions, logger: Logger) {
    super();
    this.options = options;
    this.log = logger.child({ component: "external-media-source" });
  }

  /**
   * Restricts the Readable payload stream to a single RTP payload type.
   * Raw RTP listeners (return-path learning) still see every packet.
   */
  setExpectedPayloadType(payloadType: number | null): void {
    this.expectedPayloadType = payloadType;
  }

  /**
   * Accept RTP only from Asterisk's UNICASTRTP_LOCAL address/port for this call.
   */
  setExpectedRemote(remote: RtpEndpoint | null): void {
    this.expectedRemote = remote;
    this.droppedWrongRemote = 0;
    if (remote) {
      this.log.info(
        { expectedRemote: remote },
        "Pinned RTP source to Asterisk UNICASTRTP_LOCAL",
      );
    }
  }

  /**
   * Begin forwarding RTP payloads to the Readable (Discord transcoder).
   * Call only after a consumer is attached so packets are not buffered.
   */
  enablePayloadStream(): void {
    if (this.payloadStreamEnabled) {
      return;
    }
    this.payloadStreamEnabled = true;
    if (this.droppedBeforeEnable > 0 || this.droppedWrongRemote > 0) {
      this.log.info(
        {
          droppedBeforeEnable: this.droppedBeforeEnable,
          droppedWrongRemote: this.droppedWrongRemote,
        },
        "Enabled RTP payload stream",
      );
      this.droppedBeforeEnable = 0;
    } else {
      this.log.info("Enabled RTP payload stream");
    }
  }

  /** Stop forwarding RTP payloads to the Readable. */
  disablePayloadStream(): void {
    this.payloadStreamEnabled = false;
  }

  /**
   * Binds the UDP socket to the first available port in the configured range.
   * Resolves with the bound port, which must be advertised to Asterisk.
   */
  async bind(): Promise<number> {
    for (let port = this.options.portStart; port <= this.options.portEnd; port++) {
      try {
        this.boundPort = await this.tryBind(port);
        this.log.info(
          { port: this.boundPort, bindHost: this.options.bindHost },
          "External media RTP socket bound",
        );
        return this.boundPort;
      } catch (err) {
        this.log.debug({ port, err }, "Port unavailable, trying next");
      }
    }
    throw new AudioPipelineError(
      `No available UDP port in range ${this.options.portStart}-${this.options.portEnd} for external media`,
    );
  }

  private tryBind(port: number): Promise<number> {
    return new Promise<number>((resolvePromise, rejectPromise) => {
      const socket = createSocket("udp4");

      const onError = (err: Error) => {
        socket.removeAllListeners();
        socket.close();
        rejectPromise(err);
      };

      socket.once("error", onError);

      socket.bind(port, this.options.bindHost, () => {
        socket.off("error", onError);
        socket.on("error", (err) => {
          this.log.error({ err }, "External media socket error");
          this.destroy(err);
        });
        socket.on("message", (msg, rinfo) => this.handlePacket(msg, rinfo));
        this.udpSocket = socket;
        resolvePromise(port);
      });
    });
  }

  /** Registers a callback for each raw inbound RTP packet (before payload decode). */
  onRtpReceived(
    listener: (packet: Buffer, rinfo?: RtpEndpoint) => void,
  ): void {
    this.rtpListeners.add(listener);
  }

  /** The bound UDP socket — shared with AsteriskRtpSink for symmetric RTP. */
  get socket(): Socket {
    if (!this.udpSocket) {
      throw new AudioPipelineError("External media socket is not bound yet");
    }
    return this.udpSocket;
  }

  private handlePacket(
    packet: Buffer,
    rinfo?: { address: string; port: number },
  ): void {
    if (this.isClosed || packet.length < RTP_HEADER_MIN_BYTES) {
      return;
    }

    const endpoint = rinfo
      ? { address: rinfo.address, port: rinfo.port }
      : undefined;

    // After external media is created we know Asterisk's RTP source. Ignore any
    // other UDP (stale sessions still spraying the reused listen port).
    if (
      this.expectedRemote &&
      (!endpoint ||
        endpoint.address !== this.expectedRemote.address ||
        endpoint.port !== this.expectedRemote.port)
    ) {
      this.droppedWrongRemote++;
      if (
        this.droppedWrongRemote === 1 ||
        this.droppedWrongRemote % 100 === 0
      ) {
        this.log.warn(
          {
            from: endpoint
              ? `${endpoint.address}:${endpoint.port}`
              : undefined,
            expectedRemote: this.expectedRemote,
            droppedWrongRemote: this.droppedWrongRemote,
          },
          "Ignoring RTP from unexpected remote (stale sender on reused port?)",
        );
      }
      return;
    }

    for (const listener of this.rtpListeners) {
      listener(packet, endpoint);
    }

    const firstByte = packet[0]!;
    const version = firstByte >> 6;
    if (version !== 2) {
      if (!this.loggedNonRtp) {
        this.loggedNonRtp = true;
        this.log.warn(
          {
            version,
            bytes: packet.length,
            from: rinfo ? `${rinfo.address}:${rinfo.port}` : undefined,
          },
          "Ignoring non-RTPv2 UDP packet from Asterisk",
        );
      }
      return;
    }

    const payloadType = packet[1]! & 0x7f;
    const marker = (packet[1]! & 0x80) !== 0;
    if (!this.loggedFirstHeader) {
      this.loggedFirstHeader = true;
      this.log.info(
        {
          payloadType,
          expectedPayloadType: this.expectedPayloadType,
          expectedRemote: this.expectedRemote,
          marker,
          bytes: packet.length,
          from: rinfo ? `${rinfo.address}:${rinfo.port}` : undefined,
        },
        "First RTPv2 packet header from Asterisk",
      );
    }

    if (
      this.expectedPayloadType !== null &&
      payloadType !== this.expectedPayloadType
    ) {
      this.skippedNonAudioPackets++;
      if (
        this.skippedNonAudioPackets === 1 ||
        this.skippedNonAudioPackets % 50 === 0
      ) {
        this.log.warn(
          {
            payloadType,
            expectedPayloadType: this.expectedPayloadType,
            skippedNonAudioPackets: this.skippedNonAudioPackets,
            bytes: packet.length,
            from: rinfo ? `${rinfo.address}:${rinfo.port}` : undefined,
          },
          "Skipping RTP packet: payload type does not match external media codec",
        );
      }
      return;
    }

    // Drop payloads until the Discord transcoder is attached. Early UDP often
    // arrives before external media is fully set up (stale port reuse) and would
    // otherwise buffer into ffmpeg as a burst of garbage/tone when playback starts.
    if (!this.payloadStreamEnabled) {
      this.droppedBeforeEnable++;
      if (this.droppedBeforeEnable === 1) {
        this.log.debug(
          {
            payloadType,
            from: rinfo ? `${rinfo.address}:${rinfo.port}` : undefined,
          },
          "Dropping RTP payload until Discord pipeline enables the stream",
        );
      }
      return;
    }

    const csrcCount = firstByte & 0x0f;
    const hasExtension = (firstByte & 0x10) !== 0;

    let headerLength = RTP_HEADER_MIN_BYTES + csrcCount * 4;
    if (packet.length < headerLength) {
      return;
    }

    if (hasExtension) {
      if (packet.length < headerLength + 4) {
        return;
      }
      // Extension: 2 bytes "defined by profile", 2 bytes length (in 32-bit words).
      const extWords = packet.readUInt16BE(headerLength + 2);
      headerLength += 4 + extWords * 4;
      if (packet.length < headerLength) {
        return;
      }
    }

    const payload = packet.subarray(headerLength);
    if (payload.length === 0) {
      return;
    }

    this.packetsReceived++;
    if (this.packetsReceived === 1) {
      this.clearReceiveWatchdog();
      this.log.info(
        {
          payloadBytes: payload.length,
          from: rinfo ? `${rinfo.address}:${rinfo.port}` : undefined,
        },
        "First RTP packet received from Asterisk",
      );
    } else if (this.packetsReceived % 500 === 0) {
      this.log.debug(
        { packetsReceived: this.packetsReceived },
        "RTP packets received",
      );
    }

    // Backpressure: if push returns false the consumer is slow; we drop nothing
    // here because RTP is realtime, but we log occasionally at debug level.
    const ok = this.push(payload);
    if (!ok) {
      this.log.debug("External media consumer backpressured");
    }
  }

  override _read(): void {
    // Data is pushed as UDP packets arrive; nothing to pull on demand.
  }

  /**
   * Logs a warning if no RTP arrives within a few seconds of Asterisk being
   * told where to send. Almost always means advertisedHost/firewall/NAT.
   */
  startReceiveWatchdog(
    advertisedHost: string,
    boundPort: number,
    timeoutMs = 5_000,
  ): void {
    this.clearReceiveWatchdog();
    this.receiveWatchdog = setTimeout(() => {
      if (this.packetsReceived === 0) {
        this.log.warn(
          {
            advertisedHost,
            boundPort,
            bindHost: this.options.bindHost,
          },
          "No RTP received from Asterisk — verify advertisedHost is this host's LAN IP, UDP ports are open inbound, and Asterisk can route to that address (try: asterisk -rx \"rtp set debug on\")",
        );
      }
    }, timeoutMs);
  }

  private clearReceiveWatchdog(): void {
    if (this.receiveWatchdog) {
      clearTimeout(this.receiveWatchdog);
      this.receiveWatchdog = null;
    }
  }

  get port(): number | null {
    return this.boundPort;
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    this.close();
    callback(error);
  }

  /** Closes the UDP socket and ends the stream. Safe to call repeatedly. */
  close(): void {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    this.clearReceiveWatchdog();
    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {
        // already closed
      }
      this.udpSocket = null;
    }
    this.push(null);
    this.log.info("External media source closed");
  }
}
