/**
 * The audio pipeline abstraction.
 *
 * A pipeline is responsible for getting caller audio (from wherever) into a
 * running state that feeds a Discord audio player, and for tearing that down
 * cleanly. Concrete implementations:
 *
 *   - FileToDiscordAudioPipeline: streams a local file into Discord (test mode).
 *   - AsteriskRtpToDiscordAudioPipeline: real one-way caller audio over RTP.
 *
 * FUTURE: An AudioReturnPipeline (Discord -> Asterisk) can be added alongside
 * this without changing the interface. It is intentionally NOT implemented in
 * the first draft.
 */
export interface AudioPipeline {
  /** Begins producing/forwarding audio. Resolves once running. */
  start(): Promise<void>;
  /** Stops audio and releases all resources. Safe to call multiple times. */
  stop(): Promise<void>;
}
