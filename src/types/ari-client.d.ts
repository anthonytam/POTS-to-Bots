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
    caller?: { number?: string; name?: string };

    answer(): Promise<void>;
    hangup(): Promise<void>;
    play(options: { media: string }, playback?: Playback): Promise<Playback>;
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

  export interface Channels {
    externalMedia(options: ExternalMediaOptions): Promise<Channel>;
  }

  export interface Bridges {
    create(options: { type: string; name?: string }): Promise<Bridge>;
  }

  export interface Client {
    channels: Channels;
    bridges: Bridges;

    /** Factory for a Playback resource with a client-generated id. */
    Playback(): Playback;

    start(appName: string | string[]): void;
    stop(): void;

    on(event: "StasisStart", listener: (event: any, channel: Channel) => void): this;
    on(event: "StasisEnd", listener: (event: any, channel: Channel) => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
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
