import { ConfigError } from "./errors.js";

/**
 * Interpolates `${VAR}` references in a string against process.env.
 *
 * Used so the YAML config can reference secrets like `${DISCORD_TOKEN}`
 * without ever hardcoding them in the file.
 *
 * Only UPPER_SNAKE names are treated as env vars, so template placeholders
 * like `${number}` in outbound.endpointTemplate are left alone.
 */
export function interpolateEnv(raw: string): string {
  return raw.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_match, name: string) => {
    const value = process.env[name];
    if (value === undefined || value === "") {
      throw new ConfigError(
        `Environment variable "${name}" referenced in config is not set`,
      );
    }
    return value;
  });
}

/** Reads a required environment variable or throws. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new ConfigError(`Required environment variable "${name}" is not set`);
  }
  return value;
}
