# POTS to Bots

> You are about to witness a crime against both telephony and computer science.

This is a **fully cursed, completely ridiculous** bridge between a 1876 invention and a 2015 chat app — and somehow it **actually works**. Two-way audio. IVR. Outbound dialing from Discord. RTP. ffmpeg. The whole sad stack.

There is **not a single human-written line of code** in this repository. **100% vibe coded.** Every file was conjured by an LLM with vibes, prayers, and zero peer review. It has features. It has bugs. It has *ulaw*. You have been warned.

> Dial a phone, press a digit, and your call lands in a Discord voice channel.

## What it does

POTS to Bots bridges FreePBX/Asterisk and Discord voice both ways:

- **Inbound:** dial a FreePBX extension, hear a short IVR, press a digit, and
  land in a configured Discord voice channel.
- **Outbound:** from Discord, run `/call-in <number>` while in a voice channel.
  The bot joins, dials the number through FreePBX outbound routes, plays
  ringback into the channel, then bridges two-way audio when answered.

```text
Phone / SIP Client
        ↓
FreePBX / Asterisk
        ↓
Stasis App: pots-to-bots
        ↓
TypeScript Bridge Service   ← this repo
        ↓
Discord Bot Voice Connection
        ↓
Discord Voice Channel
```



## Current status: two-way audio

The bridge supports **two-way audio**: phone caller ↔ Discord voice channel.

Implemented:

- Config load + validation (YAML + env interpolation).
- Structured logging (pino) with secret redaction.
- Discord bot login + guild/channel validation.
- ARI connection + Stasis app.
- Call lifecycle: answer → IVR → DTMF → Discord join → audio → cleanup.
- Outbound `/call-in`: join invoker's VC → dial via ARI create+dial → ringback → bridge.
- Single active call guard (inbound and outbound share one slot).
- Audio pipelines:
  - **Inbound (caller → Discord):** Asterisk External Media (RTP) → ffmpeg → Discord.
  - **Return (Discord → caller):** receive + mix channel users → ffmpeg → RTP → Asterisk snoop → caller.
  - **File test mode** (`audio.mode: file`) — streams a local file into Discord only (no return path).

Known rough edges are called out in [Known limitations](#known-limitations).

## Architecture

The bridge service owns:

- ARI connection and Stasis app (`src/asterisk/`).
- Call session lifecycle + IVR + DTMF (`src/asterisk/callSession.ts`, `ivr.ts`).
- External media / RTP setup (`src/asterisk/externalMedia.ts`, `src/audio/AsteriskExternalMediaSource.ts`).
- Discord client + voice connection management (`src/discord/`).
- The audio pipeline abstraction (`src/audio/`).

Audio paths (RTP mode):

```text
Inbound (caller -> Discord):
  AsteriskExternalMediaSource (UDP RTP, ulaw/alaw)
    -> ffmpeg transcode (8kHz -> 48kHz stereo s16le)
    -> DiscordAudioSink (AudioPlayer)

Return (Discord -> caller):
  DiscordAudioSource (Opus decode per user + PcmMixer)
    -> ffmpeg transcode (48kHz stereo -> 8kHz ulaw/alaw)
    -> AsteriskRtpSink (static RTP PT 0 or 8)
    -> Asterisk external media + mixing bridge -> caller
```



## Prerequisites

- Node.js 22.12.0 or newer (developed against Node 24).
- `ffmpeg` available on the host (or in the Docker image, which includes it).
- A FreePBX/Asterisk system with ARI enabled and reachable on the network.
- A Discord bot token and a guild the bot has been invited to.



## FreePBX / Asterisk assumptions

- Asterisk 16+ with ARI and the External Media feature available.
- The bridge host is on the same network as Asterisk (RTP is sent directly to
the bridge's advertised host/port).
- IVR prompt sounds exist on the Asterisk box (e.g. under
`/var/lib/asterisk/sounds/custom/`) matching the `ivr.*Sound` config values.



## ARI setup notes

Enable ARI and create a user for this app. In `/etc/asterisk/ari.conf`:

```ini
[general]
enabled = yes

[pots-to-bots]
type = user
password = your-ari-password        ; provide via ASTERISK_ARI_PASSWORD
```

And ensure HTTP is enabled in `/etc/asterisk/http.conf`:

```ini
[general]
enabled = yes
bindaddr = 0.0.0.0
bindport = 8088
```

Reload: `asterisk -rx "core reload"`.

## Example dialplan snippet

Route a FreePBX custom extension/destination into the Stasis app. In
`/etc/asterisk/extensions_custom.conf`:

```asterisk
[from-internal-custom]
exten => 486,1,NoOp(POTS to Bots bridge)
 same => n,Answer()
 same => n,Stasis(pots-to-bots)
 same => n,Hangup()
```

> This may need adapting to a FreePBX **Custom Destination** / **Custom
> Extension** depending on your dialplan. The key requirement is that the call
> ends up in `Stasis(pots-to-bots)`.



## Discord bot setup notes

1. Create an application + bot at the Discord Developer Portal.
2. Copy the bot token into `.env` as `DISCORD_TOKEN`.
3. Invite the bot to each target guild with the **Connect** and **Speak** voice
  permissions (and **View Channel** for the target channels).
4. Put guild and voice channel ids under each `channels."<digit>"` entry (each
  option can point at a different guild).

No privileged gateway intents are required for the first draft (only `Guilds`
and `GuildVoiceStates`). Invite the bot with the **applications.commands**
scope so `/call-in` can register.

`@discordjs/voice` **0.19+** is required — Discord voice channels now use the
DAVE end-to-end encryption protocol (`@snazzah/davey`). Older `@discordjs/voice`
versions time out with `Voice connection failed to become ready`.

### Outbound `/call-in`

1. Join a Discord voice channel the bot can Connect/Speak in.
2. Run `/call-in number:5551234` (formatting like spaces/dashes is stripped).
3. The bot joins, dials `outbound.endpointTemplate` (default
   `Local/${number}@from-internal` so FreePBX outbound routes apply), plays
   US-cadence ringback into the channel, then bridges two-way audio on answer.

Omit the `outbound` section in config to disable the command.

## Configuration reference

Config is YAML. Default path is `config/pots-to-bots.yaml`; override with the
`POTS_TO_BOTS_CONFIG` env var. Secrets are referenced with `${VAR}` and read
from the environment (see `.env.example`). See
`[config/pots-to-bots.example.yaml](config/pots-to-bots.example.yaml)` for a
full, commented example.


| Key                                                   | Meaning                                        |
| ----------------------------------------------------- | ---------------------------------------------- |
| `app.name`                                            | Display name used in logs.                     |
| `app.stasisApp`                                       | Stasis application name (must match dialplan). |
| `app.logLevel`                                        | pino log level (`info`, `debug`, ...).         |
| `asterisk.ariUrl`                                     | ARI HTTP base URL.                             |
| `asterisk.username` / `password`                      | ARI credentials (`${ASTERISK_ARI_PASSWORD}`).  |
| `asterisk.externalMedia.bindHost`                     | Local interface for the RTP listener.          |
| `asterisk.externalMedia.advertisedHost`               | Address Asterisk sends RTP to (bridge LAN IP). |
| `asterisk.externalMedia.portStart/portEnd`            | UDP port range for RTP.                        |
| `asterisk.externalMedia.format`                       | `ulaw` or `alaw` for two-way RTP (required).   |
| `discord.token`                                       | Bot token (`${DISCORD_TOKEN}`).                |
| `discord.botNickname`                                 | Optional bot nickname.                         |
| `ivr.greetingSound` / `invalidSound` / `timeoutSound` | Asterisk media refs.                           |
| `ivr.maxAttempts`                                     | Max IVR retries before hangup.                 |
| `ivr.digitTimeoutMs`                                  | How long to wait for a DTMF digit.             |
| `channels."<digit>"`                                  | Maps a DTMF digit to a Discord voice channel (`name`, `guildId`, `voiceChannelId`). |
| `audio.mode`                                          | `rtp` (two-way caller audio) or `file` (inbound test only). |
| `audio.testFilePath`                                  | Local file path, required when `mode: file`.   |
| `outbound.endpointTemplate`                           | ARI endpoint for `/call-in` (must include `${number}`). |
| `outbound.callerId`                                   | Optional CID presented on outbound dials.      |
| `outbound.dialTimeoutSec`                             | Seconds to wait for answer (default 60).       |
| `outbound.maxNumberLength`                            | Max sanitized dial string length (default 16). |




## How to run locally

```bash
# Use the project's Node version (nvm users).
nvm use            # reads .nvmrc (v24.18.0)

npm install

cp .env.example .env
# edit .env with DISCORD_TOKEN and ASTERISK_ARI_PASSWORD

cp config/pots-to-bots.example.yaml config/pots-to-bots.yaml
# edit config for your guild, channels, ARI url, advertised host, etc.

# Dev (auto-reload):
npm run dev

# Or build + run:
npm run build
npm start
```



### Proving the Discord side without a phone

Set `audio.mode: file` and `audio.testFilePath` to a local audio file (wav/mp3).
After you select a channel via the IVR, the bot will stream that file into
Discord — a quick way to confirm the Discord path works before wiring RTP.

## Dependency maintenance

Run `npm ci`, `npm run typecheck`, `npm test`, and `npm audit` after changing
versions. The compatibility tests cover configuration defaults and validation,
Opus encoding/decoding, encryption, and ARI HTTP authentication and scoped
WebSocket events against a local mock server. They do not place phone calls.

`ari-client` 2.2.0 still depends on deprecated packages. Scoped npm overrides
replace its `request` dependency with the maintained `@cypress/request` fork,
upgrade UUID to the CommonJS-compatible v11 API, and update its v6 WebSocket
client. The cookie jar used by Swagger is also updated. Keep these overrides
until the upstream client replaces the affected dependencies, and run the ARI
compatibility tests whenever they change.

`opusscript` stays on 0.0.8 because `prism-media` 1.3.5 requires that version
range. Node type definitions follow the Node 24 container runtime. Docker uses
`npm ci` so it installs the reviewed lockfile exactly.

## How to run with Docker

```bash
cp .env.example .env                                   # fill in secrets
cp config/pots-to-bots.example.yaml config/pots-to-bots.yaml   # edit
cp docker-compose.example.yml docker-compose.yml       # adjust ports/network

docker compose up --build
```

The compose file publishes the RTP UDP port range (`18000-18100/udp` by
default) — this **must** match `asterisk.externalMedia.portStart/portEnd`, and
`advertisedHost` must be an address Asterisk can route to. If Asterisk runs on
the same host, `network_mode: host` is often simpler.

## Known limitations

- **One call at a time.** A second concurrent caller is politely hung up.
- **Use ulaw or alaw for two-way RTP.** Asterisk external media over RTP does
  not accept return audio for dynamic payload codecs like `slin16` (PT 118).
  Inbound may work but return RTP is silently dropped. This is an Asterisk
  limitation (no SDP negotiation on external media channels).
- **RTP must reach the bridge host.** `asterisk.externalMedia.advertisedHost` must be
  an IPv4 address assigned to the machine running this service (see startup log
  `localIpv4`). Asterisk sends UDP to `advertisedHost:port`; inbound UDP on
  `portStart`–`portEnd` must be allowed. On FreePBX, `rtp set debug on` in the
  Asterisk CLI shows whether packets are sent.
- **No jitter buffer / packet reordering.** RTP payloads are forwarded as they
arrive; out-of-order or lost packets are not corrected.
- **Echo risk.** If Discord users use speakers, their mics can pick up caller audio
  played in the channel and send it back to the phone.
- No web UI, no database, no auth, no metrics endpoint.



## Roadmap

1. ~~Discord → phone return audio~~ (done).
2. ~~Mix multiple Discord speakers into one caller stream~~ (done).
3. Multiple simultaneous callers.
4. Per-channel PINs.
5. Caller ID announcements.
6. Text channel notifications on join.
7. Slash commands for status/disconnect ( `/call-in` done).
8. Dynamic channel menu generation.
9. Web UI for config/testing.
10. Metrics + health checks.
11. Better FreePBX-adjacent deployment packaging.

---

*POTS to Bots is online. Dial responsibly.*