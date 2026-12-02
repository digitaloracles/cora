import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DesktopCache } from "../src/desktop-cache.js";

test("the desktop removes only old owned cache files, preserves dependencies and skips active Go builds", () => {
  const worker = fileURLToPath(new URL("../src/desktop-cache.py", import.meta.url));
  const script = `
import os, runpy, sys, tempfile, time
from pathlib import Path
clean = runpy.run_path(sys.argv[1])['clean']
with tempfile.TemporaryDirectory() as root:
    home = Path(root)
    bucket = home / '.cache/go-build/ab'
    project = home / 'work/project'
    babel = project / 'node_modules/.cache/babel-loader'
    bucket.mkdir(parents=True)
    babel.mkdir(parents=True)
    (project / 'package.json').touch()
    old = bucket / ('ab'*32 + '-d')
    recent = bucket / ('ab'*32 + '-a')
    built = babel / ('cd'*32 + '.json.gz')
    source = project / 'node_modules/source.js'
    linked = babel / ('ab'*32 + '.json')
    hard = babel / ('ef'*32 + '.json')
    for path in (old, recent, built, source):
        path.write_bytes(b'data')
    stale = time.time() - 9*86400
    for path in (old, built, source):
        os.utime(path, (stale, stale))
    linked.symlink_to(source)
    os.link(source, hard)
    assert clean(root, False, set())['go']['bytes'] == 4 and old.exists()
    run = clean(root, True, {'go'})
    assert run['go']['busy'] and old.exists() and run['babel']['bytes'] == 4 and not built.exists()
    assert clean(root, True, set())['go']['bytes'] == 4 and not old.exists()
    assert recent.exists() and linked.is_symlink() and hard.exists() and source.read_bytes() == b'data'
    assert sum(c['bytes'] for c in clean(root, True, set()).values()) == 0
`;
  const result = spawnSync("python3", ["-I", "-c", script, worker], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("the desktop removes the reinstallable node_modules of work projects untouched for a week and keeps every other one", () => {
  const worker = fileURLToPath(new URL("../src/desktop-cache.py", import.meta.url));
  const script = `
import os, runpy, subprocess, sys, tempfile, time
from pathlib import Path
clean = runpy.run_path(sys.argv[1])['clean']
stale = time.time() - 9*86400
def project(path, lock=True, fresh=False):
    (path / 'node_modules/pkg').mkdir(parents=True)
    (path / 'src').mkdir()
    (path / 'package.json').write_text('{}')
    if lock:
        (path / 'package-lock.json').write_text('{}')
    (path / 'node_modules/pkg/index.js').write_bytes(b'x' * 5000)
    (path / 'src/index.js').write_text('code')
    for dirpath, dirs, files in os.walk(path, topdown=False):
        for name in files + dirs:
            os.utime(os.path.join(dirpath, name), (stale, stale))
    os.utime(path, (stale, stale))
    if fresh:
        (path / 'src/index.js').write_text('edited today')
    return path
with tempfile.TemporaryDirectory() as root:
    home = Path(root)
    old = project(home / 'work/old')
    nested = project(home / 'work/repo/packages/app')
    recent = project(home / 'work/recent', fresh=True)
    unlocked = project(home / 'work/unlocked', lock=False)
    outside = project(home / 'GIT/clone')
    busy = project(home / 'work/busy')
    sleeper = subprocess.Popen(['sleep', '30'], cwd=busy / 'src')
    try:
        preview = clean(root, False, set())['node_modules']
        assert preview['projects'] == 2 and preview['busy'] == 1 and preview['bytes'] == 10000, preview
        assert (old / 'node_modules').exists()
        run = clean(root, True, set())['node_modules']
        assert run['projects'] == 2 and run['files'] == 2, run
        assert (busy / 'node_modules/pkg/index.js').exists()
    finally:
        sleeper.kill()
        sleeper.wait()
    assert not (old / 'node_modules').exists() and not (nested / 'node_modules').exists()
    assert (old / 'src/index.js').read_text() == 'code' and (old / 'package-lock.json').exists()
    leftovers = [p.name for p in old.iterdir() if p.name.startswith('.node_modules')]
    assert not leftovers, leftovers
    for kept in (recent, unlocked, outside):
        assert (kept / 'node_modules/pkg/index.js').exists(), kept
    assert clean(root, True, set())['node_modules']['projects'] == 1 and not (busy / 'node_modules').exists()
    assert clean(root, True, set())['node_modules']['projects'] == 0
`;
  const result = spawnSync("python3", ["-I", "-c", script, worker], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("a supervised desktop worker runs at once when its scope grows and stops when Cora ships new code", () => {
  const worker = fileURLToPath(new URL("../src/desktop-cache.py", import.meta.url));
  const script = `
import json, runpy, shutil, socket, sys, tempfile, threading, time
from pathlib import Path
with tempfile.TemporaryDirectory() as root:
    home = Path(root) / 'home'
    state = home / '.local/state/cora'
    state.mkdir(parents=True)
    copy = Path(root) / 'worker.py'
    shutil.copy(sys.argv[1], copy)
    policy = Path(root) / 'policy'
    policy.write_text('on')
    receipt = state / 'desktop-cache.json'
    receipt.write_text(json.dumps(dict(completed=int(time.time()), categories={})))
    run_daily = runpy.run_path(str(copy))['run_daily']
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(str(Path(root) / 'control'))
    listener.listen(1)
    done = threading.Event()
    thread = threading.Thread(target=lambda: (run_daily(home, listener, policy), done.set()), daemon=True)
    thread.start()
    deadline = time.time() + 10
    while time.time() < deadline and json.loads(receipt.read_text()).get('scope') != 2:
        time.sleep(0.1)
    data = json.loads(receipt.read_text())
    assert data['scope'] == 2 and 'node_modules' in data['categories'], data
    assert (state / 'desktop-cache.version').read_text() != ''
    assert not done.is_set()
    copy.write_text(copy.read_text() + '\\n# new release\\n')
    assert done.wait(12), 'worker kept running old code'
`;
  const result = spawnSync("python3", ["-I", "-c", script, worker], { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
});

test("Cora restarts a supervised desktop worker only while it runs older code", async () => {
  const root = mkdtempSync(join(tmpdir(), "desktop-cache-"));
  const hash = createHash("sha256").update(readFileSync(new URL("../src/desktop-cache.py", import.meta.url))).digest("hex");
  const calls = join(root, "calls");
  const version = join(root, "version");
  const docker = join(root, "docker");
  writeFileSync(docker, `#!/bin/sh
echo "$*" >> "${calls}"
case "$1" in
  ps) echo "cora-box-a|native"; echo "cora-box-b|native" ;;
  inspect) echo "/cora-box-a|2026-11-30T10:00:00Z|true"; echo "/cora-box-b|2026-11-30T10:00:00Z|true" ;;
  exec) case "$*" in *cora-box-a*cat*) cat "${version}"; echo; echo running ;; *cora-box-b*cat*) echo ${hash}; echo running ;; *) cat > /dev/null ;; esac ;;
esac
`);
  chmodSync(docker, 0o755);
  writeFileSync(version, "old");
  const store = { home: root, value: () => ({}), agents: () => [{ id: "a" }, { id: "b" }] };
  const boxes = { name: (id) => "cora-box-" + id, execArgs: (id, argv) => ["exec", "cora-box-" + id, ...argv] };
  const cache = new DesktopCache({ store, boxes, docker, log: () => {} });
  await cache.sync();
  const stops = () => readFileSync(calls, "utf8").split("\n").filter(line => line.endsWith("python3 -I - off"));
  assert.deepEqual(stops(), ["exec cora-box-a python3 -I - off"]);
  assert.ok(existsSync(join(root, "desktop-cache-policy", "worker.py")));
  await cache.sync();
  assert.equal(stops().length, 1);
});

test("a legacy desktop worker from an older scope gives way to the new one", () => {
  const worker = fileURLToPath(new URL("../src/desktop-cache.py", import.meta.url));
  const script = `
import json, os, runpy, socket, sys, tempfile, threading, time
from pathlib import Path
with tempfile.TemporaryDirectory() as root:
    os.environ['HOME'] = root
    state = Path(root) / '.local/state/cora'
    state.mkdir(parents=True)
    (state / 'desktop-cache.json').write_text(json.dumps(dict(completed=int(time.time()), categories={})))
    code = runpy.run_path(sys.argv[1])
    code['CONTROL'] = '\\0cora-desktop-cache-test-' + str(os.getpid())
    for name in ('stop_running', 'configure'):
        code[name].__globals__['CONTROL'] = code['CONTROL']
    old = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old.bind(code['CONTROL'])
    old.listen(1)
    stopped = threading.Event()
    def legacy():
        conn, _ = old.accept()
        if conn.recv(8) == b'stop':
            conn.sendall(b'ok')
            conn.close()
            old.close()
            stopped.set()
    threading.Thread(target=legacy, daemon=True).start()
    pid = os.getpid()
    code['configure']('on')
    if os.getpid() != pid:
        os._exit(0)
    assert stopped.wait(5)
    deadline = time.time() + 10
    while time.time() < deadline and json.loads((state / 'desktop-cache.json').read_text()).get('scope') != 2:
        time.sleep(0.1)
    assert json.loads((state / 'desktop-cache.json').read_text())['scope'] == 2
    code['stop_running']()
`;
  const result = spawnSync("python3", ["-I", "-c", script, worker], { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
});

test("Cora starts a detached worker on a desktop whose supervised worker gave up", async () => {
  const root = mkdtempSync(join(tmpdir(), "desktop-cache-"));
  const calls = join(root, "calls");
  const docker = join(root, "docker");
  writeFileSync(docker, `#!/bin/sh
echo "$*" >> "${calls}"
case "$1" in
  ps) echo "cora-box-c|native" ;;
  inspect) echo "/cora-box-c|2026-11-30T10:00:00Z|true" ;;
  exec) shift 2; case "$1" in sh) HOME="${root}" PATH="${root}/bin:$PATH" "$@" ;; *) cat > /dev/null ;; esac ;;
esac
`);
  chmodSync(docker, 0o755);
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "ps"), "#!/bin/sh\necho supervisord\n");
  chmodSync(join(root, "bin", "ps"), 0o755);
  const store = { home: root, value: () => ({}), agents: () => [{ id: "c" }] };
  const boxes = { name: (id) => "cora-box-" + id, execArgs: (id, argv) => ["exec", "cora-box-" + id, ...argv] };
  await new DesktopCache({ store, boxes, docker, log: () => {} }).sync();
  const runs = readFileSync(calls, "utf8").split("\n").filter(line => line.startsWith("exec cora-box-c python3"));
  assert.deepEqual(runs, ["exec cora-box-c python3 -I - on"]);
});

test("a supervised desktop worker takes the place of a detached one instead of exiting", () => {
  const worker = fileURLToPath(new URL("../src/desktop-cache.py", import.meta.url));
  const script = `
import json, os, runpy, socket, sys, tempfile, threading, time
from pathlib import Path
with tempfile.TemporaryDirectory() as root:
    os.environ['HOME'] = root
    state = Path(root) / '.local/state/cora'
    state.mkdir(parents=True)
    (state / 'desktop-cache.json').write_text(json.dumps(dict(completed=int(time.time()), scope=2, categories={})))
    code = runpy.run_path(sys.argv[1])
    code['CONTROL'] = '\\0cora-desktop-cache-test-' + str(os.getpid())
    for name in ('stop_running', 'configure'):
        code[name].__globals__['CONTROL'] = code['CONTROL']
    old = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old.bind(code['CONTROL'])
    old.listen(1)
    stopped = threading.Event()
    def legacy():
        conn, _ = old.accept()
        if conn.recv(8) == b'stop':
            conn.sendall(b'ok')
            conn.close()
            old.close()
            stopped.set()
    threading.Thread(target=legacy, daemon=True).start()
    supervised = threading.Thread(target=code['configure'], args=('desktop',), daemon=True)
    supervised.start()
    assert stopped.wait(5), 'the detached worker was not asked to stop'
    deadline = time.time() + 10
    while time.time() < deadline and not (state / 'desktop-cache.version').exists():
        time.sleep(0.1)
    assert supervised.is_alive() and (state / 'desktop-cache.version').exists()
    code['stop_running']()
    supervised.join(10)
    assert not supervised.is_alive()
`;
  const result = spawnSync("python3", ["-I", "-c", script, worker], { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
});
