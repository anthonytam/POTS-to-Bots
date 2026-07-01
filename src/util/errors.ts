/**
 * Typed error classes so callers can distinguish failure categories and we
 * can log boring, useful context without dumping secrets.
 */

export class AppError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = new.target.name;
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

/** Configuration is missing, malformed, or failed validation. */
export class ConfigError extends AppError {}

/** Something went wrong talking to Asterisk / ARI. */
export class AsteriskError extends AppError {}

/** Something went wrong talking to Discord. */
export class DiscordError extends AppError {}

/** The audio pipeline failed to start or run. */
export class AudioPipelineError extends AppError {}

/** A second call arrived while one was already active. */
export class CallBusyError extends AppError {}
