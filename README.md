# POTS to Bots

> A cursed-but-real bridge between FreePBX/Asterisk and Discord voice.
> Dial a phone, press a digit, and your call lands in a Discord voice channel.

## What it does

POTS to Bots lets a caller dial a FreePBX/Asterisk extension, hear a short IVR
menu, press a digit to pick a Discord voice channel, and have their phone audio
streamed one-way into that Discord voice channel through a bot.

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



## Current status: first draft (one-way audio)

This is the **first draft**. The goal is **one-way audio**: phone caller →
Discord. There is intentionally **no** Discord → phone return path yet.

Implemented:

- Config load + validation (YAML + env interpolation).
- Structured logging (pino) with secret redaction.
- Discord bot login + guild/channel validation.
- ARI connection + Stasis app.
- Call lifecycle: answer → IVR → DTMF → Discord join → audio → cleanup.
- Single active call guard.
- Two audio pipelines:
  - **File test mode** (`audio.mode: file`) — streams a local file into Discord
  to prove the Discord audio path.
  - **RTP mode** (`audio.mode: rtp`) — Asterisk External Media (RTP) → ffmpeg
  transcode → Discord.

Known rough edges are called out in [Known limitations](#known-limitations).

## Architecture

The bridge service owns:

- ARI connection and Stasis app (`src/asterisk/`).
- Call session lifecycle + IVR + DTMF (`src/asterisk/callSession.ts`, `ivr.ts`).
- External media / RTP setup (`src/asterisk/externalMedia.ts`, `src/audio/AsteriskExternalMediaSource.ts`).
- Discord client + voice connection management (`src/discord/`).
- The audio pipeline abstraction (`src/audio/`).

Audio path (RTP mode):

```text
AsteriskExternalMediaSource (UDP RTP, slin16 PCM)
  -> ffmpeg transcode (16kHz mono -> 48kHz stereo s16le)
  -> DiscordAudioSink (AudioPlayer / createAudioResource)
```



## Prerequisites

- Node.js 22 LTS or newer (developed against Node 24).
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
3. Invite the bot to your guild with the **Connect** and **Speak** voice
  permissions (and **View Channel** for the target channels).
4. Put your guild id in the config as `discord.guildId` and the voice channel
  ids under `channels`.

No privileged gateway intents are required for the first draft (only `Guilds`
and `GuildVoiceStates`).

`@discordjs/voice` **0.19+** is required — Discord voice channels now use the
DAVE end-to-end encryption protocol (`@snazzah/davey`). Older `@discordjs/voice`
versions time out with `Voice connection failed to become ready`.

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
| `asterisk.externalMedia.format`                       | External media format (`slin16`).              |
| `discord.token`                                       | Bot token (`${DISCORD_TOKEN}`).                |
| `discord.guildId`                                     | Target guild id.                               |
| `discord.botNickname`                                 | Optional bot nickname.                         |
| `ivr.greetingSound` / `invalidSound` / `timeoutSound` | Asterisk media refs.                           |
| `ivr.maxAttempts`                                     | Max IVR retries before hangup.                 |
| `ivr.digitTimeoutMs`                                  | How long to wait for a DTMF digit.             |
| `channels."<digit>"`                                  | Maps a DTMF digit to a Discord voice channel.  |
| `audio.mode`                                          | `rtp` (real caller audio) or `file` (test).    |
| `audio.testFilePath`                                  | Local file path, required when `mode: file`.   |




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

- **One-way only.** No Discord → phone return audio (by design for the draft).
- **One call at a time.** A second concurrent caller is politely hung up.
- **RTP must reach the bridge host.** `asterisk.externalMedia.advertisedHost` must be
  an IPv4 address assigned to the machine running this service (see startup log
  `localIpv4`). Asterisk sends UDP to `advertisedHost:port`; inbound UDP on
  `portStart`–`portEnd` must be allowed. On FreePBX, `rtp set debug on` in the
  Asterisk CLI shows whether packets are sent.
- **slin16 endianness is unverified.** RTP L16 is big-endian, but Asterisk
slin payloads are commonly host-endian. If RTP audio is static/noise, flip
the sample format (`s16le` ↔ `s16be`) in `src/audio/AsteriskRtpToDiscordAudioPipeline.ts`.
See the TODOs there and in `AsteriskExternalMediaSource.ts`.
- **No jitter buffer / packet reordering.** RTP payloads are forwarded as they
arrive; out-of-order or lost packets are not corrected.
- No web UI, no database, no auth, no metrics endpoint.



## Roadmap

1. Discord → phone return audio (`AudioReturnPipeline`).
2. Mix multiple Discord speakers into one caller stream.
3. Multiple simultaneous callers.
4. Per-channel PINs.
5. Caller ID announcements.
6. Text channel notifications on join.
7. Slash commands for status/disconnect.
8. Dynamic channel menu generation.
9. Web UI for config/testing.
10. Metrics + health checks.
11. Better FreePBX-adjacent deployment packaging.

---

*POTS to Bots is online. Dial responsibly.*