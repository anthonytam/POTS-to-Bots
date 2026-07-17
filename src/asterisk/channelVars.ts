import type { Channel, Client } from "ari-client";

/** ari-client's published types omit some channel endpoints we use. */
type AriChannels = Client["channels"] & {
  getChannelVar(opts: {
    channelId: string;
    variable: string;
  }): Promise<{ value: string }>;
  setChannelVar(opts: {
    channelId: string;
    variable: string;
    value: string;
  }): Promise<void>;
  snoopChannel(opts: {
    channelId: string;
    app: string;
    spy?: string;
    whisper?: string;
  }): Promise<Channel>;
};

export function channels(client: Client): AriChannels {
  return client.channels as AriChannels;
}

/** Reads a single Asterisk channel variable via ARI. */
export async function getChannelVar(
  client: Client,
  channelId: string,
  variable: string,
): Promise<string | null> {
  try {
    const result = await channels(client).getChannelVar({ channelId, variable });
    return result.value ?? null;
  } catch {
    return null;
  }
}

/** Sets a single Asterisk channel variable via ARI. */
export async function setChannelVar(
  client: Client,
  channelId: string,
  variable: string,
  value: string,
): Promise<void> {
  await channels(client).setChannelVar({ channelId, variable, value });
}

/** Fetches UNICASTRTP_* vars set on an external media channel. */
export async function readUnicastRtpVars(
  client: Client,
  channelId: string,
): Promise<Record<string, string | null>> {
  const names = [
    "UNICASTRTP_LOCAL_ADDRESS",
    "UNICASTRTP_LOCAL_PORT",
    "UNICASTRTP_REMOTE_ADDRESS",
    "UNICASTRTP_REMOTE_PORT",
  ] as const;

  const out: Record<string, string | null> = {};
  await Promise.all(
    names.map(async (name) => {
      out[name] = await getChannelVar(client, channelId, name);
    }),
  );
  return out;
}
