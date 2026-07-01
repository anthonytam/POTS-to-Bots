import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { configSchema, type AppConfig } from "./schema.js";
import { interpolateEnv } from "../util/env.js";
import { ConfigError } from "../util/errors.js";

export const DEFAULT_CONFIG_PATH = "config/pots-to-bots.yaml";

/**
 * Loads and validates the YAML config.
 *
 * Order of operations:
 *   1. Resolve the path (POTS_TO_BOTS_CONFIG env override, else default).
 *   2. Read the raw file.
 *   3. Interpolate `${ENV_VAR}` references (secrets) against process.env.
 *   4. Parse YAML.
 *   5. Validate against the zod schema.
 *
 * Throws ConfigError with a clear message on any failure.
 */
export function loadConfig(explicitPath?: string): AppConfig {
  const configPath = resolve(
    explicitPath ?? process.env.POTS_TO_BOTS_CONFIG ?? DEFAULT_CONFIG_PATH,
  );

  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (err) {
    throw new ConfigError(`Unable to read config file at "${configPath}"`, {
      cause: err,
    });
  }

  const interpolated = interpolateEnv(raw);

  let parsed: unknown;
  try {
    parsed = parseYaml(interpolated);
  } catch (err) {
    throw new ConfigError(`Config file at "${configPath}" is not valid YAML`, {
      cause: err,
    });
  }

  const result = configSchema.safeParse(parsed);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new ConfigError(
      `Config validation failed for "${configPath}":\n${details}`,
    );
  }

  return result.data;
}
