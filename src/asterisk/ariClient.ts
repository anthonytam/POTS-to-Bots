import ari, { type Client } from "ari-client";
import type { Logger } from "../logging/logger.js";
import { AsteriskError } from "../util/errors.js";
import type { AppConfig } from "../config/schema.js";

/**
 * Connects to Asterisk ARI and starts the Stasis application.
 *
 * Returns the connected client. The caller is responsible for registering
 * StasisStart handlers before calling start().
 */
export async function connectAri(
  config: AppConfig["asterisk"],
  stasisApp: string,
  logger: Logger,
): Promise<Client> {
  const log = logger.child({ component: "ari-client" });

  let client: Client;
  try {
    client = await ari.connect(
      config.ariUrl,
      config.username,
      config.password,
    );
  } catch (err) {
    throw new AsteriskError(
      `Failed to connect to Asterisk ARI at ${config.ariUrl}`,
      { cause: err },
    );
  }

  client.on("APILoadError", (err: unknown) => {
    log.error({ err }, "ARI API load error");
  });

  log.info({ ariUrl: config.ariUrl, stasisApp }, "Connected to Asterisk ARI");
  return client;
}
