# Local zero-cost voice provider (STT + TTS + LLM)

Cora supports a self-hosted HTTP/WebSocket voice gateway so agents can handle async voice messages (Discord, Telegram, Slack) and live voice calls (Discord voice channels and Google Meet) without paid third-party voice APIs.

STT and TTS run locally regardless of which LLM each agent uses. Leave **Call model** on **Automatic** so every agent replies in calls with its own model and account (with direct HTTP fast-path for CLI-wrapped custom endpoints such as `pi/custom/…`), or pick a single global model (plus its account/key when required) in **Settings → Local voice**. Automatic local voice selection keeps agents on native voices for their language when available rather than spilling onto foreign-accent voices.

## Gateway contract

Configure the base URL (for example `https://mac.tailf55be0.ts.net:8890` over Tailnet) and optional Bearer token in **Settings → Local voice** (`#/settings/voce-locale`), or through environment variables:

- `CORA_LOCAL_VOICE_URL`: base HTTP/HTTPS URL of the local voice gateway.
- `LOCAL_VOICE_API_KEY` (or vault secret `CORA_LOCAL_VOICE_API_KEY`): optional Bearer token sent as `Authorization: Bearer <token>`.

### HTTP endpoints

- `GET /health` and `GET /v1/health` — returns `{ ok, status, tts_model, stt_model, tts_kind, sample_rate, voices_count, mlx_active_mb }`.
- `GET /v1/voices` — returns `{ configured: true, provider: "local", languages: [...], voices: [{ id, name, gender, languages, description }] }`.
- `POST /v1/stt/transcribe` — `multipart/form-data` with `file` and optional `language` (`auto` or ISO-639-1 code). Returns `{ text, language }`.
- `POST /v1/tts/synthesize` — JSON `{ text, voice, language, format: "mp3"|"wav"|"pcm", sample_rate: 24000, speed: 1.0 }`. Returns binary audio (`audio/mpeg`, `audio/wav`, or `audio/pcm`).

### WebSocket streaming endpoints

- `WS /v1/stt/stream` — client sends `{ type: "config", audio: { format: "pcm_s16le", sample_rate: 48000, channels: 1 }, language, turn_detection: { eager: true } }`; server replies `{ type: "session_started", request_id }`. Client streams raw binary PCM frames plus control JSON (`agent_speaking`, `finalize`, `audio_done`, `keepalive`). Server emits `speech_start`, `eager_end_of_turn`, `turn_resumed`, `committed`, and `session_done`.
- `WS /v1/tts/stream` — client sends `{ type: "start", voice, language, sample_rate: 24000, speed }`; server replies `{ type: "ready", sample_rate, voice }`. Client sends `{ type: "text", text }`, `{ type: "flush" }`, and `{ type: "end" }`; server streams binary 24 kHz mono s16le PCM chunks and finishes with `{ type: "finish", reason: "stop" }`.

## Fallback policy and call LLM effort

- **Strict zero-cost default (`fallback: false`)**: when Local Voice is active, Cora never falls back to Fish Audio or Soniox if the local gateway is unreachable. Owners who want cloud resilience can opt in via the **Fallback to Soniox/Fish** toggle.
- **Call LLM model & reasoning effort**: space-wide `voiceModel` and `voiceEffort` can be configured in **Settings → Local voice**. For `custom/` LLM endpoints, `voiceEffort` defaults to `none` to avoid multi-second reasoning overhead on local thinking models while preserving fast spoken replies.
