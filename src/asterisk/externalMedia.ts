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
 * Creates an external media channel and mixing bridge with only the external
 * media leg attached. Callers add the phone channel afterward (used by
 * outbound create+dial so the far end can join before answer).
 */
export async function setupExternalMediaBridge(params: {
  client: Client;
  stasisApp: string;
  config: ExternalMediaConfig;
  localRtpPort: number;
  logger: Logger;
  bridgeName: string;
  onInternalChannelId?: (channelId: string) => void;
  /** Optional phone/caller channel to add immediately. */
  phoneChannel?: Channel;
}): Promise<ExternalMediaResources> {
  const { client, stasisApp, config, localRtpPort, logger, bridgeName } =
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
      name: bridgeName,
    });
  } catch (err) {
    await safeHangup(externalChannel, log);
    throw new AsteriskError("Failed to create mixing bridge", { cause: err });
  }

  const channelsToAdd = params.phoneChannel
    ? [params.phoneChannel.id, externalChannel.id]
    : [externalChannel.id];

  try {
    await bridge.addChannel({ channel: channelsToAdd });
  } catch (err) {
    await safeDestroy(bridge, log);
    await safeHangup(externalChannel, log);
    throw new AsteriskError("Failed to add channels to mixing bridge", {
      cause: err,
    });
  }

  log.info(
    {
      bridgeId: bridge.id,
      phoneChannelId: params.phoneChannel?.id,
      externalChannelId: externalChannel.id,
    },
    params.phoneChannel
      ? "Bridged caller and external media channels (two-way)"
      : "Bridged external media channel (awaiting phone leg)",
  );

  return { bridge, externalChannel, unicastRtp };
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
  return setupExternalMediaBridge({
    client: params.client,
    stasisApp: params.stasisApp,
    config: params.config,
    localRtpPort: params.localRtpPort,
    logger: params.logger,
    bridgeName: `pots-to-bots-${params.callerChannel.id}`,
    onInternalChannelId: params.onInternalChannelId,
    phoneChannel: params.callerChannel,
  });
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
