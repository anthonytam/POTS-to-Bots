import type { Channel } from "ari-client";

/** Context describing a single inbound call, used for structured logging. */
export interface CallContext {
  /** Our internal session id (uuid-ish). */
  sessionId: string;
  /** ARI channel id of the caller. */
  channelId: string;
  /** Caller ID number, if provided by Asterisk. */
  callerId?: string;
}

export function describeCaller(channel: Channel): CallContext {
  return {
    sessionId: cryptoRandomId(),
    channelId: channel.id,
    callerId: channel.caller?.number,
  };
}

/** Small dependency-free random id for session correlation in logs. */
export function cryptoRandomId(): string {
  return (
    Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10)
  );
}
