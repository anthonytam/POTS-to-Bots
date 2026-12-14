import { z } from "zod";

/**
 * Zod schema for the POTS to Bots YAML config.
 *
 * Everything is validated at startup so we fail fast with a clear error
 * instead of blowing up halfway through a phone call.
 */

const appSchema = z.object({
  name: z.string().min(1).default("POTS to Bots"),
  stasisApp: z.string().min(1).default("pots-to-bots"),
  logLevel: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
});

const externalMediaSchema = z.object({
  /** Local interface the RTP listener binds to. */
  bindHost: z.string().min(1).default("0.0.0.0"),
  /**
   * Host/IP that Asterisk should send external media to. This must be an
   * address Asterisk can actually reach (i.e. not 0.0.0.0).
   */
  advertisedHost: z.string().min(1),
  portStart: z.number().int().min(1).max(65535).default(18000),
  portEnd: z.number().int().min(1).max(65535).default(18100),
  /**
   * External media audio format. Use ulaw or alaw for two-way RTP.
   * slin/slin16 work inbound only — Asterisk drops return RTP for dynamic
   * payload types (no SDP on external media channels).
   */
  format: z.enum(["ulaw", "alaw", "slin", "slin16"]).default("ulaw"),
});

const asteriskSchema = z.object({
  ariUrl: z.string().url(),
  username: z.string().min(1),
  password: z.string().min(1),
  externalMedia: externalMediaSchema,
});

const discordSchema = z.object({
  token: z.string().min(1),
  /** Optional friendly nickname the bot uses in the guild. */
  botNickname: z.string().optional(),
});

const ivrSchema = z.object({
  greetingSound: z.string().min(1),
  invalidSound: z.string().min(1),
  timeoutSound: z.string().min(1),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  digitTimeoutMs: z.number().int().min(1000).max(60000).default(8000),
});

const channelSchema = z.object({
  name: z.string().min(1),
  guildId: z.string().min(1),
  voiceChannelId: z.string().min(1),
});

/**
 * Optional test-mode config. When enabled, after the caller selects a
 * channel the bridge streams a local audio file into Discord instead of
 * wiring up the real RTP pipeline. Useful for proving the Discord side works.
 */
const audioSchema = z
  .object({
    /** "rtp" = real one-way caller audio, "file" = stream a test file. */
    mode: z.enum(["rtp", "file"]).default("rtp"),
    /** Path to a local audio file used when mode === "file". */
    testFilePath: z.string().optional(),
  })
  .default({ mode: "rtp" });

/**
 * Discord-initiated outbound dialing (`/call-in`).
 * Uses FreePBX-style Local channels by default so outbound routes apply.
 */
const outboundSchema = z.object({
  /**
   * ARI endpoint template. `${number}` is replaced with the sanitized dial
   * string (digits / * / # only).
   */
  endpointTemplate: z
    .string()
    .min(1)
    .refine((s) => s.includes("${number}"), {
      message: 'endpointTemplate must include "${number}"',
    }),
  /** Caller ID presented to the far end, e.g. `"POTS to Bots" <486>`. */
  callerId: z.string().optional(),
  /** Seconds to wait for answer before giving up. */
  dialTimeoutSec: z.number().int().min(5).max(300).default(60),
  /** Max length of the sanitized number. */
  maxNumberLength: z.number().int().min(1).max(32).default(16),
});

export const configSchema = z
  .object({
    app: appSchema.prefault({}),
    asterisk: asteriskSchema,
    discord: discordSchema,
    ivr: ivrSchema,
    channels: z.record(z.string(), channelSchema),
    audio: audioSchema,
    outbound: outboundSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.asterisk.externalMedia.portEnd < cfg.asterisk.externalMedia.portStart) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["asterisk", "externalMedia", "portEnd"],
        message: "portEnd must be >= portStart",
      });
    }

    if (Object.keys(cfg.channels).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["channels"],
        message: "at least one channel mapping is required",
      });
    }

    if (cfg.audio.mode === "file" && !cfg.audio.testFilePath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["audio", "testFilePath"],
        message: 'audio.testFilePath is required when audio.mode is "file"',
      });
    }

    if (
      cfg.audio.mode === "rtp" &&
      (cfg.asterisk.externalMedia.format === "slin" ||
        cfg.asterisk.externalMedia.format === "slin16")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["asterisk", "externalMedia", "format"],
        message:
          'format must be "ulaw" or "alaw" for two-way RTP; slin/slin16 only work inbound (Asterisk drops return RTP for dynamic payload types)',
      });
    }
  });

export type AppConfig = z.infer<typeof configSchema>;
export type ChannelConfig = z.infer<typeof channelSchema>;
export type ExternalMediaConfig = z.infer<typeof externalMediaSchema>;
export type OutboundConfig = z.infer<typeof outboundSchema>;
