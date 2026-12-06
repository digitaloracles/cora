# Invite an agent to Google Meet

1. Open **Settings → Google Meet** and connect the shared Google account through OAuth. Choose **Verify Meet browser**. If Google requests sign-in, open the shared browser, sign in with that same account, then verify again. All agents belonging to this owner use this one persistent browser. One call can use its audio output at a time.
2. Open an agent’s **Settings → Google Meet** and enable it. The agent and its desktop must be on for transcript delivery.
3. The agent panel shows its tagged invitation address. Gmail delivers tagged addresses to the shared mailbox. Meet displays the shared account’s Google profile name. The organizer may need to admit that account.
4. Configure optional **Meeting camera**, **Speak live**, and **Mid-call operations (`LAVORO:`)** controls, then paste the meeting link, select the spoken language and choose the transcript folder under `meetings/`. The agent and the person starting the call need write access to that folder. Choose **Join meeting**.
5. Wait for **In the meeting**. Choose **Leave meeting** when finished (or ask the agent aloud to leave when live voice is on). The agent also leaves after the meeting ends or everyone else has left.

## Live voice and mid-call operations

- **Speak live:** when Fish Audio is connected on the space, the agent can speak in Google Meet in real time using its configured voice and speed (Soniox TTS when configured, otherwise Fish Audio TTS), with full memory, thread, plan and company-brain context, barge-in interruption, and live speaker identification from Meet captions. Remote playback (`cora_meet`) and the agent's virtual microphone (`cora_mic_in`) stay isolated in PulseAudio for zero echo.
- **Mid-call operations (`LAVORO:`):** disabled by default and fail-closed because Meet audio and captions are not cryptographically authenticated per participant. **Allowed speakers** is required: when the list is empty, nobody can trigger operations. Even when enabled via saved defaults, the join form, calendar auto-join, an agent tool (`meet_join`/`meet_control`), or Panel MCP, tasks from Meet run at standard `human` authority (no computer access and no delegation to colleagues). Full owner authority (computer tools and delegation) is granted only when the owner turns **Mid-call operations** on live from the browser panel during the active call — and is revoked immediately if turned off, muted, or if the speaker list is changed outside the owner’s live panel session. Tasks run in the agent's private chat or associated thread and announce a brief spoken summary back into the meeting upon completion.
- **Hot controls:** when a meeting is started with live controls enabled, **Speak live**, **Mid-call operations**, **Allowed speakers**, and **Meeting camera** can be changed live without restarting Chromium.

## Customizable camera video

Every agent with Google Meet enabled can choose what appears in its 1280×720 Google Meet camera tile (rendered in software inside Chromium without `/dev/video*`):

- **Off:** joins with camera off.
- **Cora rings:** voice-reactive concentric rings in the agent's accent color, reflecting idle, listening, speaking (driven by live TTS audio level), and working states.
- **Avatar:** displays the agent's avatar with a reactive voice halo.
- **Custom:** plays an uploaded looping video (MP4 or WebM, up to 25 MB) or displays an image (PNG, JPEG, or WebP, up to 5 MB) with **Fill frame** (`cover`) or **Fit whole frame** (`contain`) scaling.

Camera modes and uploaded media can be swapped live during an active call.

## Transcripts

Open the transcript from the agent’s settings or its private chat. The link opens the artifact version. A folder configured for review keeps the transcript pending until a reviewer approves it. When the agent spoke live during the meeting, its spoken replies are merged chronologically into the final transcript and Meet voice thread.

The space’s Soniox connection transcribes the recording and returns speaker turns. The agent uses Meet captions to associate a displayed name with a voice. When Soniox is unavailable, the agent can save the captions that Meet actually displayed. Caption accuracy depends on the spoken language and the meeting audio. If transcription fails, the session retains its recording in the meeting browser’s storage and the panel offers **Retry transcript**.

## Self-hosted desktops

Use the desktop image supplied with this version of Cora. It includes PulseAudio and its recording/playback tools (`parec`, `pacat`, `pactl`). The shared Meet browser uses its own Google profile, isolated PulseAudio server, output sink (`cora_meet`) and remapped virtual microphone (`cora_mic_in`). The agent records remote output only while in the call. Successful artifact delivery removes the session recording.
