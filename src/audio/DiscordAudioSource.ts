import {
  EndBehaviorType,
  type AudioReceiveStream,
  type VoiceConnection,
} from "@discordjs/voice";
import type { VoiceChannel } from "discord.js";
import prism from "prism-media";
import type { Readable } from "node:stream";
import type { Logger } from "../logging/logger.js";
import { PcmMixer } from "./pcmMixer.js";
import { DISCORD_CHANNELS, DISCORD_SAMPLE_RATE } from "./transcode.js";

export interface DiscordAudioSourceOptions {
  /** Discord user id of this bot — we never subscribe to ourselves. */
  botUserId: string;
  /** Voice channel to pre-subscribe to current members. */
  voiceChannel?: VoiceChannel;
}

/**
 * Subscribes to speaking users in a Discord voice connection, decodes Opus to
 * PCM, and mixes all speakers into one continuous 48 kHz stereo s16le stream.
 */
export class DiscordAudioSource {
  private readonly connection: VoiceConnection;
  private readonly log: Logger;
  private readonly botUserId: string;
  private readonly voiceChannel: VoiceChannel | undefined;
  private readonly mixer: PcmMixer;
  private readonly decoders = new Map<string, prism.opus.Decoder>();
  private readonly opusStreams = new Map<string, AudioReceiveStream>();
  private readonly onSpeakingStart: (userId: string) => void;
  private started = false;

  constructor(
    connection: VoiceConnection,
    options: DiscordAudioSourceOptions,
    logger: Logger,
  ) {
    this.connection = connection;
    this.botUserId = options.botUserId;
    this.voiceChannel = options.voiceChannel;
    this.log = logger.child({ component: "discord-audio-source" });
    this.mixer = new PcmMixer(DISCORD_SAMPLE_RATE, DISCORD_CHANNELS);

    this.onSpeakingStart = (userId: string) => this.subscribeToUser(userId);
  }

  /** Mixed PCM stream suitable for the Discord -> Asterisk transcoder. */
  get stream(): Readable {
    return this.mixer;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;

    const { speaking } = this.connection.receiver;
    speaking.on("start", this.onSpeakingStart);
    this.mixer.start();

    if (this.voiceChannel) {
      for (const member of this.voiceChannel.members.values()) {
        if (member.id === this.botUserId) {
          continue;
        }
        const voice = member.voice;
        if (voice.deaf || voice.selfDeaf) {
          continue;
        }
        this.subscribeToUser(member.id);
      }
    }

    this.log.info(
      {
        channelId: this.voiceChannel?.id,
        memberCount: this.voiceChannel?.members.size,
        subscriptions: this.opusStreams.size,
      },
      "Listening for Discord voice users",
    );
  }

  stop(): void {
    if (!this.started) {
      return;
    }
    this.started = false;

    const { speaking } = this.connection.receiver;
    speaking.off("start", this.onSpeakingStart);

    for (const userId of [...this.opusStreams.keys()]) {
      this.destroySubscription(userId);
    }

    for (const decoder of this.decoders.values()) {
      try {
        decoder.destroy();
      } catch {
        // already destroyed
      }
    }
    this.decoders.clear();
    this.mixer.stop();

    this.log.info("Stopped Discord audio source");
  }

  private subscribeToUser(userId: string): void {
    if (!this.started || userId === this.botUserId) {
      return;
    }

    if (this.opusStreams.has(userId)) {
      return;
    }

    this.log.info({ userId }, "Subscribing to Discord user audio");

    const opusStream = this.connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.Manual },
    });

    const decoder = new prism.opus.Decoder({
      rate: DISCORD_SAMPLE_RATE,
      channels: DISCORD_CHANNELS,
      frameSize: 960,
    });

    this.mixer.addUser(userId);
    this.decoders.set(userId, decoder);
    this.opusStreams.set(userId, opusStream);

    opusStream.pipe(decoder);
    let firstPcm = false;
    decoder.on("data", (chunk: Buffer) => {
      if (!firstPcm) {
        firstPcm = true;
        this.log.info({ userId, bytes: chunk.length }, "First Discord PCM from user");
      }
      this.mixer.pushFromUser(userId, chunk);
    });

    opusStream.on("close", () => this.teardownUser(userId));
    decoder.on("error", (err) => {
      this.log.warn({ err, userId }, "Opus decoder error");
    });
    opusStream.on("error", (err) => {
      this.log.warn({ err, userId }, "Discord receive stream error");
    });
  }

  private teardownUser(userId: string): void {
    this.mixer.removeUser(userId);
    this.opusStreams.delete(userId);
    const decoder = this.decoders.get(userId);
    if (decoder) {
      try {
        decoder.destroy();
      } catch {
        // already destroyed
      }
      this.decoders.delete(userId);
    }
    this.log.debug({ userId }, "Discord user audio subscription ended");
  }

  private destroySubscription(userId: string): void {
    const subscription = this.opusStreams.get(userId);
    if (subscription) {
      try {
        subscription.destroy();
      } catch {
        // already destroyed
      }
    }
    this.teardownUser(userId);
  }
}
