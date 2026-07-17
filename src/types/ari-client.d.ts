/**
 * Minimal ambient type declarations for the `ari-client` package.
 *
 * The published package does not ship complete TypeScript types, so we declare
 * only the surface POTS to Bots actually uses. Extend as needed.
 *
 * Reference: https://github.com/asterisk/node-ari-client
 */
declare module "ari-client" {
  export interface Channel {
    id: string;
    name?: string;
    state?: string;
    caller?: { number?: string; name?: string };

    answer(): Promise<void>;
    hangup(): Promise<void>;
    play(options: { media: string }, playback?: Playback): Promise<Playback>;
    /** Dial a previously created channel (Asterisk 14+ create+dial). */
    dial(options?: { caller?: string; timeout?: number }): Promise<void>;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    removeAllListeners(event?: string): this;
  }

  export interface Playback {
    id: string;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    stop(): Promise<void>;
  }

  export interface Bridge {
    id: string;
    addChannel(options: { channel: string | string[] }): Promise<void>;
    removeChannel(options: { channel: string | string[] }): Promise<void>;
    destroy(): Promise<void>;
  }

  export interface ExternalMediaOptions {
    app: string;
    external_host: string;
    format: string;
    encapsulation?: string;
    transport?: string;
    connection_type?: string;
    direction?: string;
  }

  export interface ChannelCreateOptions {
    endpoint: string;
    app: string;
    appArgs?: string;
    channelId?: string;
    otherChannelId?: string;
    originator?: string;
    formats?: string;
    variables?: Record<string, string>;
  }

  export interface Channels {
    externalMedia(options: ExternalMediaOptions): Promise<Channel>;
    /** Create a channel in Stasis without dialing (pair with channel.dial). */
    create(options: ChannelCreateOptions): Promise<Channel>;
    originate(options: ChannelCreateOptions & {
      callerId?: string;
      timeout?: number;
      earlyMedia?: boolean;
    }): Promise<Channel>;
  }

  export interface Bridges {
    create(options: { type: string; name?: string }): Promise<Bridge>;
  }

  export interface StasisStartEvent {
    args?: string[];
    channel?: { id?: string };
  }

  export interface ChannelStateChangeEvent {
    channel?: { id?: string; state?: string };
  }

  export interface ChannelDestroyedEvent {
    channel?: { id?: string };
  }

  export interface DialEvent {
    dialstatus?: string;
    peer?: { id?: string };
    caller?: { id?: string };
  }

  export interface Client {
    channels: Channels;
    bridges: Bridges;

    /** Factory for a Playback resource with a client-generated id. */
    Playback(): Playback;

    start(appName: string | string[]): void;
    stop(): void;

    on(event: "StasisStart", listener: (event: StasisStartEvent, channel: Channel) => void): this;
    on(event: "StasisEnd", listener: (event: any, channel: Channel) => void): this;
    on(event: "ChannelStateChange", listener: (event: ChannelStateChangeEvent, channel: Channel) => void): this;
    on(event: "ChannelDestroyed", listener: (event: ChannelDestroyedEvent, channel?: Channel) => void): this;
    on(event: "Dial", listener: (event: DialEvent, caller?: Channel, peer?: Channel) => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    removeAllListeners(event?: string): this;
  }

  export function connect(
    baseUrl: string,
    username: string,
    password: string,
  ): Promise<Client>;

  const _default: { connect: typeof connect };
  export default _default;
}
