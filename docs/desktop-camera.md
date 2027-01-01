# Desktop camera (`cora-box`)

Every agent desktop container (`cora-box`) ships with a camera policy for Chromium so web apps calling `navigator.mediaDevices.enumerateDevices()` and `navigator.mediaDevices.getUserMedia({ video: true })` receive a working video device instead of failing with `NotFoundError`.

## Modes (`CORA_BOX_CAMERA`)

Configured on Cora Server with `CORA_BOX_CAMERA` (default: `auto`):

- **`auto` (default):** Uses real mounted `/dev/video*` devices when passed through and readable by the `agent` user; otherwise automatically enables Chromium's built-in virtual camera (`--use-fake-device-for-media-stream`).
- **`virtual`:** Always exposes Chromium's built-in virtual camera and never attaches host `/dev/video*` devices.
- **`passthrough`:** Attaches configured host `/dev/video*` devices without enabling Chromium's virtual camera fallback.
- **`off`:** Neither attaches host `/dev/video*` devices nor adds Chromium's virtual camera flag.

Normal browser permission prompts remain intact (`--use-fake-ui-for-media-stream` is never added).

## Host `/dev/video*` passthrough (`CORA_BOX_VIDEO_DEVICES`)

Host camera passthrough is opt-in so physical host webcams are never exposed to agent containers unless explicitly enabled on the host:

- Empty (default): no host devices are attached.
- Comma-separated paths (e.g. `CORA_BOX_VIDEO_DEVICES=/dev/video0,/dev/video2`): strictly validated against `^/dev/video\d+$` and attached as `--device /dev/videoN:/dev/videoN:rw` when present as character devices on the host.
- `CORA_BOX_VIDEO_DEVICES=auto`: discovers existing host `/dev/video[0-9]+` character devices in numeric order.

### Device permissions across Linux distributions

Linux hosts vary in the numeric GID owning `/dev/video*` (for example `44` on Debian/Ubuntu, `986` on Arch-based hosts). Cora handles this in two layers:

1. `src/box.js` inspects each attached host character device and passes deduplicated non-root `--group-add <gid>` flags to `docker run`.
2. `box/start.sh` writes `/run/cora-camera-mode` (so Chromium honors the mode even across `sshd` or `docker exec` sessions) and ensures user `agent` belongs to the matching non-root group inside the container before starting `supervisord`.

## Isolation and Google Meet

- **Sealed agents** never receive host `/dev/video*` devices or host `--group-add` entries, regardless of `CORA_BOX_VIDEO_DEVICES`. Under `auto`, they still receive the isolated in-container virtual camera.
- **Google Meet seats (`meet_*`)** never receive host `/dev/video*` devices and always run with `CORA_BOX_CAMERA=off` so `src/desktop-meet.mjs` retains full control of its software canvas camera.

## Container lifecycle

Each desktop container is stamped with `cora.camera=<mode>:<devices>`. Changing `CORA_BOX_CAMERA` or `CORA_BOX_VIDEO_DEVICES` (or connecting/disconnecting configured host devices) marks affected containers as outdated in `Boxes.inspect()` so `Boxes.ensure()` recreates them cleanly while preserving home and system volumes.
