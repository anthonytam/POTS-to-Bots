import type { Bridge, Channel, Client } from "ari-client";
import type { Logger } from "../logging/logger.js";
import { AsteriskError } from "../util/errors.js";
import type { ExternalMediaConfig } from "../config/schema.js";
import { readUnicastRtpVars, channels as ariChannels } from "./channelVars.js";

export interface ExternalMediaResources {
  bridge: Bridge;
  externalChannel: Channel;
  /** Taps caller audio without putting the caller channel in the bridge. */
  snoopChannel: Channel;
}

/**
 * Wires up Asterisk External Media for one caller:
 *
 *   1. Create a UnicastRTP external media channel that sends audio to
 *      `advertisedHost:localRtpPort` in the configured format.
 *   2. Create a snoop channel on the caller (`spy=in`) to copy their voice.
 *   3. Bridge the snoop + external media channels.
 *
 * The caller stays on Stasis (for hangup/IVR) but is not in the media bridge.
 * Snooping is more reliable than bridging the caller directly, especially once
 * playback or other channel operations are involved.
 *
 * Both the external media and snoop channels enter Stasis; register their ids
 * via onInternalChannelId so the app's StasisStart handler ignores them.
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

  let snoopChannel: Channel;
  try {
    snoopChannel = await ariChannels(client).snoopChannel({
      channelId: callerChannel.id,
      app: stasisApp,
      spy: "in",
      whisper: "none",
    });
  } catch (err) {
    await safeHangup(externalChannel, log);
    throw new AsteriskError("Failed to create snoop channel on caller", {
      cause: err,
    });
  }

  params.onInternalChannelId?.(snoopChannel.id);
  log.info(
    { snoopChannelId: snoopChannel.id, callerChannelId: callerChannel.id },
    "Created snoop channel on caller (spy=in)",
  );

  let bridge: Bridge;
  try {
    bridge = await client.bridges.create({
      type: "mixing",
      name: `pots-to-bots-${callerChannel.id}`,
    });
  } catch (err) {
    await safeHangup(snoopChannel, log);
    await safeHangup(externalChannel, log);
    throw new AsteriskError("Failed to create mixing bridge", { cause: err });
  }

  try {
    await bridge.addChannel({
      channel: [snoopChannel.id, externalChannel.id],
    });
  } catch (err) {
    await safeDestroy(bridge, log);
    await safeHangup(snoopChannel, log);
    await safeHangup(externalChannel, log);
    throw new AsteriskError("Failed to add channels to bridge", { cause: err });
  }

  log.info(
    {
      bridgeId: bridge.id,
      snoopChannelId: snoopChannel.id,
      externalChannelId: externalChannel.id,
    },
    "Bridged snoop and external media channels",
  );

  return { bridge, externalChannel, snoopChannel };
}

/** Tears down bridge + snoop + external media, ignoring already-gone errors. */
export async function teardownExternalMedia(
  resources: ExternalMediaResources | null,
  logger: Logger,
): Promise<void> {
  if (!resources) {
    return;
  }
  await safeDestroy(resources.bridge, logger);
  await safeHangup(resources.snoopChannel, logger);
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
