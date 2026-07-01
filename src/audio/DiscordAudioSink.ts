import type { Readable } from "node:stream";
import {
  AudioPlayerStatus,
  StreamType,
  createAudioResource,
  type AudioPlayer,
} from "@discordjs/voice";
import type { Logger } from "../logging/logger.js";

/**
 * The Discord end of the pipeline. Wraps an AudioPlayer and knows how to
 * accept different stream shapes and start playback.
 *
 * This is deliberately dumb: sources decide what byte format they emit and
 * tell the sink which StreamType to use.
 */
export class DiscordAudioSink {
  private readonly player: AudioPlayer;
  private readonly log: Logger;

  constructor(player: AudioPlayer, logger: Logger) {
    this.player = player;
    this.log = logger.child({ component: "discord-audio-sink" });
    player.on(AudioPlayerStatus.Playing, () => {
      this.log.info("Discord audio player started playback");
    });
    player.on(AudioPlayerStatus.Idle, () => {
      this.log.info("Discord audio player idle");
    });
    player.on("error", (err) => {
      this.log.error({ err }, "Discord audio player error");
    });
  }

  /**
   * Plays a stream through the Discord player.
   *
   * @param stream  Readable stream of audio bytes.
   * @param type    StreamType describing the bytes:
   *                - StreamType.Raw expects 48kHz stereo signed 16-bit LE PCM.
   *                - StreamType.Arbitrary lets discord.js transcode via ffmpeg.
   */
  play(stream: Readable, type: StreamType): void {
    const resource = createAudioResource(stream, { inputType: type });
    this.player.play(resource);
    this.log.debug({ type }, "Playing audio resource on Discord player");
  }

  stop(): void {
    this.player.stop(true);
  }
}
