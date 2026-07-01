import type { Bridge, Channel, Client } from "ari-client";
import type { Logger } from "../logging/logger.js";
import { AsteriskError } from "../util/errors.js";
import type { ExternalMediaConfig } from "../config/schema.js";
import { readUnicastRtpVars } from "./channelVars.js";

export interface ExternalMediaResources {
  bridge: Bridge;
  externalChannel: Channel;
  /** UNICASTRTP_* vars from the external media channel (return-path destination). */
  unicastRtp: Record<string, string | null>;
}

/**
 * Wires up Asterisk External Media for one caller:
 *
 *   1. Create a UnicastRTP external media channel that sends audio to
 *      `advertisedHost:localRtpPort` in the configured format.
 *   2. Bridge the caller channel with the external media channel.
 *
 * The caller stays in Stasis (for hangup/IVR control) while media flows
 * through the bridge. Direct bridging (not snoop) is required for two-way
 * audio: return RTP from the app enters external media and is mixed to the
 * caller.
 *
 * The external media channel enters Stasis; register its id via
 * onInternalChannelId so the app's StasisStart handler ignores it.
 */
export async function setupExternalMedia(params: {
  client: Client;
  stasisApp: string;
  callerChannel: Channel;
  config: ExternalMediaConfig;
  localRtpPort: number;
  logger: Logger;
  onInternalChannelId?: (channelId: string) => void;
}): Promise<ExternalMediaResources> {
  const { client, stasisApp, callerChannel, config, localRtpPort, logger } =
    params;
  const log = logger.child({ component: "external-media" });

  const externalHost = `${config.advertisedHost}:${localRtpPort}`;

  let externalChannel: Channel;
  try {
    externalChannel = await client.channels.externalMedia({
      app: stasisApp,
      external_host: externalHost,
      format: config.format,
      transport: "udp",
      encapsulation: "rtp",
      connection_type: "client",
      direction: "both",
    });
  } catch (err) {
    throw new AsteriskError(
      `Failed to create external media channel to ${externalHost}`,
      { cause: err },
    );
  }

  params.onInternalChannelId?.(externalChannel.id);

  const unicastRtp = await readUnicastRtpVars(client, externalChannel.id);
  log.info(
    {
      externalHost,
      localRtpPort,
      format: config.format,
      externalChannelId: externalChannel.id,
      unicastRtp,
    },
    "Created external media channel",
  );

  let bridge: Bridge;
  try {
    bridge = await client.bridges.create({
      type: "mixing",
      name: `pots-to-bots-${callerChannel.id}`,
    });
  } catch (err) {
    await safeHangup(externalChannel, log);
    throw new AsteriskError("Failed to create mixing bridge", { cause: err });
  }

  try {
    await bridge.addChannel({
      channel: [callerChannel.id, externalChannel.id],
    });
  } catch (err) {
    await safeDestroy(bridge, log);
    await safeHangup(externalChannel, log);
    throw new AsteriskError("Failed to add caller and external media to bridge", {
      cause: err,
    });
  }

  log.info(
    {
      bridgeId: bridge.id,
      callerChannelId: callerChannel.id,
      externalChannelId: externalChannel.id,
    },
    "Bridged caller and external media channels (two-way)",
  );

  return { bridge, externalChannel, unicastRtp };
}

/** Tears down bridge + external media, ignoring already-gone errors. */
export async function teardownExternalMedia(
  resources: ExternalMediaResources | null,
  logger: Logger,
): Promise<void> {
  if (!resources) {
    return;
  }
  await safeDestroy(resources.bridge, logger);
  await safeHangup(resources.externalChannel, logger);
}

async function safeHangup(channel: Channel, log: Logger): Promise<void> {
  try {
    await channel.hangup();
  } catch (err) {
    log.debug({ err, channelId: channel.id }, "Channel already gone");
  }
}

async function safeDestroy(bridge: Bridge, log: Logger): Promise<void> {
  try {
    await bridge.destroy();
  } catch (err) {
    log.debug({ err, bridgeId: bridge.id }, "Bridge already gone");
  }
}
