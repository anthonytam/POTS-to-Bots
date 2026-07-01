# POTS to Bots: Cursor Build Instructions

## Project Summary

Build the first draft of **POTS to Bots**, a cursed-but-real bridge between FreePBX/Asterisk and Discord voice.

The goal of the first version is **one-way audio from a phone call into a Discord voice channel**.

A caller should be able to dial a FreePBX extension, interact with a simple IVR, select a Discord voice channel, and then have their phone audio streamed into that Discord voice channel through a Discord bot.

Do **not** attempt full two-way Discord-to-phone audio in the first draft. Structure the app so that Discord receive/audio return can be added later, but do not implement it yet.

Primary number/theme: **486-BOOT**  
Project name: **POTS to Bots**

---

## First Draft Goal

Create a TypeScript/Node.js bridge service that:

1. Connects to Asterisk ARI.
2. Listens for calls entering a Stasis application.
3. Answers the call.
4. Plays a simple IVR prompt.
5. Collects DTMF input.
6. Maps the selected DTMF digit to a configured Discord voice channel.
7. Joins the Discord voice channel using a bot.
8. Starts one-way audio streaming from the phone caller into Discord.
9. Cleans up when the caller hangs up.

---

## Non-Goals for the First Draft

Do **not** implement these yet:

- Discord-to-phone return audio.
- Multi-caller mixing.
- Multi-guild routing beyond basic config support.
- Web UI.
- Database.
- Authentication portal.
- Dynamic Discord channel discovery through IVR.
- Text-to-speech menu generation.
- Production-grade observability.
- Automatic FreePBX GUI configuration.
- PSTN caller ID identity mapping.
- Discord slash commands.

Keep the first version simple and boring inside, even if the idea itself is a rotary-phone-shaped chaos artifact.

---

## Preferred Stack

Use:

- **TypeScript**
- **Node.js**
- **discord.js**
- **@discordjs/voice**
- **ari-client** or another maintained ARI client
- **dotenv**
- **yaml** or **zod + yaml** for config parsing/validation
- **ffmpeg** and/or **prism-media** for audio transcoding
- Native Node UDP sockets where needed for RTP
- `pino` or similar structured logging

Target runtime:

- Node.js 22 LTS or newer
- Linux host, likely same network as FreePBX/Asterisk
- Docker support should be included, but local non-Docker dev should also work

---

## High-Level Architecture

```text
Phone / SIP Client
        ↓
FreePBX / Asterisk
        ↓
Stasis App: pots-to-bots
        ↓
TypeScript Bridge Service
        ↓
Discord Bot Voice Connection
        ↓
Discord Voice Channel
```

The TypeScript bridge service owns:

- ARI connection
- Call session lifecycle
- IVR logic
- DTMF handling
- Discord bot connection
- Discord voice channel join/leave
- External media setup
- Audio pipeline from Asterisk to Discord

---

## Asterisk Integration Approach

Prefer **Asterisk ARI + External Media**.

The app should be designed around a Stasis application named:

```text
pots-to-bots
```

Asterisk should route the target FreePBX extension/custom destination into:

```asterisk
Stasis(pots-to-bots)
```

The app should use ARI to:

1. Receive `StasisStart`.
2. Answer the channel.
3. Play IVR prompt audio.
4. Collect DTMF.
5. Create an external media channel for the caller audio.
6. Bridge the caller channel and external media channel.
7. Forward received media toward Discord.

Where implementation details are uncertain, leave clear TODO comments and define interfaces cleanly.

---

## Audio Scope for First Draft

The first draft only needs:

```text
Asterisk caller audio → bridge app → Discord voice channel
```

Do not implement:

```text
Discord voice channel → bridge app → Asterisk caller audio
```

The code should, however, be structured so an `AudioReturnPipeline` or similar can be added later.

---

## Expected Audio Path

Asterisk External Media should send audio to the bridge app over RTP or another supported external media transport.

The bridge app should:

1. Receive the caller audio stream.
2. Decode/transcode as needed.
3. Feed audio into a Discord voice connection as an audio resource.

Use a simple, explicit pipeline abstraction.

Example conceptual shape:

```ts
AsteriskExternalMediaSource
  -> AudioTranscoder
  -> DiscordAudioSink
```

Potential implementation pieces:

- UDP RTP listener for Asterisk external media.
- PCM stream conversion.
- Opus encoding for Discord.
- `@discordjs/voice` `createAudioResource`.
- `AudioPlayer` attached to the Discord voice connection.

If a fully working RTP-to-Discord path is too large for the first draft, stub the audio pipeline behind interfaces and include one working test mode that streams a local audio file into Discord after channel selection. Then leave TODOs for the RTP implementation.

---

## Configuration File

Use a YAML config file.

Default path:

```text
config/pots-to-bots.yaml
```

Allow override with:

```text
POTS_TO_BOTS_CONFIG=/path/to/config.yaml
```

Example config:

```yaml
app:
  name: "POTS to Bots"
  stasisApp: "pots-to-bots"
  logLevel: "info"

asterisk:
  ariUrl: "http://freepbx.local:8088"
  username: "pots-to-bots"
  password: "${ASTERISK_ARI_PASSWORD}"
  externalMedia:
    bindHost: "0.0.0.0"
    advertisedHost: "192.168.1.50"
    portStart: 18000
    portEnd: 18100
    format: "slin16"

discord:
  token: "${DISCORD_TOKEN}"
  guildId: "123456789012345678"

ivr:
  greetingSound: "sound:custom/pots-to-bots-main"
  invalidSound: "sound:custom/pots-to-bots-invalid"
  timeoutSound: "sound:custom/pots-to-bots-timeout"
  maxAttempts: 3
  digitTimeoutMs: 8000

channels:
  "1":
    name: "General"
    voiceChannelId: "111111111111111111"
  "2":
    name: "Raid Comms"
    voiceChannelId: "222222222222222222"
  "3":
    name: "The Merge Conflict Panic Program"
    voiceChannelId: "333333333333333333"
```

Support environment variable interpolation for secrets.

Validate config at startup. Fail fast with clear errors.

---

## Suggested Project Structure

```text
pots-to-bots/
  package.json
  tsconfig.json
  Dockerfile
  docker-compose.example.yml
  README.md
  .env.example
  config/
    pots-to-bots.example.yaml
  src/
    index.ts
    config/
      loadConfig.ts
      schema.ts
    logging/
      logger.ts
    asterisk/
      ariClient.ts
      callSession.ts
      externalMedia.ts
      ivr.ts
      types.ts
    discord/
      discordClient.ts
      voiceConnectionManager.ts
      types.ts
    audio/
      AudioPipeline.ts
      AsteriskExternalMediaSource.ts
      DiscordAudioSink.ts
      FileAudioSource.ts
      transcode.ts
    util/
      env.ts
      errors.ts
```

---

## Core Concepts

### CallSession

Create a `CallSession` class that represents one active phone call.

Responsibilities:

- Track ARI channel ID.
- Answer the call.
- Play IVR prompts.
- Collect DTMF.
- Resolve selected Discord channel from config.
- Join the Discord voice channel.
- Start audio pipeline.
- Cleanup on hangup or error.

Conceptual interface:

```ts
class CallSession {
  start(): Promise<void>;
  cleanup(reason: string): Promise<void>;
}
```

### DiscordVoiceConnectionManager

Responsible for Discord bot voice connections.

Responsibilities:

- Ensure Discord client is logged in.
- Join a configured voice channel.
- Create/attach audio player.
- Leave channel on call end.
- Avoid duplicate unmanaged connections.

For the first draft, assume one active call at a time. Add a guard that rejects or gracefully hangs up if another call is active.

### AudioPipeline

Abstract the audio path.

Suggested interface:

```ts
interface AudioPipeline {
  start(): Promise<void>;
  stop(): Promise<void>;
}
```

Implement at least one of:

1. `FileToDiscordAudioPipeline`, for test mode.
2. `AsteriskRtpToDiscordAudioPipeline`, for the real one-way bridge.

If the real RTP implementation is incomplete, make that explicit in README and TODO comments.

---

## IVR Behavior

Basic IVR behavior:

1. Answer call.
2. Play greeting.
3. Wait for one DTMF digit.
4. If digit maps to a configured channel:
   - Confirm selection if convenient.
   - Join Discord channel.
   - Start audio pipeline.
5. If digit is invalid:
   - Play invalid prompt.
   - Retry up to `maxAttempts`.
6. If timeout:
   - Play timeout prompt.
   - Retry up to `maxAttempts`.
7. After too many failures:
   - Hang up.

Do not build a complex IVR framework.

---

## Discord Behavior

The bot should:

- Log in on app startup.
- Validate the configured guild and voice channels exist when possible.
- Join the selected channel after DTMF selection.
- Stream caller audio into that channel.
- Leave when the call ends.
- Log useful events.

Optional for first draft:

- Send a message to a configured text channel when a caller joins.
- Play a short join sound.
- Use a display name like `486-BOOT Gateway`.

---

## Error Handling

Handle these cases cleanly:

- ARI connection fails.
- Discord login fails.
- Config is invalid.
- Caller hangs up during IVR.
- Caller selects an invalid option.
- Discord voice channel does not exist.
- Bot lacks permission to join/speak.
- Audio pipeline fails.
- External media port unavailable.
- Another call is already active.

Errors should be logged with enough context to debug without dumping secrets.

---

## Logging

Use structured logging.

Include fields such as:

- `callId`
- `channelId`
- `callerId`
- `selectedDigit`
- `discordChannelId`
- `discordChannelName`
- `sessionId`

Avoid logging:

- Discord token
- ARI password
- Full environment
- Any future secrets

---

## Docker Requirements

Include a Dockerfile.

The image should include:

- Node.js runtime
- ffmpeg, if needed for the selected audio pipeline
- app build output

Include a `docker-compose.example.yml` showing:

- app service
- mounted config file
- `.env` file
- network access to FreePBX/Asterisk

Do not include real secrets.

---

## README Requirements

The README should include:

1. What POTS to Bots does.
2. Current status: first draft / one-way audio goal.
3. Architecture diagram.
4. Prerequisites.
5. FreePBX/Asterisk assumptions.
6. ARI setup notes.
7. Example custom dialplan snippet.
8. Discord bot setup notes.
9. Configuration reference.
10. How to run locally.
11. How to run with Docker.
12. Known limitations.
13. Roadmap.

Example Asterisk dialplan snippet:

```asterisk
[from-internal-custom]
exten => 486,1,NoOp(POTS to Bots bridge)
 same => n,Answer()
 same => n,Stasis(pots-to-bots)
 same => n,Hangup()
```

Note: This may need to be adapted for FreePBX custom destinations/custom extensions.

---

## Development Milestones

### Milestone 1: Skeleton

- TypeScript project boots.
- Config loads and validates.
- Logger works.
- Discord bot logs in.
- ARI client connects.

### Milestone 2: Call Handling

- ARI receives StasisStart.
- App creates CallSession.
- App answers call.
- App detects hangup and cleans up.

### Milestone 3: IVR

- App plays greeting prompt.
- App collects DTMF.
- App maps digit to configured Discord channel.
- Invalid/timeout behavior works.

### Milestone 4: Discord Join

- Bot joins selected voice channel.
- Bot leaves on call hangup.
- Single-call guard works.

### Milestone 5: Audio Test Mode

- After channel selection, app streams a local test audio file into Discord.
- This proves Discord audio output.

### Milestone 6: One-Way Phone Audio

- Asterisk External Media sends caller audio to bridge app.
- Bridge app forwards caller audio into Discord.
- Caller hangup stops media and disconnects bot.

---

## Guardrails

- Keep the first draft small.
- Prefer clear interfaces over clever abstractions.
- Make TODOs explicit.
- Do not silently swallow errors.
- Do not hardcode secrets.
- Do not build two-way audio yet.
- Do not add a database.
- Do not add a web dashboard.
- Do not require Kubernetes.
- Do not assume this is exposed to the public internet.
- Make local development easy.

---

## Personality / UX Notes

The project can have a little cursed personality in logs and README headers, but keep runtime behavior professional enough to debug.

Acceptable:

```text
POTS to Bots is online. Dial responsibly.
```

Avoid making logs too cute when errors occur. Error logs should be boring and useful.

---

## Future Roadmap

After the first draft:

1. Discord-to-phone return audio.
2. Mix multiple Discord speakers into one caller stream.
3. Multiple simultaneous phone callers.
4. Per-channel PINs.
5. Caller ID announcements.
6. Text channel notifications.
7. Slash commands for status and disconnect.
8. Dynamic channel menu generation.
9. Web UI for config/testing.
10. Metrics endpoint.
11. Health checks.
12. Better deployment packaging for FreePBX-adjacent hosts.

---

## Final Implementation Bias

When there is a tradeoff, choose:

- Working skeleton over perfect media stack.
- Config-driven behavior over hardcoded routing.
- Explicit session lifecycle over magic global state.
- One active call over premature concurrency.
- Test audio into Discord before real RTP.
- Clear TODOs over pretending incomplete audio code is done.

The first draft is successful when a caller can dial in, press a digit, make the bot join Discord, and either stream test audio or begin the real one-way caller-audio pipeline into that channel.
