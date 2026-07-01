import os from "node:os";
import type { Logger } from "../logging/logger.js";

/** Returns non-internal IPv4 addresses assigned to this host. */
export function localIpv4Addresses(): string[] {
  const addrs: string[] = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    if (!ifaces) {
      continue;
    }
    for (const iface of ifaces) {
      if (iface.family === "IPv4" && !iface.internal) {
        addrs.push(iface.address);
      }
    }
  }
  return addrs;
}

/**
 * Logs local IPv4 addresses and warns when advertisedHost does not match any of
 * them (a common reason Asterisk RTP never reaches the bridge).
 */
export function logExternalMediaNetworkHints(
  advertisedHost: string,
  portStart: number,
  portEnd: number,
  logger: Logger,
): void {
  const localIpv4 = localIpv4Addresses();
  logger.info(
    { advertisedHost, portStart, portEnd, localIpv4 },
    "External media RTP target (Asterisk must send UDP here)",
  );

  if (
    advertisedHost !== "127.0.0.1" &&
    advertisedHost !== "localhost" &&
    !localIpv4.includes(advertisedHost)
  ) {
    logger.warn(
      { advertisedHost, localIpv4 },
      "advertisedHost is not a local IPv4 on this machine — RTP will not arrive unless this host routes that IP to this box",
    );
  }
}
