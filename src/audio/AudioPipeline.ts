/**
 * The audio pipeline abstraction.
 *
 * A pipeline is responsible for moving audio in one direction and tearing it
 * down cleanly. Concrete implementations:
 *
 *   - FileToDiscordAudioPipeline: streams a local file into Discord (test mode).
 *   - AsteriskRtpToDiscordAudioPipeline: caller audio over RTP into Discord.
 *   - DiscordToAsteriskAudioPipeline: mixed Discord voice back to the caller.
 */
export interface AudioPipeline {
  /** Begins producing/forwarding audio. Resolves once running. */
  start(): Promise<void>;
  /** Stops audio and releases all resources. Safe to call multiple times. */
  stop(): Promise<void>;
}
