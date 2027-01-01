import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  BOX_CAMERA_MODES,
  Boxes,
  DEFAULT_BOX_CAMERA_MODE,
  normalizeBoxCameraMode,
  normalizeBoxVideoDevices,
  parseBoxCameraMode,
  parseBoxVideoDevices,
  resolveHostVideoDevices,
} from "../src/box.js";
import { startCora } from "../src/main.js";
import { fakeOllama, tempHome, waitFor } from "./helpers.js";

const GIB = 1024 * 1024 * 1024;

function cameraDocker({ initialCamera = "auto:" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cora-cam-docker-"));
  const log = join(dir, "calls.log");
  const cameraFile = join(dir, "camera");
  const existsFile = join(dir, "exists");
  if (initialCamera !== null) writeFileSync(cameraFile, initialCamera);
  writeFileSync(existsFile, "1");
  const path = join(dir, "docker");
  writeFileSync(path, `#!/bin/sh
echo "$@" >> "${log}"
case "$1" in
  image) echo sha256:test; exit 0 ;;
  network)
    if [ "$2" = "inspect" ]; then
      case "$*" in *enable_icc*) echo false; exit 0 ;; *) echo cora-desktops; exit 0 ;; esac
    fi
    echo ok; exit 0 ;;
  inspect)
    case "$2" in cora-net-*) printf '{"Running":true}\\t{"6080/tcp":[{"HostIp":"127.0.0.1","HostPort":"6081"}],"22/tcp":[{"HostIp":"127.0.0.1","HostPort":"2201"}]}\\tguard-id\\tsealed-v2\\n'; exit 0 ;; esac
    if [ ! -f "${existsFile}" ]; then exit 1; fi
    CAM=""
    [ -f "${cameraFile}" ] && CAM="$(cat "${cameraFile}")"
    printf '{"Running":true,"Status":"running"}\\t{"6080/tcp":[{"HostIp":"127.0.0.1","HostPort":"6081"}],"22/tcp":[{"HostIp":"127.0.0.1","HostPort":"2201"}]}\\tsha256:test\\t/home/agent,/var/lib/cora,\\tcora-desktops\\t${2 * GIB}\\t${1 * GIB}\\t%s\\n' "$CAM"
    exit 0 ;;
  rm) rm -f "${existsFile}"; echo ok; exit 0 ;;
  run)
    case "$*" in
      *"--name cora-net-"*) echo ok; exit 0 ;;
    esac
    touch "${existsFile}"
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--label" ]; then
        case "$arg" in
          cora.camera=*) printf '%s' "\${arg#cora.camera=}" > "${cameraFile}" ;;
        esac
      fi
      prev="$arg"
    done
    echo ok; exit 0 ;;
  *) echo ok; exit 0 ;;
esac
`);
  chmodSync(path, 0o755);
  return {
    path,
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
    setMissing: () => rmSync(existsFile, { force: true }),
    setCameraLabel: (value) => {
      if (value === null) rmSync(cameraFile, { force: true });
      else writeFileSync(cameraFile, value);
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("camera mode and host video device parsing reject invalid entries and sort numerically", () => {
  assert.deepEqual(BOX_CAMERA_MODES, ["auto", "virtual", "passthrough", "off"]);
  assert.equal(parseBoxCameraMode(undefined), DEFAULT_BOX_CAMERA_MODE);
  assert.equal(parseBoxCameraMode(null), DEFAULT_BOX_CAMERA_MODE);
  assert.equal(parseBoxCameraMode(""), DEFAULT_BOX_CAMERA_MODE);
  assert.equal(parseBoxCameraMode(" AUTO "), "auto");
  assert.equal(parseBoxCameraMode("Virtual"), "virtual");
  assert.equal(parseBoxCameraMode("passthrough"), "passthrough");
  assert.equal(parseBoxCameraMode("OFF"), "off");
  for (const bad of ["fake", "always", true, false, 1, {}]) {
    assert.equal(parseBoxCameraMode(bad), null, `expected invalid mode: ${JSON.stringify(bad)}`);
    assert.equal(normalizeBoxCameraMode(bad), DEFAULT_BOX_CAMERA_MODE);
  }

  assert.deepEqual(parseBoxVideoDevices(undefined), { auto: false, paths: [] });
  assert.deepEqual(parseBoxVideoDevices(""), { auto: false, paths: [] });
  assert.deepEqual(parseBoxVideoDevices("  auto  "), { auto: true, paths: [] });
  assert.deepEqual(parseBoxVideoDevices("AUTO"), { auto: true, paths: [] });
  assert.deepEqual(parseBoxVideoDevices("/dev/video10, /dev/video2 /dev/video0,/dev/video2"), {
    auto: false,
    paths: ["/dev/video0", "/dev/video2", "/dev/video10"],
  });
  assert.deepEqual(parseBoxVideoDevices(["/dev/video3", "/dev/video1"]), {
    auto: false,
    paths: ["/dev/video1", "/dev/video3"],
  });

  for (const bad of ["/dev/sda", "/dev/video0:rwm", "/dev/video-1", "../video0", "/dev/video0a", "video0", ["/dev/video0", "/dev/null"], 42, {}]) {
    assert.equal(parseBoxVideoDevices(bad), null, `expected invalid devices: ${JSON.stringify(bad)}`);
    assert.deepEqual(normalizeBoxVideoDevices(bad), { auto: false, paths: [] });
  }
});

test("resolveHostVideoDevices filters to existing character devices, skips regular files, and captures non-root gids", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cora-dev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync("/dev/null", join(dir, "video0"));
  writeFileSync(join(dir, "video1"), "not a char device");
  symlinkSync("/dev/null", join(dir, "video2"));
  symlinkSync("/dev/null", join(dir, "video0extra"));

  const realFound = resolveHostVideoDevices("auto", { devDir: dir });
  assert.deepEqual(realFound.map((d) => d.path), ["/dev/video0", "/dev/video2"]);

  const fakeStat = (target) => {
    if (target.endsWith("/video0")) return { isCharacterDevice: () => true, gid: 986 };
    if (target.endsWith("/video2")) return { isCharacterDevice: () => true, gid: 44 };
    if (target.endsWith("/video3")) return { isCharacterDevice: () => true, gid: 0 };
    if (target.endsWith("/video4")) return { isCharacterDevice: () => false, gid: 44 };
    throw new Error("ENOENT");
  };
  const fakeReaddir = () => ["video10", "video3", "video2", "video0", "video4", "video_bad", "sda"];

  assert.deepEqual(resolveHostVideoDevices("auto", { devDir: "/dev", readdir: fakeReaddir, stat: fakeStat }), [
    { path: "/dev/video0", gid: 986 },
    { path: "/dev/video2", gid: 44 },
    { path: "/dev/video3", gid: null },
  ]);
  assert.deepEqual(resolveHostVideoDevices("/dev/video2,/dev/video9,/dev/video0", { devDir: "/dev", stat: fakeStat }), [
    { path: "/dev/video0", gid: 986 },
    { path: "/dev/video2", gid: 44 },
  ]);
});

test("Boxes applies virtual/passthrough camera flags, isolates sealed and meet containers, and recreates on drift", async (t) => {
  const dock = cameraDocker({ initialCamera: "auto:" });
  t.after(dock.cleanup);
  const sealed = new Set(["ag_sealed"]);
  const hostStat = (target) => {
    if (target === "/dev/video0") return { isCharacterDevice: () => true, gid: 986 };
    if (target === "/dev/video2") return { isCharacterDevice: () => true, gid: 44 };
    throw new Error("ENOENT");
  };
  const hostReaddir = () => ["video2", "video0"];

  // Default auto with no host video devices
  const defaultBoxes = new Boxes({ docker: dock.path, image: "cora-box:test", timezone: "UTC", access: () => ({ sshPort: 2201, keys: [] }) });
  dock.setMissing();
  await defaultBoxes.create({ id: "ag_neo", name: "Neo" });
  const defaultRun = dock.calls().filter((line) => line.startsWith("run ")).at(-1);
  assert.match(defaultRun, /-e CORA_BOX_CAMERA=auto\b/);
  assert.match(defaultRun, /--label cora\.camera=auto:\s/);
  assert.doesNotMatch(defaultRun, /--device|--group-add|--privileged/);
  const defaultState = await defaultBoxes.inspect("ag_neo");
  assert.equal(defaultState.cameraOutdated, false);
  assert.equal(defaultState.outdated, false);
  assert.deepEqual(defaultState.camera, { mode: "auto", devices: [] });

  // Opt-in host /dev/video* passthrough with deduplicated non-root GIDs
  const passthroughBoxes = new Boxes({
    docker: dock.path,
    image: "cora-box:test",
    timezone: "UTC",
    access: () => ({ sshPort: 2201, keys: [] }),
    sealed: (id) => sealed.has(id),
    cameraMode: "auto",
    videoDevices: "/dev/video2,/dev/video0",
    videoStat: hostStat,
    videoReaddir: hostReaddir,
  });
  const drifted = await passthroughBoxes.inspect("ag_neo");
  assert.equal(drifted.cameraOutdated, true);
  assert.equal(drifted.outdated, true);
  assert.deepEqual(drifted.camera, { mode: "auto", devices: ["/dev/video0", "/dev/video2"] });

  const upgraded = await passthroughBoxes.ensure({ id: "ag_neo", name: "Neo" });
  assert.equal(upgraded.cameraOutdated, false);
  assert.equal(upgraded.outdated, false);
  const passRun = dock.calls().filter((line) => line.startsWith("run ") && line.includes("cora-box-ag_neo")).at(-1);
  assert.match(passRun, /-e CORA_BOX_CAMERA=auto\b/);
  assert.match(passRun, /--device \/dev\/video0:\/dev\/video0:rw\b/);
  assert.match(passRun, /--device \/dev\/video2:\/dev\/video2:rw\b/);
  assert.match(passRun, /--group-add 44 --group-add 986\b/);
  assert.match(passRun, /--label cora\.camera=auto:\/dev\/video0,\/dev\/video2\b/);

  // Sealed agents NEVER receive host video devices or host --group-add
  await passthroughBoxes.create({ id: "ag_sealed", name: "Cliente" });
  const sealedRun = dock.calls().filter((line) => line.startsWith("run ") && line.includes("cora-box-ag_sealed")).at(-1);
  assert.match(sealedRun, /-e CORA_BOX_CAMERA=auto\b/);
  assert.match(sealedRun, /--label cora\.camera=auto:\s/);
  assert.doesNotMatch(sealedRun, /--device|--group-add/);

  // Meet seats NEVER receive host video devices and keep CORA_BOX_CAMERA=off
  await passthroughBoxes.create({ id: "meet_ag_neo", name: "Meet" });
  const meetRun = dock.calls().filter((line) => line.startsWith("run ") && line.includes("cora-box-meet_ag_neo")).at(-1);
  assert.match(meetRun, /-e CORA_BOX_CAMERA=off\b/);
  assert.match(meetRun, /--label cora\.camera=off:\s/);
  assert.doesNotMatch(meetRun, /--device|--group-add/);

  // Virtual mode ignores configured host devices
  const virtualBoxes = new Boxes({
    docker: dock.path,
    image: "cora-box:test",
    timezone: "UTC",
    access: () => ({ sshPort: 2201, keys: [] }),
    cameraMode: "virtual",
    videoDevices: "auto",
    videoStat: hostStat,
    videoReaddir: hostReaddir,
  });
  await virtualBoxes.create({ id: "ag_virtual", name: "Virtual" });
  const virtualRun = dock.calls().filter((line) => line.startsWith("run ") && line.includes("cora-box-ag_virtual")).at(-1);
  assert.match(virtualRun, /-e CORA_BOX_CAMERA=virtual\b/);
  assert.match(virtualRun, /--label cora\.camera=virtual:\s/);
  assert.doesNotMatch(virtualRun, /--device|--group-add/);

  // Legacy container without cora.camera label: compatible on default auto:, outdated when host devices are opted in
  dock.setCameraLabel(null);
  assert.equal((await defaultBoxes.inspect("ag_neo")).cameraOutdated, false);
  assert.equal((await passthroughBoxes.inspect("ag_neo")).cameraOutdated, true);
});

test("box/chromium-camera sets Chromium flags cleanly across all modes and respects readable /dev/video* devices", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cora-chromium-cam-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const emptyDev = join(dir, "dev-empty");
  const realDev = join(dir, "dev-real");
  const fileDev = join(dir, "dev-file");
  const modeFile = join(dir, "cora-camera-mode");
  for (const d of [emptyDev, realDev, fileDev]) {
    spawnSync("mkdir", ["-p", d], { stdio: "ignore" });
  }
  symlinkSync("/dev/null", join(realDev, "video0"));
  writeFileSync(join(fileDev, "video0"), "plain file");
  symlinkSync("/dev/null", join(fileDev, "video0extra"));

  const scriptPath = join(process.cwd(), "box", "chromium-camera");
  const evalCamera = ({ env = {}, initialFlags = "--test-type", sourceTwice = false } = {}) => {
    const snippet = sourceTwice
      ? `. "${scriptPath}"; . "${scriptPath}"; printf '%s\\n' "$CHROMIUM_FLAGS"; set | grep '^_cora_camera_' || true`
      : `. "${scriptPath}"; printf '%s\\n' "$CHROMIUM_FLAGS"; set | grep '^_cora_camera_' || true`;
    const run = spawnSync("/bin/sh", ["-c", snippet], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, CHROMIUM_FLAGS: initialFlags, ...env },
    });
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stdout.trimEnd().split("\n");
    return { flags: lines[0] || "", leaked: lines.slice(1).filter(Boolean) };
  };

  // auto + no /dev/video* -> adds virtual camera flag (never fake UI), leaves no leaked vars
  const autoEmpty = evalCamera({ env: { CORA_BOX_CAMERA: "auto", CORA_BOX_CAMERA_DEV_DIR: emptyDev, CORA_BOX_CAMERA_MODE_FILE: modeFile } });
  assert.match(autoEmpty.flags, /--use-fake-device-for-media-stream\b/);
  assert.doesNotMatch(autoEmpty.flags, /--use-fake-ui-for-media-stream/);
  assert.deepEqual(autoEmpty.leaked, []);

  // auto + readable char device /dev/video0 -> skips virtual flag so real V4L2 device is used
  const autoReal = evalCamera({ env: { CORA_BOX_CAMERA: "auto", CORA_BOX_CAMERA_DEV_DIR: realDev, CORA_BOX_CAMERA_MODE_FILE: modeFile } });
  assert.equal(autoReal.flags, "--test-type");
  assert.deepEqual(autoReal.leaked, []);

  // auto + plain file or invalid video0extra -> still falls back to virtual camera
  const autoFile = evalCamera({ env: { CORA_BOX_CAMERA: "auto", CORA_BOX_CAMERA_DEV_DIR: fileDev, CORA_BOX_CAMERA_MODE_FILE: modeFile } });
  assert.match(autoFile.flags, /--use-fake-device-for-media-stream\b/);

  // virtual forces fake camera even when a readable /dev/video0 exists
  const virtualReal = evalCamera({ env: { CORA_BOX_CAMERA: "virtual", CORA_BOX_CAMERA_DEV_DIR: realDev, CORA_BOX_CAMERA_MODE_FILE: modeFile } });
  assert.match(virtualReal.flags, /--use-fake-device-for-media-stream\b/);

  // passthrough and off never add fake camera even when no /dev/video* exists
  for (const mode of ["passthrough", "off", "0", "false", "none"]) {
    const out = evalCamera({ env: { CORA_BOX_CAMERA: mode, CORA_BOX_CAMERA_DEV_DIR: emptyDev, CORA_BOX_CAMERA_MODE_FILE: modeFile } });
    assert.equal(out.flags, "--test-type", `expected no fake camera for mode=${mode}`);
  }

  // Mode file fallback when env is unset (e.g. sshd session), and env override precedence
  writeFileSync(modeFile, "off\n");
  const fromFileOff = evalCamera({ env: { CORA_BOX_CAMERA_DEV_DIR: emptyDev, CORA_BOX_CAMERA_MODE_FILE: modeFile } });
  assert.equal(fromFileOff.flags, "--test-type");
  const envOverridesFile = evalCamera({ env: { CORA_BOX_CAMERA: "virtual", CORA_BOX_CAMERA_DEV_DIR: emptyDev, CORA_BOX_CAMERA_MODE_FILE: modeFile } });
  assert.match(envOverridesFile.flags, /--use-fake-device-for-media-stream\b/);

  // Sourcing twice is idempotent
  const twice = evalCamera({ env: { CORA_BOX_CAMERA: "virtual", CORA_BOX_CAMERA_DEV_DIR: emptyDev, CORA_BOX_CAMERA_MODE_FILE: modeFile }, sourceTwice: true });
  assert.equal(twice.flags.match(/--use-fake-device-for-media-stream/g)?.length, 1);
});

test("box/Dockerfile and box/start.sh install camera policy cleanly and keep box/ flat for boxHash()", () => {
  const boxDir = join(process.cwd(), "box");
  for (const entry of readdirSync(boxDir)) {
    assert.ok(statSync(join(boxDir, entry)).isFile(), `box/${entry} must stay a regular file for server-update-worker boxHash()`);
  }
  const dockerfile = readFileSync(join(boxDir, "Dockerfile"), "utf8");
  assert.match(dockerfile, /usermod -aG video agent/);
  assert.match(dockerfile, /COPY chromium-camera \/etc\/chromium\.d\/cora-camera/);
  assert.doesNotMatch(dockerfile, /--use-fake-ui-for-media-stream/);

  const startScript = readFileSync(join(boxDir, "start.sh"), "utf8");
  assert.match(startScript, /\/run\/cora-camera-mode/);
  assert.match(startScript, /groupadd -g "\$dev_gid"/);
  assert.match(startScript, /usermod -aG "\$grp_name" agent/);
});

test("startCora forwards boxCamera and boxVideoDevices configuration to Boxes", async (t) => {
  const dock = cameraDocker({ initialCamera: null });
  const ollama = await fakeOllama();
  const home = tempHome();
  dock.setMissing();
  const app = startCora({
    home,
    port: 0,
    host: "127.0.0.1",
    docker: dock.path,
    boxImage: "cora-box:test",
    boxCamera: "virtual",
    boxVideoDevices: "",
    ollamaUrl: ollama.url,
    ollamaKey: "test",
    sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  t.after(async () => {
    await app.stop();
    await ollama.close();
    dock.cleanup();
    rmSync(home, { recursive: true, force: true });
  });

  assert.equal(app.boxes.cameraMode, "virtual");
  assert.deepEqual(app.boxes.videoDevicesSpec, { auto: false, paths: [] });
  const agent = app.store.createAgent({ name: "Neo", tools: true, enabled: true });
  await app.boxes.ensure(agent);
  await waitFor(() => dock.calls().some((line) => line.startsWith("run ") && line.includes(`cora-box-${agent.id}`)), { what: "agent desktop created" });
  const runLine = dock.calls().filter((line) => line.startsWith("run ") && line.includes(`cora-box-${agent.id}`)).at(-1);
  assert.match(runLine, /-e CORA_BOX_CAMERA=virtual\b/);
  assert.match(runLine, /--label cora\.camera=virtual:\s/);
});
