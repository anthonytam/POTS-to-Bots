import { pino, type Logger, type LoggerOptions } from "pino";

/**
 * Structured logging via pino.
 *
 * Secrets are redacted defensively so a stray `logger.info(config)` can't
 * leak the Discord token or ARI password.
 */

export type { Logger };

const REDACT_PATHS = [
  "discord.token",
  "asterisk.password",
  "token",
  "password",
  "*.token",
  "*.password",
  "req.headers.authorization",
];

let rootLogger: Logger | undefined;

export interface CreateLoggerOptions {
  level?: LoggerOptions["level"];
  /** Pretty-print for local dev. Defaults to true when not in production. */
  pretty?: boolean;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const pretty =
    options.pretty ?? process.env.NODE_ENV !== "production";

  const pinoOptions: LoggerOptions = {
    level: options.level ?? "info",
    redact: {
      paths: REDACT_PATHS,
      censor: "[redacted]",
    },
    base: { app: "pots-to-bots" },
  };

  if (pretty) {
    pinoOptions.transport = {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "SYS:HH:MM:ss.l",
        ignore: "pid,hostname,app",
      },
    };
  }

  rootLogger = pino(pinoOptions);
  return rootLogger;
}

/** Returns the root logger, creating a default one if needed. */
export function getLogger(): Logger {
  if (!rootLogger) {
    rootLogger = createLogger();
  }
  return rootLogger;
}
