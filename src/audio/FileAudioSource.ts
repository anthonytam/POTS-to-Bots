import { createReadStream, existsSync } from "node:fs";
import { resolve } from "node:path";
import { StreamType } from "@discordjs/voice";
import type { Logger } from "../logging/logger.js";
import { AudioPipelineError } from "../util/errors.js";
import type { AudioPipeline } from "./AudioPipeline.js";
import type { DiscordAudioSink } from "./DiscordAudioSink.js";

/**
 * Test-mode pipeline: streams a local audio file into Discord.
 *
 * Uses StreamType.Arbitrary so discord.js runs it through ffmpeg, which means
 * any common format (wav/mp3/ogg/etc.) works without us transcoding manually.
 * This exists to prove the Discord audio path independently of Asterisk RTP.
 */
export class FileToDiscordAudioPipeline implements AudioPipeline {
  private readonly filePath: string;
  private readonly sink: DiscordAudioSink;
  private readonly log: Logger;
  private stopped = false;

  constructor(filePath: string, sink: DiscordAudioSink, logger: Logger) {
    this.filePath = resolve(filePath);
    this.sink = sink;
    this.log = logger.child({ component: "file-audio-pipeline" });
  }

  async start(): Promise<void> {
    if (!existsSync(this.filePath)) {
      throw new AudioPipelineError(
        `Test audio file not found: "${this.filePath}"`,
      );
    }

    this.log.info({ filePath: this.filePath }, "Starting file audio pipeline");

    const stream = createReadStream(this.filePath);
    stream.on("error", (err) => {
      this.log.error({ err }, "Error reading test audio file");
    });

    this.sink.play(stream, StreamType.Arbitrary);
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.sink.stop();
    this.log.info("Stopped file audio pipeline");
  }
}
