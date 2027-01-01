import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

const STORE_ARTIFACT_SCRIPT = String.raw`import hashlib,json,os,re,stat,sys,tempfile
work=os.path.realpath('/home/agent/work')
root=os.path.realpath(os.path.join(work,sys.argv[1]))
if not (root==work or root.startswith(work+os.sep)): sys.exit(1)
objects='/home/agent/.local/share/cora/artifact-objects'
os.makedirs(objects,mode=0o700,exist_ok=True)
for rel,size,sha in json.load(sys.stdin):
  if not re.fullmatch('[a-f0-9]{64}',sha) or not isinstance(size,int) or size<0 or size>104857600: sys.exit(1)
  if rel.startswith('/') or any(p in ('','.','..') for p in rel.split('/')): sys.exit(1)
  source=os.path.join(root,rel)
  if not os.path.realpath(source).startswith(root+os.sep): sys.exit(1)
  fd=os.open(source,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
  temporary=None
  try:
    st=os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_size!=size: sys.exit(1)
    out,temporary=tempfile.mkstemp(dir=objects)
    h=hashlib.sha256();count=0
    with os.fdopen(fd,'rb') as src,os.fdopen(out,'wb') as dst:
      while True:
        chunk=src.read(1048576)
        if not chunk: break
        count+=len(chunk)
        if count>size: sys.exit(1)
        h.update(chunk);dst.write(chunk)
      dst.flush();os.fsync(dst.fileno())
    if count!=size or h.hexdigest()!=sha: sys.exit(1)
    os.replace(temporary,os.path.join(objects,sha));temporary=None
  finally:
    if temporary is not None: os.unlink(temporary)
`;

const READ_ARTIFACT_SCRIPT = String.raw`import hashlib,os,re,stat,sys
sha=sys.argv[1]
if not re.fullmatch('[a-f0-9]{64}',sha): sys.exit(1)
path='/home/agent/.local/share/cora/artifact-objects/'+sha
fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
with os.fdopen(fd,'rb') as src:
  st=os.fstat(src.fileno())
  if not stat.S_ISREG(st.st_mode) or st.st_size>104857600: sys.exit(1)
  if len(sys.argv)>4 and st.st_size>int(sys.argv[4]): sys.exit(3)
  data=src.read(104857601)
  if len(data)!=st.st_size or hashlib.sha256(data).hexdigest()!=sha: sys.exit(1)
  start=int(sys.argv[2]);end=int(sys.argv[3])
  if start<0 or end<-1: sys.exit(1)
  sys.stdout.buffer.write(data[start:None if end<0 else end+1])
`;

export const SEALED_NETWORK_POLICY = "sealed-v2";
/** The firewall of a sealed network namespace: internet out, nothing private, inbound only on `ports`. */
export const sealedFirewall = (ports = [22, 6080], { announce = false, run = "" } = {}) => `set -eu
iptables-restore <<'RULES'
*filter
:INPUT DROP [0:0]
:FORWARD DROP [0:0]
:OUTPUT DROP [0:0]
-A INPUT -i lo -j ACCEPT
-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-A INPUT -p tcp -m multiport --dports ${ports.map(Number).join(",")} -j ACCEPT
-A OUTPUT -o lo -j ACCEPT
-A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
${["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"].map((net) => `-A OUTPUT -d ${net} -j REJECT`).join("\n")}
-A OUTPUT -j ACCEPT
COMMIT
RULES
ip6tables-restore <<'RULES'
*filter
:INPUT DROP [0:0]
:FORWARD DROP [0:0]
:OUTPUT DROP [0:0]
-A INPUT -i lo -j ACCEPT
-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-A OUTPUT -o lo -j ACCEPT
-A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
COMMIT
RULES
touch /run/cora-network-ready
${run ? `${run}\n` : ""}${announce ? "echo cora-network-ready\n" : ""}exec sleep infinity
`;
export const SEALED_FIREWALL = sealedFirewall();

const OUTPUT_LIMIT = 24000;
const MEET_SCRIPT = readFileSync(new URL("./desktop-meet.mjs", import.meta.url), "utf8");
const MEET_LAUNCH = 'set -eu; umask 077; dir="$HOME/.cora-meet"; mkdir -p "$dir"; file=$(mktemp "$dir/seat.XXXXXX"); trap \'rm -f "$file"\' EXIT; cat > "$file"; mv "$file" "$dir/seat.mjs"; exec node "$dir/seat.mjs" "$@"';
const MAIL_CLIENT_SCRIPT = readFileSync(new URL("./desktop-mail.mjs", import.meta.url), "utf8");
const MAILBOX_SCRIPT = readFileSync(new URL("./desktop-mailbox.mjs", import.meta.url), "utf8");
const GIT_SCRIPT = readFileSync(new URL("./desktop-git.sh", import.meta.url), "utf8");
const SSH_SCRIPT = readFileSync(new URL("./desktop-ssh.mjs", import.meta.url), "utf8");
const GIT_SETUP_SCRIPT = readFileSync(new URL("./desktop-git-setup.mjs", import.meta.url), "utf8");
const GITHUB_SCRIPT = readFileSync(new URL("./desktop-github.mjs", import.meta.url), "utf8");
// gh, GitHub's command line, put on a running desktop when it gets its GitHub App: no image rebuild, no restart.
const GH_INSTALL = `command -v gh >/dev/null 2>&1 && exit 0
set -e
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list
apt-get update -qq
apt-get install -y -qq --no-install-recommends gh
rm -rf /var/lib/apt/lists/*
gh --version >/dev/null`;

/**
 * Lists a file or a folder under /home/agent/work for a push: one JSON line per
 * regular file with its size and sha256, symlinks and special files skipped, the
 * usual clutter ignored, and anything that looks like a secret refused by name.
 */
const MANIFEST_SCRIPT = String.raw`import hashlib,json,os,re,stat,sys
WORK='/home/agent/work'
SKIP={'.git','node_modules','__pycache__','.DS_Store','.cora-artifact.json'}
SECRET_NAME=re.compile(r'^(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd)$',re.I)
SECRET_DIRS={'.ssh','.aws','.gnupg','.docker','.kube'}
LIMIT=int(sys.argv[2])
def out(o): sys.stdout.write(json.dumps(o)+'\n')
if os.path.islink(WORK): sys.exit('/home/agent/work must not be a symlink')
work=os.path.realpath(WORK)
target=sys.argv[1]
if os.path.islink(target): sys.exit('the path is a symlink: give the real file or folder')
real=os.path.realpath(target)
if real==work or not real.startswith(work+os.sep): sys.exit('choose a file or a folder inside /home/agent/work, not the whole work folder')
if not os.path.exists(real): sys.exit('no such file or folder: '+target)
count=0
def add(full,rel):
  global count
  try: fd=os.open(full,os.O_RDONLY|os.O_NOFOLLOW)
  except OSError: out({'skip':rel,'why':'unreadable'}); return
  try:
    st=os.fstat(fd)
    if not stat.S_ISREG(st.st_mode): out({'skip':rel,'why':'not a regular file'}); return
    count+=1
    if count>LIMIT: out({'limit':'files'}); sys.exit(0)
    h=hashlib.sha256(); n=0
    while True:
      b=os.read(fd,1<<20)
      if not b: break
      h.update(b); n+=len(b)
    out({'p':rel,'s':n,'h':h.hexdigest()})
  finally: os.close(fd)
def walk(path,rel):
  with os.scandir(path) as it: entries=sorted(it,key=lambda e:e.name)
  for e in entries:
    r=rel+'/'+e.name if rel else e.name
    if e.name in SKIP: out({'skip':r,'why':'ignored'}); continue
    if e.is_symlink(): out({'skip':r,'why':'symlink'}); continue
    if e.is_dir(follow_symlinks=False):
      if e.name in SECRET_DIRS: out({'refuse':r+'/','why':'secret folder'}); continue
      walk(e.path,r)
    elif e.is_file(follow_symlinks=False):
      if SECRET_NAME.match(e.name): out({'refuse':r,'why':'secret file'}); continue
      add(e.path,r)
    else: out({'skip':r,'why':'not a regular file'})
st=os.lstat(real)
if stat.S_ISDIR(st.st_mode):
  marker=None
  mp=os.path.join(real,'.cora-artifact.json')
  if os.path.isfile(mp) and not os.path.islink(mp) and os.path.getsize(mp)<4096:
    try:
      with open(mp) as f: marker=json.load(f)
    except Exception: marker=None
  out({'kind':'dir','root':os.path.relpath(real,work),'marker':marker})
  walk(real,'')
elif stat.S_ISREG(st.st_mode):
  name=os.path.basename(real)
  parent=os.path.dirname(real)
  out({'kind':'file','root':'' if parent==work else os.path.relpath(parent,work)})
  if SECRET_NAME.match(name): out({'refuse':name,'why':'secret file'})
  else: add(real,name)
else: sys.exit('not a file or a folder: '+target)
`;

/**
 * Streams the files Cora asked for, in order, each as an 8-byte length and its
 * bytes, hashing as it goes: a file that changed since it was listed stops the push.
 */
const SEND_SCRIPT = String.raw`import hashlib,json,os,struct,sys
WORK='/home/agent/work'
work=os.path.realpath(WORK)
root=os.path.realpath(os.path.join(work,sys.argv[1])) if sys.argv[1] else work
if not (root==work or root.startswith(work+os.sep)): sys.exit('the folder left /home/agent/work')
wanted=json.loads(sys.stdin.buffer.read())
outb=sys.stdout.buffer
for rel,size,sha in wanted:
  full=os.path.join(root,rel)
  if not os.path.realpath(full).startswith(root+os.sep): sys.exit('a path left the folder: '+rel)
  fd=os.open(full,os.O_RDONLY|os.O_NOFOLLOW)
  try:
    if os.fstat(fd).st_size!=size: sys.exit('changed while pushing: '+rel)
    outb.write(struct.pack('>Q',size))
    h=hashlib.sha256(); n=0
    while n<size:
      b=os.read(fd,min(1<<20,size-n))
      if not b: break
      h.update(b); outb.write(b); n+=len(b)
    if n!=size or h.hexdigest()!=sha: sys.exit('changed while pushing: '+rel)
  finally: os.close(fd)
outb.flush()
`;

/**
 * Writes a folder's files under /home/agent/work/artifacts/<dest>, walking every
 * directory by descriptor without following links; a folder that already holds
 * files is replaced only when asked. The marker remembers which commit this is.
 */
const CHECKOUT_SCRIPT = String.raw`import json,os,shutil,stat,struct,sys
inp=sys.stdin.buffer
head=json.loads(inp.readline())
def opendir(parent,name):
  try: os.mkdir(name,0o755,dir_fd=parent)
  except FileExistsError: pass
  return os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
fd=os.open('/home/agent',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
for part in ['work','artifacts']+head['dest'].split('/'):
  child=opendir(fd,part); os.close(fd); fd=child
existing=os.listdir(fd)
if existing:
  if not head.get('overwrite'): sys.exit('/home/agent/work/artifacts/'+head['dest']+' already has files: pull again with overwrite to replace them')
  for name in existing:
    if stat.S_ISDIR(os.lstat(name,dir_fd=fd).st_mode): shutil.rmtree(name,dir_fd=fd)
    else: os.unlink(name,dir_fd=fd)
for path,size in head['files']:
  parts=path.split('/')
  d=os.dup(fd)
  for part in parts[:-1]:
    child=opendir(d,part); os.close(d); d=child
  (n,)=struct.unpack('>Q',inp.read(8))
  if n!=size: sys.exit('bad frame for '+path)
  with os.fdopen(os.open(parts[-1],os.O_WRONLY|os.O_CREAT|os.O_TRUNC|os.O_NOFOLLOW,0o644,dir_fd=d),'wb') as w:
    left=n
    while left:
      b=inp.read(min(1<<20,left))
      if not b: sys.exit('the stream ended early')
      w.write(b); left-=len(b)
  os.close(d)
with os.fdopen(os.open('.cora-artifact.json',os.O_WRONLY|os.O_CREAT|os.O_TRUNC|os.O_NOFOLLOW,0o644,dir_fd=fd),'w') as w: json.dump(head['marker'],w)
os.close(fd)
sys.stdout.write(json.dumps({'path':'/home/agent/work/artifacts/'+head['dest'],'files':len(head['files'])})+'\n')
`;

/** Updates an existing .cora-artifact.json marker inside a pulled folder after a clean push. */
const MARK_SCRIPT = String.raw`import json,os,stat,sys
WORK='/home/agent/work'
if os.path.islink(WORK): sys.exit('/home/agent/work must not be a symlink')
work=os.path.realpath(WORK)
target=os.path.join(work,sys.argv[1]) if sys.argv[1] else work
if os.path.islink(target): sys.exit('the folder is a symlink')
real=os.path.realpath(target)
if real==work or not real.startswith(work+os.sep): sys.exit('the folder left /home/agent/work')
marker=json.loads(sys.stdin.buffer.read())
fd=os.open(real,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:
  try: st=os.lstat('.cora-artifact.json',dir_fd=fd)
  except FileNotFoundError: sys.exit(0)
  if not stat.S_ISREG(st.st_mode): sys.exit('marker is not a regular file')
  tmp='.cora-artifact.json.tmp.'+str(os.getpid())
  try:
    with os.fdopen(os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o644,dir_fd=fd),'w') as w:
      json.dump(marker,w)
    os.replace(tmp,'.cora-artifact.json',src_dir_fd=fd,dst_dir_fd=fd)
  except Exception:
    try: os.unlink(tmp,dir_fd=fd)
    except OSError: pass
    raise
finally:
  os.close(fd)
`;
const BROWSER_SECCOMP = fileURLToPath(new URL("../box/seccomp.json", import.meta.url));

/**
 * A child whose output is handed over as it comes, for transfers too large to
 * hold: stopped when it is silent for idleMs or runs past timeoutMs. `input` is a
 * Buffer or an async iterable of Buffers written with backpressure.
 */
export function streamProcess(command, args, { input, onData = () => {}, timeoutMs = 600000, idleMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    const stderr = [];
    let stopped = "";
    let failure = null;
    const stop = (why) => {
      if (!stopped) stopped = why;
      child.kill("SIGKILL");
    };
    const total = setTimeout(() => stop("timed out"), timeoutMs);
    let idle = setTimeout(() => stop("stalled"), idleMs);
    child.stdout.on("data", (chunk) => {
      clearTimeout(idle);
      idle = setTimeout(() => stop("stalled"), idleMs);
      try {
        onData(chunk);
      } catch (error) {
        failure = error;
        stop("refused");
      }
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.reduce((sum, item) => sum + item.length, 0) < 64 * 1024) stderr.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      clearTimeout(total);
      clearTimeout(idle);
      resolve({ code: -1, stderr: error.message, stopped, error: failure });
    });
    child.on("close", (code) => {
      clearTimeout(total);
      clearTimeout(idle);
      resolve({ code, stderr: Buffer.concat(stderr).toString("utf8"), stopped, error: failure });
    });
    if (input === undefined) child.stdin.end();
    else if (Buffer.isBuffer(input) || typeof input === "string") child.stdin.end(input);
    else (async () => {
      try {
        for await (const chunk of input) {
          if (!child.stdin.write(chunk)) await new Promise((done) => child.stdin.once("drain", done));
        }
      } catch (error) {
        failure = error;
        stop("refused");
      }
      child.stdin.end();
    })();
  });
}

/** The last line a script wrote to stderr: its own reason, not Python's traceback. */
function lastLine(text, fallback) {
  return String(text || "").trim().split("\n").at(-1).slice(0, 300) || fallback;
}

export function runProcess(command, args, { input, timeoutMs = 60000, maxBytes = 20 * 1024 * 1024, env = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], ...(env ? { env: { ...process.env, ...env } } : {}) });
    const stdout = [];
    const stderr = [];
    let size = 0;
    let timedOut = false;
    let truncated = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size <= maxBytes) stdout.push(chunk);
      else truncated = true;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.reduce((sum, item) => sum + item.length, 0) < 64 * 1024) stderr.push(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: error.message, timedOut, truncated });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8"), timedOut, truncated });
    });
    // A process that exits before reading its input closes the pipe: its exit code says what happened,
    // and the write error must not bring Cora down.
    child.stdin.on("error", () => {});
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function clip(text, limit = OUTPUT_LIMIT) {
  const value = String(text || "");
  if (value.length <= limit) return value;
  const head = Math.floor(limit * 0.6);
  return `${value.slice(0, head)}\n…[${value.length - limit} caratteri tagliati]…\n${value.slice(-(limit - head))}`;
}

const KEY_LINE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/=]{20,}( [^\r\n]{0,200})?$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Plain public keys only: lines with options (from=, command=, restrict…) are left out. */
export function plainKeys(text) {
  return [...new Set(String(text || "").split(/\r?\n/).map((line) => line.trim()).filter((line) => KEY_LINE.test(line)))];
}

export function slug(name) {
  return String(name).toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "box";
}

export const DESKTOP_NETWORK = "cora-desktops";
export const DEFAULT_DESKTOP_MEMORY_GB = 2;
export const DESKTOP_MEMORY_MIN_GB = 1;
export const DESKTOP_MEMORY_MAX_GB = 16;
export const DESKTOP_MEMORY_CHOICES_GB = [1, 2, 3, 4, 6, 8, 12, 16];
const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

/** Parse an explicit desktop RAM choice in GB: empty resets to default, invalid returns null. */
export function parseDesktopMemoryGb(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_DESKTOP_MEMORY_GB;
  if (typeof value === "boolean") return null;
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value.trim()) : NaN;
  if (!Number.isInteger(parsed) || parsed < DESKTOP_MEMORY_MIN_GB || parsed > DESKTOP_MEMORY_MAX_GB) return null;
  return parsed;
}

/** Safe desktop RAM limit in GB for stored/optional agent records. */
export function normalizeDesktopMemoryGb(value) {
  return parseDesktopMemoryGb(value) ?? DEFAULT_DESKTOP_MEMORY_GB;
}

export function desktopShmBytes(memoryGb) {
  const gb = normalizeDesktopMemoryGb(memoryGb);
  if (gb <= 1) return 512 * MIB;
  if (gb >= 4) return 2 * GIB;
  return 1 * GIB;
}

export function desktopShmSize(memoryGb) {
  const gb = normalizeDesktopMemoryGb(memoryGb);
  if (gb <= 1) return "512m";
  if (gb >= 4) return "2g";
  return "1g";
}

export const BOX_CAMERA_MODES = ["auto", "virtual", "passthrough", "off"];
export const DEFAULT_BOX_CAMERA_MODE = "auto";
const VIDEO_DEVICE_PATH = /^\/dev\/video(\d+)$/;

export function parseBoxCameraMode(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_BOX_CAMERA_MODE;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return BOX_CAMERA_MODES.includes(normalized) ? normalized : null;
}

export function normalizeBoxCameraMode(value) {
  return parseBoxCameraMode(value) ?? DEFAULT_BOX_CAMERA_MODE;
}

export function parseBoxVideoDevices(value) {
  if (value === undefined || value === null || value === "") return { auto: false, paths: [] };
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { auto: false, paths: [] };
    if (trimmed.toLowerCase() === "auto") return { auto: true, paths: [] };
    return parseBoxVideoDevices(trimmed.split(/[\s,]+/).filter(Boolean));
  }
  if (!Array.isArray(value)) return null;
  const unique = new Map();
  for (const item of value) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const match = VIDEO_DEVICE_PATH.exec(trimmed);
    if (!match) return null;
    unique.set(trimmed, Number(match[1]));
  }
  const paths = [...unique.entries()].sort((a, b) => a[1] - b[1]).map(([path]) => path);
  return { auto: false, paths };
}

export function normalizeBoxVideoDevices(value) {
  return parseBoxVideoDevices(value) ?? { auto: false, paths: [] };
}

export function resolveHostVideoDevices(spec, { devDir = "/dev", readdir = readdirSync, stat = statSync } = {}) {
  const parsed = spec && typeof spec === "object" && !Array.isArray(spec) && "auto" in spec && Array.isArray(spec.paths)
    ? spec
    : normalizeBoxVideoDevices(spec);
  let candidates = [];
  if (parsed.auto) {
    let entries = [];
    try { entries = readdir(devDir); } catch { return []; }
    candidates = entries
      .map((name) => {
        const match = /^video(\d+)$/.exec(String(name));
        return match ? { path: `/dev/video${match[1]}`, hostPath: posix.join(devDir, String(name)), index: Number(match[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.index - b.index);
  } else {
    candidates = parsed.paths
      .map((path) => {
        const match = VIDEO_DEVICE_PATH.exec(path);
        return match ? { path, hostPath: devDir === "/dev" ? path : posix.join(devDir, `video${match[1]}`), index: Number(match[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.index - b.index);
  }
  const devices = [];
  for (const item of candidates) {
    try {
      const info = stat(item.hostPath);
      if (info && typeof info.isCharacterDevice === "function" && info.isCharacterDevice()) {
        const gid = Number.isInteger(info.gid) && info.gid > 0 ? info.gid : null;
        devices.push({ path: item.path, gid });
      }
    } catch {}
  }
  return devices;
}

export class Boxes {
  /** `access(agent)` gives the box's SSH port on the host and the public keys allowed in. */
  constructor({ docker, image, timezone, access = () => ({}), mailbox = null, gitAttribution = null, desktopCacheDir = null, sealed = () => false, cameraMode = DEFAULT_BOX_CAMERA_MODE, videoDevices = "", videoDevDir = "/dev", videoStat = statSync, videoReaddir = readdirSync }) {
    this.docker = docker;
    this.sealed = sealed;
    this.image = image;
    this.timezone = timezone;
    this.access = access;
    this.mailbox = mailbox;
    this.gitAttribution = gitAttribution;
    this.desktopCacheDir = desktopCacheDir;
    this.cameraMode = normalizeBoxCameraMode(cameraMode);
    this.videoDevicesSpec = normalizeBoxVideoDevices(videoDevices);
    this.videoDevDir = videoDevDir;
    this.videoStat = videoStat;
    this.videoReaddir = videoReaddir;
    this.gitChecks = new Map();
    this.mailboxChecks = new Map();
    this.mailboxQueue = Promise.resolve();
    this.pending = new Map();
    this.imageCache = { at: 0, id: null };
  }

  name(agentId) { return `cora-box-${agentId}`; }

  networkGuard(agentId) { return `cora-net-${agentId}`; }

  volume(agentId) { return `cora-home-${agentId}`; }

  /** Tailscale state and SSH host keys: they survive upgrades like the home does. */
  sysVolume(agentId) { return `cora-sys-${agentId}`; }

  async imageId() {
    if (Date.now() - this.imageCache.at < 15000) return this.imageCache.id;
    const result = await runProcess(this.docker, ["image", "inspect", this.image, "--format", "{{.Id}}"], { timeoutMs: 20000 });
    const id = result.code === 0 ? result.stdout.toString("utf8").trim() : null;
    this.imageCache = { at: Date.now(), id };
    return id;
  }

  async imageExists() {
    return Boolean(await this.imageId());
  }

  cameraConfig(agentId) {
    if (String(agentId || "").startsWith("meet_")) {
      return { mode: "off", devices: [], groups: [], signature: "off:" };
    }
    const mode = this.cameraMode;
    const allowHostDevices = !this.sealed(agentId) && (mode === "auto" || mode === "passthrough");
    const devices = allowHostDevices
      ? resolveHostVideoDevices(this.videoDevicesSpec, { devDir: this.videoDevDir, readdir: this.videoReaddir, stat: this.videoStat })
      : [];
    const groups = [...new Set(devices.map((device) => device.gid).filter((gid) => Number.isInteger(gid) && gid > 0))].sort((a, b) => a - b);
    const signature = `${mode}:${devices.map((device) => device.path).join(",")}`;
    return { mode, devices, groups, signature };
  }

  async inspect(agentId, { expectedMemoryGb = null } = {}) {
    const result = await runProcess(this.docker, [
      "inspect", this.name(agentId), "--format", "{{json .State}}\t{{json .NetworkSettings.Ports}}\t{{.Image}}\t{{range .Mounts}}{{.Destination}},{{end}}\t{{.HostConfig.NetworkMode}}\t{{.HostConfig.Memory}}\t{{.HostConfig.ShmSize}}\t{{index .Config.Labels \"cora.camera\"}}",
    ], { timeoutMs: 20000 });
    if (result.code !== 0) return { exists: false, running: false, port: null, status: "missing" };
    const [stateJson, desktopPorts, image = "", mounts = "", networkMode = "", memoryRaw = "", shmRaw = "", cameraRaw = ""] = result.stdout.toString("utf8").replace(/[\r\n]+$/, "").split("\t");
    let portsJson = desktopPorts, guard = null;
    if (this.sealed(agentId)) {
      const checked = await runProcess(this.docker, ["inspect", this.networkGuard(agentId), "--format", "{{json .State}}\t{{json .NetworkSettings.Ports}}\t{{.Id}}\t{{index .Config.Labels \"cora.networkPolicy\"}}"], { timeoutMs: 20000 });
      if (checked.code === 0) {
        const [state, ports, id, policy] = checked.stdout.toString("utf8").trim().split("\t");
        guard = { running: Boolean(JSON.parse(state).Running), id, policy };
        portsJson = ports;
      }
    }
    const state = JSON.parse(stateJson || "{}");
    let port = null;
    let sshPort = null;
    try {
      const ports = JSON.parse(portsJson || "{}");
      if (ports?.["6080/tcp"]?.[0]?.HostPort) port = Number(ports["6080/tcp"][0].HostPort);
      if (ports?.["22/tcp"]?.[0]?.HostPort) sshPort = Number(ports["22/tcp"][0].HostPort);
    } catch {}
    const current = await this.imageId();
    // Desktops never reach one another: a box on any other network than its own is rebuilt.
    const wrongNetwork = this.sealed(agentId)
      ? !guard?.running || guard.policy !== SEALED_NETWORK_POLICY || ![`container:${guard.id}`, `container:${this.networkGuard(agentId)}`].includes(networkMode)
      : networkMode !== "" && networkMode !== this.network(agentId);
    const exposed = Object.values(JSON.parse(portsJson || "{}") || {}).some((bindings) => (bindings || []).some((binding) => binding.HostIp !== "127.0.0.1"));
    const memoryBytes = Number(memoryRaw) || 0;
    const shmBytes = Number(shmRaw) || 0;
    const memoryGb = memoryBytes > 0 ? Math.round((memoryBytes / GIB) * 100) / 100 : null;
    const expectedGb = expectedMemoryGb == null ? null : normalizeDesktopMemoryGb(expectedMemoryGb);
    const memoryOutdated = Boolean(expectedGb && (
      (memoryBytes > 0 && memoryBytes !== expectedGb * GIB)
      || (shmBytes > 0 && shmBytes !== desktopShmBytes(expectedGb))
    ));
    const expectedCamera = this.cameraConfig(agentId);
    const cameraOutdated = Boolean(
      (cameraRaw !== "" && cameraRaw !== expectedCamera.signature)
      || (expectedCamera.devices.length > 0 && cameraRaw !== expectedCamera.signature)
    );
    const imageOutdated = Boolean(current && image && image !== current);
    const outdated = imageOutdated || !mounts.split(",").includes("/var/lib/cora") || (!agentId.startsWith("meet_") && !sshPort) || wrongNetwork || exposed || memoryOutdated || cameraOutdated;
    return { exists: true, running: Boolean(state.Running), port, sshPort, outdated, imageOutdated, memoryOutdated, cameraOutdated, memoryGb, camera: { mode: expectedCamera.mode, devices: expectedCamera.devices.map((device) => device.path) }, status: state.Status || "unknown", startedAt: state.StartedAt };
  }

  /**
   * Make sure the desktop runs. A box built from an older image is recreated
   * when it is not running, or always with `upgrade` (cora does that when it
   * starts, so a deploy with a new image upgrades every desktop). Volumes stay.
   */
  ensure(agent, { upgrade = false, force = false } = {}) {
    if (this.pending.has(agent.id) && !force) return this.pending.get(agent.id);
    const previous = this.pending.get(agent.id);
    const run = () => this.ensureNow(agent, { upgrade, force }).then(async (current) => {
      await this.ensureGitAttribution(agent, current);
      await this.ensureMailbox(agent);
      return current;
    });
    const job = (previous ? previous.catch(() => {}).then(run) : run()).finally(() => {
      if (this.pending.get(agent.id) === job) this.pending.delete(agent.id);
    });
    this.pending.set(agent.id, job);
    return job;
  }

  async ensureGitAttribution(agent, current) {
    if (!this.gitAttribution || !agent.tools) return;
    const { enabled, email } = this.gitAttribution;
    const version = `${current.startedAt}:${enabled}:${email}`;
    if (this.gitChecks.get(agent.id) === version) return;
    const quoted = `'${String(email).replace(/'/g, "'\\''")}'`;
    const git = GIT_SCRIPT.replace("__CORA_ENABLED__", enabled ? "1" : "0").replace("__CORA_EMAIL__", quoted);
    const result = await runProcess(this.docker, this.execArgs(agent.id, ["node", "--input-type=module", "-e", GIT_SETUP_SCRIPT], { root: true }), {
      input: JSON.stringify({ git, ssh: SSH_SCRIPT, enabled, email }), timeoutMs: 15000, maxBytes: 4096,
    });
    if (result.code !== 0) throw new Error(`Git attribution setup failed: ${result.stderr.trim().slice(0, 300)}`);
    this.gitChecks.set(agent.id, version);
  }

  async mailCommand(agent, request) {
    if (!agent.enabled || !agent.tools) throw new Error("The agent mailbox is unavailable.");
    await this.ensure(agent);
    const result = await runProcess(this.docker, this.execArgs(agent.id, ["node", "--input-type=module", "-e", MAIL_CLIENT_SCRIPT]), {
      input: JSON.stringify({ ...request, endpoint: this.mailbox.endpoint }), timeoutMs: 45000, maxBytes: 2 * 1024 * 1024,
    });
    if (result.code !== 0) throw new Error("Email operation failed; check the mailbox connection.");
    return JSON.parse(result.stdout);
  }

  async ensureMailRenderer(agent) {
    await this.ensure(agent);
    const result = await runProcess(this.docker, this.execArgs(agent.id, ["sh", "-c", "python3 -c 'import PIL' >/dev/null 2>&1 || { apt-get update -qq && apt-get install -y -qq --no-install-recommends python3-pil; }"], { root: true }), { timeoutMs: 180000, maxBytes: 4096 });
    if (result.code !== 0) throw new Error("Email signature renderer unavailable.");
  }

  ensureMailbox(agent) {
    const job = this.mailboxQueue.then(() => this.ensureMailboxNow(agent));
    this.mailboxQueue = job.catch(() => {});
    return job;
  }

  assignMailbox(agent, { local, domain }) {
    const job = this.mailboxQueue.then(async () => {
      if (!this.mailbox?.token || !agent.enabled || !agent.tools) throw new Error("mailbox is unavailable");
      await this.ensureNow(agent);
      const previous = this.mailbox.identity?.(agent);
      const identity = await this.provisionMailbox(agent, local, domain);
      const previousEmails = [...new Set([...(previous?.previousEmails || []), ...(previous?.email && previous.email !== identity.email ? [previous.email] : [])])].filter((email) => email !== identity.email);
      const value = { ...identity, status: "ready", error: "", previousEmails };
      this.mailbox.changed?.(agent, value);
      this.mailboxChecks.set(agent.id, { at: Date.now(), ready: true });
      return value;
    });
    this.mailboxQueue = job.catch(() => {});
    return job;
  }

  async provisionMailbox(agent, local, domain) {
    const result = await runProcess(this.docker, this.execArgs(agent.id, ["node", "--input-type=module", "-e", MAILBOX_SCRIPT]), {
      input: JSON.stringify({ endpoint: this.mailbox.endpoint, domain, namespace: this.mailbox.namespace, token: this.mailbox.token, local, displayName: agent.name }), timeoutMs: 60000, maxBytes: 64 * 1024,
    });
    if (result.code !== 0) throw new Error(`mailbox provisioning failed${result.timedOut ? " (timed out)" : ""}: ${result.stderr.trim().slice(0, 200)}`);
    const identity = JSON.parse(result.stdout.toString("utf8"));
    if (identity.email !== `${local}@${domain}`) throw new Error("unexpected mailbox identity");
    return identity;
  }

  async ensureMailboxNow(agent) {
    if (!this.mailbox?.token || !this.mailbox.domain || !this.mailbox.namespace || !agent.tools || !agent.enabled) return;
    const previous = this.mailboxChecks.get(agent.id);
    if (previous?.ready || previous?.at > Date.now() - 60000) return;
    this.mailboxChecks.set(agent.id, { at: Date.now() });
    try {
      const existing = this.mailbox.identity?.(agent);
      const suffix = slug(this.mailbox.namespace).slice(0, 14).replace(/-$/, "");
      const [keptLocal, keptDomain] = String(existing?.email || "").split("@");
      const local = keptLocal || `${slug(agent.name).slice(0, 31 - suffix.length).replace(/-$/, "")}-${suffix}`;
      const identity = await this.provisionMailbox(agent, local, keptDomain || this.mailbox.domain);
      this.mailbox.changed?.(agent, { ...identity, status: "ready" });
      this.mailboxChecks.set(agent.id, { at: Date.now(), ready: true });
    } catch (error) {
      this.mailbox.changed?.(agent, { status: "blocked", error: error.message });
    }
  }

  async ensureNow(agent, { upgrade = false, force = false } = {}) {
    const expectedMemoryGb = normalizeDesktopMemoryGb(agent?.desktopMemoryGb);
    const current = await this.inspect(agent.id, { expectedMemoryGb });
    if (!force && current.exists && current.running && !current.outdated) return current;
    if (!force && current.exists && !current.outdated) {
      const started = await runProcess(this.docker, ["start", this.name(agent.id)], { timeoutMs: 60000 });
      if (started.code !== 0) throw new Error(`docker start failed: ${started.stderr.trim().slice(0, 300)}`);
      await this.syncAccess(agent).catch(() => {});
      return this.inspect(agent.id, { expectedMemoryGb });
    }
    if (current.exists) await runProcess(this.docker, ["rm", "-f", this.name(agent.id)], { timeoutMs: 60000 });
    return this.create(agent);
  }

  /** Recreate the box from the current image/config now, keeping its volumes. */
  upgrade(agent, { force = false } = {}) {
    return this.ensure(agent, { upgrade: true, force });
  }

  /**
   * The bridge a desktop lives on. Every desktop shares one where containers cannot talk to each other
   * (no inter-container traffic), a sealed one has a network all its own. Ports stay published on 127.0.0.1 only.
   */
  network(agentId) {
    return this.sealed(agentId) ? `cora-sealed-${agentId}` : DESKTOP_NETWORK;
  }

  async ensureNetwork(network, agentId) {
    const exists = await runProcess(this.docker, ["network", "inspect", network, "--format", "{{.Name}}"], { timeoutMs: 20000 });
    if (exists.code === 0) {
      const policy = await runProcess(this.docker, ["network", "inspect", network, "--format", '{{index .Options "com.docker.network.bridge.enable_icc"}}'], { timeoutMs: 20000 });
      if (policy.code !== 0 || policy.stdout.toString("utf8").trim() !== "false") throw new Error("desktop network must disable inter-container traffic");
      return;
    }
    const made = await runProcess(this.docker, ["network", "create", "--driver", "bridge", "-o", "com.docker.network.bridge.enable_icc=false",
      "--label", network === DESKTOP_NETWORK ? "cora.desktops=1" : `cora.agent=${agentId}`, network], { timeoutMs: 20000 });
    if (made.code !== 0 && !/already exists/.test(String(made.stderr))) throw new Error(`docker network create failed: ${String(made.stderr).trim().slice(0, 300)}`);
  }

  async createNetworkGuard(agent, network, sshPort) {
    const name = this.networkGuard(agent.id);
    await runProcess(this.docker, ["rm", "-f", name], { timeoutMs: 60000 });
    const made = await runProcess(this.docker, ["run", "-d", "--name", name, "--restart", "unless-stopped",
      "--network", network, "--dns", "1.1.1.1", "--dns", "9.9.9.9", "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges",
      "--read-only", "--tmpfs", "/run:rw,noexec,nosuid,size=1m", "--memory", "64m", "--cpus", "0.1",
      "-p", "127.0.0.1::6080", ...(sshPort ? ["-p", `127.0.0.1:${sshPort}:22`] : []),
      "--label", `cora.networkPolicy=${SEALED_NETWORK_POLICY}`, "--label", `cora.agent=${agent.id}`,
      "--entrypoint", "/bin/sh", this.image, "-c", SEALED_FIREWALL], { timeoutMs: 60000 });
    if (made.code !== 0) throw new Error("could not create the sealed network guard");
    const ready = await runProcess(this.docker, ["exec", name, "sh", "-c", "i=0; until test -f /run/cora-network-ready; do i=$((i+1)); test $i -lt 100 || exit 1; sleep 0.1; done"], { timeoutMs: 20000 });
    if (ready.code !== 0) {
      await runProcess(this.docker, ["rm", "-f", name], { timeoutMs: 20000 });
      throw new Error("sealed network firewall is unavailable; the desktop was not started");
    }
  }

  async create(agent) {
    if (!(await this.imageExists())) throw new Error(`the desktop image ${this.image} is not built`);
    const { sshPort } = this.access(agent);
    const network = this.network(agent.id);
    await this.ensureNetwork(network, agent.id);
    const isolated = this.sealed(agent.id);
    if (isolated) await this.createNetworkGuard(agent, network, sshPort);
    else await runProcess(this.docker, ["rm", "-f", this.networkGuard(agent.id)], { timeoutMs: 60000 });
    const cacheImage = this.desktopCacheDir && await runProcess(this.docker, [
      "image", "inspect", this.image, "--format", '{{index .Config.Labels "cora.desktop-cache.image"}}',
    ], { timeoutMs: 15000 });
    const supervisedCache = cacheImage?.code === 0 && cacheImage.stdout.toString().trim() === "1";
    const memoryGb = normalizeDesktopMemoryGb(agent?.desktopMemoryGb);
    const camera = this.cameraConfig(agent.id);
    const created = await runProcess(this.docker, [
      "run", "-d",
      "--name", this.name(agent.id),
      ...(!isolated ? ["--hostname", slug(agent.name)] : []),
      "--restart", "unless-stopped",
      "--security-opt", `seccomp=${BROWSER_SECCOMP}`,
      "--shm-size", desktopShmSize(memoryGb),
      "--memory", `${memoryGb}g`,
      "--cpus", "2",
      ...(!isolated ? ["-p", "127.0.0.1::6080"] : ["--cap-drop", "NET_RAW"]),
      "-e", `TZ=${this.timezone}`,
      "-e", `CORA_BOX_CAMERA=${camera.mode}`,
      ...camera.devices.flatMap((device) => ["--device", `${device.path}:${device.path}:rw`]),
      ...camera.groups.flatMap((gid) => ["--group-add", String(gid)]),
      ...(!isolated && sshPort ? ["-p", `127.0.0.1:${sshPort}:22`] : []),
      "--network", isolated ? `container:${this.networkGuard(agent.id)}` : network,
      "-v", `${this.volume(agent.id)}:/home/agent`,
      "-v", `${this.sysVolume(agent.id)}:/var/lib/cora`,
      ...(supervisedCache ? [
        "-v", `${this.desktopCacheDir}:/opt/cora/desktop-cache:ro`,
        "--label", "cora.desktop-cache=native",
      ] : []),
      "--label", `cora.camera=${camera.signature}`,
      "--label", `cora.agent=${agent.id}`,
      this.image,
    ], { timeoutMs: 120000 });
    if (created.code !== 0) throw new Error(`docker run failed: ${created.stderr.trim().slice(0, 300)}`);
    await this.syncAccess(agent).catch(() => {});
    return this.inspect(agent.id, { expectedMemoryGb: memoryGb });
  }

  /** Write the allowed SSH keys and keep Tailscale SSH on when the box is on the tailnet. */
  async syncAccess(agent) {
    const { keys = [] } = this.access(agent);
    await runProcess(this.docker, this.execArgs(agent.id, ["sh", "-c", "umask 022 && cat > /etc/ssh/cora_authorized_keys.new && mv /etc/ssh/cora_authorized_keys.new /etc/ssh/cora_authorized_keys"], { root: true }), {
      input: keys.length ? `${keys.join("\n")}\n` : "", timeoutMs: 20000,
    });
    if (this.sealed(agent.id)) await this.leaveTailnet(agent).catch(() => {});
    else this.keepTailscaleSsh(agent).catch(() => {});
  }

  /** A sealed desktop is never on the tailnet: whatever state its volume kept, it logs out. */
  leaveTailnet(agent) {
    return runProcess(this.docker, this.execArgs(agent.id, ["tailscale", "logout"], { root: true }), { timeoutMs: 20000 });
  }

  /** tailscaled needs a moment after a start; once the box is on the tailnet, Tailscale SSH stays on. */
  async keepTailscaleSsh(agent) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const status = await this.tailscale(agent.id);
      if (status.state === "Running") {
        await this.tailscaleSet(agent);
        return;
      }
      if (status.state !== "NoState" && status.state !== "Starting" && status.state !== "unavailable") return;
      await sleep(1000);
    }
  }

  async tailscale(agentId) {
    const result = await runProcess(this.docker, this.execArgs(agentId, ["tailscale", "status", "--json"], { root: true }), { timeoutMs: 15000 });
    let data;
    try {
      data = JSON.parse(result.stdout.toString("utf8"));
    } catch {
      return { state: "unavailable", error: (result.stderr || "").trim().slice(0, 200) };
    }
    const self = data.Self || {};
    return {
      state: data.BackendState || "unknown",
      authUrl: data.AuthURL || "",
      host: self.HostName || "",
      dnsName: String(self.DNSName || "").replace(/\.$/, ""),
      ips: self.TailscaleIPs || [],
      online: Boolean(self.Online),
    };
  }

  tailscaleSet(agent) {
    return runProcess(this.docker, this.execArgs(agent.id, ["tailscale", "set", "--ssh", `--hostname=${slug(agent.name)}`], { root: true }), { timeoutMs: 20000 });
  }

  /** Put the box on the tailnet with Tailscale SSH; returns the login link when the owner has to approve it. */
  async tailscaleConnect(agent) {
    if (this.sealed(agent.id)) throw new Error("un agente sigillato non entra nel tailnet: il suo computer resta isolato");
    let status = await this.tailscale(agent.id);
    if (status.state === "Running") {
      await this.tailscaleSet(agent);
      return this.tailscale(agent.id);
    }
    if (status.authUrl) return status;
    await runProcess(this.docker, this.execArgs(agent.id, ["tailscale", "up", "--ssh", `--hostname=${slug(agent.name)}`, "--accept-dns=false", "--timeout=10s"], { root: true }), { timeoutMs: 25000 });
    for (let attempt = 0; attempt < 16; attempt += 1) {
      status = await this.tailscale(agent.id);
      if (status.authUrl || status.state === "Running") break;
      await sleep(500);
    }
    return status;
  }

  async stop(agentId) {
    const result = await runProcess(this.docker, ["stop", "-t", "5", this.name(agentId)], { timeoutMs: 60000 });
    if (result.code !== 0) throw new Error(`docker stop failed: ${result.stderr.trim().slice(0, 300)}`);
  }

  async restart(agentId) {
    const result = await runProcess(this.docker, ["restart", "-t", "5", this.name(agentId)], { timeoutMs: 90000 });
    if (result.code !== 0) throw new Error(`docker restart failed: ${result.stderr.trim().slice(0, 300)}`);
  }

  async remove(agentId, { volume = false } = {}) {
    await runProcess(this.docker, ["rm", "-f", this.name(agentId)], { timeoutMs: 60000 });
    await runProcess(this.docker, ["rm", "-f", this.networkGuard(agentId)], { timeoutMs: 60000 });
    if (volume) await runProcess(this.docker, ["volume", "rm", "-f", this.volume(agentId), this.sysVolume(agentId)], { timeoutMs: 60000 });
  }

  execArgs(agentId, argv, { root = false } = {}) {
    const user = root ? ["-u", "root"] : ["-u", "agent", "-w", "/home/agent", "-e", "HOME=/home/agent", "-e", "USER=agent"];
    return ["exec", "-i", ...user, "-e", "DISPLAY=:1", "-e", `TZ=${this.timezone}`, this.name(agentId), ...argv];
  }

  /** The agent's GitHub App tokens, one per account, where git and gh read them; passed on stdin, never on a command line. */
  async githubLogin(agentId, { tokens, primary, login, name, email }) {
    const result = await runProcess(this.docker, this.execArgs(agentId, ["node", "--input-type=module", "-e", GITHUB_SCRIPT]), {
      input: JSON.stringify({ tokens, primary, login, name, email }), timeoutMs: 20000, maxBytes: 4096,
    });
    if (result.code !== 0) throw new Error(`GitHub sul desktop: ${lastLine(result.stderr, "non riesco a scrivere il token")}`);
  }

  /** gh on the desktop, installed as root the first time it is missing; a few seconds when it is already there. */
  async ensureGh(agentId) {
    const result = await runProcess(this.docker, this.execArgs(agentId, ["sh", "-c", GH_INSTALL], { root: true }), { timeoutMs: 300000, maxBytes: 64 * 1024 });
    if (result.code !== 0) throw new Error(`gh: ${lastLine(result.stderr, "installazione non riuscita")}`);
  }

  async githubLogout(agentId) {
    await runProcess(this.docker, this.execArgs(agentId, ["node", "--input-type=module", "-e", GITHUB_SCRIPT]), { input: JSON.stringify({ remove: true }), timeoutMs: 20000, maxBytes: 4096 });
  }

  /** Run a shell command as the agent's user. Output is merged and clipped. */
  async shell(agentId, command, { timeoutMs = 120000 } = {}) {
    const result = await runProcess(this.docker, this.execArgs(agentId, ["bash", "-lc", command]), { timeoutMs, maxBytes: 4 * 1024 * 1024 });
    const output = [result.stdout.toString("utf8"), result.stderr].filter(Boolean).join(result.stderr && result.stdout.length ? "\n[stderr]\n" : "");
    return { code: result.code, timedOut: result.timedOut, output: clip(output) };
  }

  async gitCommit(agentId, directory, message, trailer = "") {
    if (!posix.isAbsolute(directory) || directory.includes("\0")) throw new Error("repository must be an absolute desktop path");
    if (!message.trim() || message.length > 64000 || message.includes("\0")) throw new Error("commit message must contain 1–64000 characters without NUL");
    const managed = this.gitAttribution && this.gitChecks.has(agentId);
    const email = trailer ? /<([^<>]+)>$/.exec(trailer)?.[1] : "";
    if (managed && trailer && !email) throw new Error("invalid Cora co-author trailer");
    const explicit = trailer && !managed;
    const argv = ["git", "-C", directory, ...(explicit ? ["-c", "trailer.ifExists=addIfDifferent"] : []), "commit", "--file=-", ...(explicit ? ["--trailer", trailer] : [])];
    const command = managed ? ["env", ...(trailer ? ["CORA_GIT_ATTRIBUTION=1", `CORA_GIT_COAUTHOR_EMAIL=${email}`] : ["CORA_GIT_ATTRIBUTION=0"]), ...argv] : argv;
    const result = await runProcess(this.docker, this.execArgs(agentId, command), { input: message, timeoutMs: 120000, maxBytes: 1024 * 1024 });
    return { code: result.code, timedOut: result.timedOut, output: clip(`${result.stdout.toString("utf8")}${result.stderr}`) };
  }

  async run(agentId, argv, { timeoutMs = 30000 } = {}) {
    const result = await runProcess(this.docker, this.execArgs(agentId, argv), { timeoutMs });
    return { code: result.code, output: clip(`${result.stdout.toString("utf8")}${result.stderr}`, 4000) };
  }

  /**
   * Ask the Chromium on the desktop what the pixels cannot say: the page's text,
   * its elements, which sessions it holds, where its requests went. Cookie and
   * storage values never come back — only their names and sizes.
   */
  async browser(agentId, action, argument = "", { timeoutMs = ["open", "goto"].includes(action) ? 90000 : 45000 } = {}) {
    // Use the installed Cora helper even when the desktop predates this release.
    const helper = readFileSync(new URL("../box/cdp.mjs", import.meta.url));
    const command = ["node", "--input-type=module", "-", String(action), ...(argument ? [String(argument)] : [])];
    const result = await runProcess(this.docker, this.execArgs(agentId, command), { input: helper, timeoutMs });
    const output = `${result.stdout.toString("utf8")}${result.stderr}`.trim();
    if (result.timedOut) throw new Error(`browser ${action}: chromium did not answer within ${Math.round(timeoutMs / 1000)} s`);
    if (result.code !== 0) throw new Error(clip(output, 300) || `browser ${action} failed`);
    try {
      return JSON.parse(result.stdout.toString("utf8"));
    } catch {
      throw new Error(`browser ${action}: unreadable answer`);
    }
  }

  /**
   * The agent's seat in Google Meet (`desktop-meet.mjs`): the script goes in on stdin each time,
   * so a desktop needs nothing installed, and answers one line of JSON.
   */
  async meet(agentId, argv, { timeoutMs = 60000 } = {}) {
    const result = await runProcess(this.docker, this.execArgs(agentId, ["sh", "-c", MEET_LAUNCH, "cora-meet", ...argv.map(String)]), { input: MEET_SCRIPT, timeoutMs, maxBytes: 8 * 1024 * 1024 });
    if (result.code !== 0) throw new Error(lastLine(result.stderr, "il browser della riunione non risponde"));
    try {
      return JSON.parse(result.stdout.toString("utf8"));
    } catch {
      throw new Error("risposta illeggibile dal desktop");
    }
  }

  /** Writes session camera media (avatar or custom image/video) into the Meet seat container. */
  async meetWriteMedia(agentId, sessionId, kind, mime, bytes) {
    if (!/^ms_[a-f0-9]{12}$/.test(String(sessionId))) throw new Error("invalid Meet session id");
    if (!["avatar", "custom"].includes(kind)) throw new Error("invalid Meet media kind");
    if (!/^(image|video)\/[a-z0-9.+-]+$/i.test(String(mime || ""))) throw new Error("invalid Meet media mime");
    const data = Buffer.from(bytes);
    if (!data.length || data.length > 30 * 1024 * 1024) throw new Error("Meet media exceeds 30 MB");
    const script = `import json,os,pathlib,sys
sid,kind,mime=sys.argv[1],sys.argv[2],sys.argv[3]
root=pathlib.Path("/home/agent/.cora-meet/sessions")
root.mkdir(parents=True,exist_ok=True,mode=0o700)
base=root.resolve(strict=True)
target=(base/sid)
target.mkdir(parents=True,exist_ok=True,mode=0o700)
resolved=target.resolve(strict=True)
if not resolved.is_relative_to(base): sys.exit("invalid session path")
data=sys.stdin.buffer.read()
for name,payload in ((kind+".bin",data),(kind+".json",json.dumps({"mime":mime}).encode("utf-8"))):
  p=resolved/name
  if p.is_symlink(): sys.exit("symlink refused")
  tmp=resolved/(".tmp-"+os.urandom(6).hex())
  with open(tmp,"wb") as f: f.write(payload)
  os.replace(tmp,p)
print(len(data))`;
    const result = await runProcess(this.docker, this.execArgs(agentId, ["python3", "-c", script, String(sessionId), kind, String(mime)]), { input: data, timeoutMs: 60000, maxBytes: 4096 });
    if (result.code !== 0) throw new Error(lastLine(result.stderr, "impossibile copiare il media Meet sul desktop"));
    return { bytes: Number(result.stdout.toString("utf8").trim()) };
  }

  /** Opens a full-duplex binary bridge to a live Google Meet session running on the seat desktop. */
  meetBridge(agentId, sessionId) {
    if (!/^ms_[a-f0-9]{12}$/.test(String(sessionId))) throw new Error("invalid Meet session id");
    const child = spawn(this.docker, this.execArgs(agentId, ["node", "/home/agent/.cora-meet/seat.mjs", "bridge", String(sessionId)]), { stdio: ["pipe", "pipe", "pipe"] });
    return {
      child,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      close() {
        try { child.stdin.end(); } catch {}
        try { child.kill("SIGTERM"); } catch {}
      },
    };
  }

  async screenshot(agentId) {
    const result = await runProcess(this.docker, this.execArgs(agentId, ["import", "-silent", "-window", "root", "-quality", "70", "jpg:-"]), { timeoutMs: 30000 });
    if (result.code !== 0 || !result.stdout.length) throw new Error(`screenshot failed: ${result.stderr.trim().slice(0, 200) || "no output"}`);
    return result.stdout;
  }

  async readFile(agentId, path, maxBytes = 8 * 1024 * 1024) {
    const result = await runProcess(this.docker, this.execArgs(agentId, ["cat", "--", path]), { timeoutMs: 30000, maxBytes });
    if (result.code !== 0) throw new Error(result.stderr.trim().slice(0, 200) || `cannot read ${path}`);
    if (result.truncated) throw new Error(`file larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
    return result.stdout;
  }

  /** Saves bytes as a file on the agent's computer, inside /home/agent/work only, creating its folders; never through a symlink out of it. */
  async writeFile(agentId, path, bytes) {
    if (!String(path).startsWith("/home/agent/work/") || String(path).includes("\0")) throw new Error("save files inside /home/agent/work");
    const result = await runProcess(this.docker, this.execArgs(agentId, ["python3", "-c", `import os,pathlib,sys
root=pathlib.Path("/home/agent/work").resolve(strict=True)
path=pathlib.Path(sys.argv[1])
path.parent.mkdir(parents=True,exist_ok=True)
parent=path.parent.resolve(strict=True)
if not parent.is_relative_to(root) or path.is_symlink(): sys.exit("path must be inside /home/agent/work")
data=sys.stdin.buffer.read()
temporary=parent/(".incoming-"+os.urandom(6).hex())
with open(temporary,"wb") as file: file.write(data)
os.replace(temporary,parent/path.name)
print(len(data))`, String(path)]), { input: Buffer.from(bytes), timeoutMs: 60000 });
    if (result.code !== 0) throw new Error(result.stderr.trim().split("\n").at(-1)?.slice(0, 300) || `cannot write ${path}`);
    return { path, bytes: Number(result.stdout.toString("utf8").trim()) };
  }

  /**
   * What a push would send: `{kind, root, marker, files: [{path, size, sha256}], skipped, refused, tooMany}`.
   * The listing is only a claim: Cora checks every path and size itself.
   */
  async artifactManifest(agentId, path, { maxFiles = 5000 } = {}) {
    if (posix.normalize(String(path)).replace(/\/+$/, "") === "/home/agent/work") throw new Error("choose a file or a folder inside /home/agent/work, not the whole work folder");
    if (!String(path).startsWith("/home/agent/work/")) throw new Error("push a file or a folder inside /home/agent/work");
    const result = await runProcess(this.docker, this.execArgs(agentId, ["python3", "-c", MANIFEST_SCRIPT, String(path), String(maxFiles)]), { timeoutMs: 300000, maxBytes: 16 * 1024 * 1024 });
    if (result.code !== 0 || result.truncated) throw new Error(result.truncated ? "the file list is too long" : lastLine(result.stderr, "cannot list the files"));
    const lines = result.stdout.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const head = lines.shift();
    if (!head?.kind) throw new Error("cannot list the files");
    const manifest = { kind: head.kind, root: String(head.root || ""), marker: head.marker || null, files: [], skipped: [], refused: [], tooMany: false };
    for (const line of lines) {
      if (line.limit) manifest.tooMany = true;
      else if (line.skip !== undefined) manifest.skipped.push({ path: String(line.skip), why: String(line.why || "") });
      else if (line.refuse !== undefined) manifest.refused.push({ path: String(line.refuse), why: String(line.why || "") });
      else manifest.files.push({ path: String(line.p), size: Number(line.s), sha256: String(line.h) });
    }
    return manifest;
  }

  /**
   * Streams the listed files out of the desktop: `open(index)` returns a writer
   * `{write(chunk), end()}` for each file in turn. A file that changed since the
   * listing, or a writer that refuses, stops the transfer.
   */
  async artifactStore(agentId, root, files) {
    const result = await runProcess(this.docker, this.execArgs(agentId, ["python3", "-c", STORE_ARTIFACT_SCRIPT, String(root)]), {
      input: Buffer.from(JSON.stringify(files.map((file) => [file.path, file.size, file.sha256]))), timeoutMs: 300000, maxBytes: 65536,
    });
    if (result.code !== 0 || result.truncated) throw new Error("the desktop could not retain the artifact files");
  }

  artifactStream(agentId, sha, range = null) {
    if (!/^ag_[a-f0-9]{12}$/.test(agentId) || !/^[a-f0-9]{64}$/.test(sha)) throw new Error("invalid desktop object");
    const args = this.execArgs(agentId, ["python3", "-c", READ_ARTIFACT_SCRIPT, sha, String(range?.start ?? 0), String(range?.end ?? -1)]);
    const docker = this.docker;
    return Readable.from((async function* () {
      const child = spawn(docker, args, { stdio: ["ignore", "pipe", "pipe"] });
      let error = null;
      child.stderr.resume();
      const exited = new Promise((resolve) => {
        child.once("error", () => { error = new Error("desktop artifact is unavailable"); resolve(-1); });
        child.once("close", resolve);
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
      try {
        for await (const chunk of child.stdout) yield chunk;
        if (await exited !== 0 || error) throw error || new Error("desktop artifact is unavailable or changed");
      } finally {
        clearTimeout(timer);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    })());
  }

  async artifactRead(agentId, sha, max) {
    if (!/^ag_[a-f0-9]{12}$/.test(agentId) || !/^[a-f0-9]{64}$/.test(sha) || !Number.isSafeInteger(max) || max < 0 || max > 2 * 1024 * 1024) throw new Error("invalid desktop object read");
    const result = await runProcess(this.docker, this.execArgs(agentId, ["python3", "-c", READ_ARTIFACT_SCRIPT, sha, "0", "-1", String(max)]), { timeoutMs: 20000, maxBytes: max });
    if (result.code === 3) return null;
    if (result.code !== 0 || result.truncated) throw new Error("desktop artifact is unavailable or changed");
    return result.stdout;
  }

  async artifactSend(agentId, root, files, open) {
    let index = -1;
    let left = 0;
    let header = Buffer.alloc(0);
    let writer = null;
    const total = files.reduce((sum, file) => sum + file.size, 0);
    const onData = (chunk) => {
      let offset = 0;
      while (offset < chunk.length) {
        if (!writer) {
          const need = 8 - header.length;
          header = Buffer.concat([header, chunk.subarray(offset, offset + need)]);
          offset += Math.min(need, chunk.length - offset);
          if (header.length < 8) return;
          index += 1;
          left = Number(header.readBigUInt64BE(0));
          header = Buffer.alloc(0);
          if (index >= files.length || left !== files[index].size) throw new Error("the desktop sent an unexpected file");
          writer = open(index);
          if (!left) {
            writer.end();
            writer = null;
          }
          continue;
        }
        const piece = chunk.subarray(offset, offset + left);
        writer.write(piece);
        offset += piece.length;
        left -= piece.length;
        if (!left) {
          writer.end();
          writer = null;
        }
      }
    };
    const result = await streamProcess(this.docker, this.execArgs(agentId, ["python3", "-c", SEND_SCRIPT, String(root)]), {
      input: Buffer.from(JSON.stringify(files.map((file) => [file.path, file.size, file.sha256]))), onData,
      timeoutMs: 120000 + Math.ceil(total / (2 * 1024 * 1024)) * 1000, idleMs: 120000,
    });
    if (result.error) throw result.error;
    if (result.code !== 0) throw new Error(result.stopped && result.stopped !== "refused" ? `the transfer ${result.stopped}` : lastLine(result.stderr, "the transfer failed"));
    if (index !== files.length - 1 || writer) throw new Error("the transfer ended early");
  }

  /** Writes files (`[{path, size, read(): AsyncIterable<Buffer>}]`) into /home/agent/work/artifacts/<dest>. */
  async artifactCheckout(agentId, dest, files, { marker, overwrite = false } = {}) {
    if (!/^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/.test(dest)) throw new Error("invalid destination");
    async function* frames() {
      yield Buffer.from(`${JSON.stringify({ dest, overwrite, marker, files: files.map((file) => [file.path, file.size]) })}\n`);
      for (const file of files) {
        const size = Buffer.alloc(8);
        size.writeBigUInt64BE(BigInt(file.size));
        yield size;
        for await (const chunk of file.read()) yield chunk;
      }
    }
    let output = "";
    const total = files.reduce((sum, file) => sum + file.size, 0);
    const result = await streamProcess(this.docker, this.execArgs(agentId, ["python3", "-c", CHECKOUT_SCRIPT]), {
      input: frames(), onData: (chunk) => { output += chunk.toString("utf8"); }, timeoutMs: 120000 + Math.ceil(total / (2 * 1024 * 1024)) * 1000,
    });
    if (result.error) throw result.error;
    if (result.code !== 0) throw new Error(lastLine(result.stderr, "the pull failed"));
    return JSON.parse(output.trim().split("\n").at(-1));
  }

  /** Advances an existing .cora-artifact.json marker in a pulled folder after a clean push. */
  async artifactMark(agentId, root, marker) {
    if (!root) return;
    const result = await runProcess(this.docker, this.execArgs(agentId, ["python3", "-c", MARK_SCRIPT, String(root)]), {
      input: Buffer.from(JSON.stringify(marker)), timeoutMs: 20000, maxBytes: 4096,
    });
    if (result.code !== 0) throw new Error(lastLine(result.stderr, "cannot update artifact marker"));
  }

  /**
   * Puts a value into the hush on an agent's desktop under a name: sealed to that
   * hush's own box key and opened straight into its vault, from stdin to stdin. The
   * value is never an argument, never printed, never a file left behind.
   */
  async importSecret(agentId, name, value) {
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) throw new Error("invalid secret name");
    const script = [
      "set -e",
      'command -v hush >/dev/null 2>&1 || { echo "hush is not installed on this computer" >&2; exit 3; }',
      'H="${HUSH_HOME:-$HOME/.hush}"',
      '[ -f "$H/identity" ] || hush --home "$H" init </dev/null >/dev/null',
      '[ -f "$H/box.pub" ] || hush --home "$H" box init </dev/null >/dev/null',
      'hush --home "$H" box seal --to self --uses 1 --pubkey-file "$H/box.pub" | hush --home "$H" box open "$1" >/dev/null',
    ].join("\n");
    const result = await runProcess(this.docker, this.execArgs(agentId, ["bash", "-c", script, "cora-secret", name]), { input: Buffer.from(value), timeoutMs: 60000, maxBytes: 64 * 1024 });
    if (result.code !== 0) throw new Error(lastLine(result.stderr, "hush did not take the secret"));
  }

  async shareFile(sourceId, recipientId, path) {
    if (![sourceId, recipientId].every((id) => /^ag_[a-f0-9]{12}$/.test(id)) || sourceId === recipientId) throw new Error("invalid file recipient");
    if (!String(path).startsWith("/home/agent/work/") || !posix.normalize(path).startsWith("/home/agent/work/")) throw new Error("only files in /home/agent/work can be shared");
    const maxBytes = 8 * 1024 * 1024;
    const read = await runProcess(this.docker, this.execArgs(sourceId, ["python3", "-c", `import pathlib,sys
root=pathlib.Path('/home/agent/work')
if root.is_symlink(): sys.exit('work directory must not be a symlink')
root=root.resolve(strict=True)
path=pathlib.Path(sys.argv[1]).resolve(strict=True)
if not path.is_relative_to(root) or not path.is_file(): sys.exit('source must be a regular file within /home/agent/work')
with path.open('rb') as file: data=file.read(8*1024*1024+1)
if len(data)>8*1024*1024: sys.exit('file larger than 8 MB')
sys.stdout.buffer.write(data)`, path]), { timeoutMs: 30000, maxBytes });
    if (read.code !== 0 || read.truncated) throw new Error(read.stderr.trim().split("\n").at(-1).slice(0, 300) || "cannot read shared file");
    const digest = createHash("sha256").update(read.stdout).digest("hex");
    const original = posix.basename(path).replace(/[^\w.-]/g, "_").slice(-100) || "file";
    const extension = posix.extname(original);
    const name = `${original.slice(0, original.length - extension.length)}-${digest.slice(0, 12)}${extension}`;
    const write = await runProcess(this.docker, this.execArgs(recipientId, ["python3", "-c", `import hashlib,json,os,secrets,sys
data=sys.stdin.buffer.read(8*1024*1024+1)
digest=hashlib.sha256(data).hexdigest()
if len(data)>8*1024*1024 or digest!=sys.argv[3]: sys.exit('shared file checksum mismatch')
directory=os.open('/home/agent',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
temporary='.incoming-'+secrets.token_hex(12)
try:
 for part in ('work','shared',sys.argv[1]):
  try: os.mkdir(part,0o700,dir_fd=directory)
  except FileExistsError: pass
  child=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=directory)
  os.close(directory)
  directory=child
 with os.fdopen(os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=directory),'wb') as file:
  file.write(data)
  file.flush()
  os.fsync(file.fileno())
 try: os.link(temporary,sys.argv[2],src_dir_fd=directory,dst_dir_fd=directory,follow_symlinks=False)
 except FileExistsError: pass
 with os.fdopen(os.open(sys.argv[2],os.O_RDONLY|os.O_NOFOLLOW,dir_fd=directory),'rb') as file: received=file.read(8*1024*1024+1)
 if received!=data: sys.exit('destination already exists with different contents; left unchanged')
 print(json.dumps({'path':'/home/agent/work/shared/'+sys.argv[1]+'/'+sys.argv[2],'sha256':digest,'bytes':len(received)}))
finally:
 try: os.unlink(temporary,dir_fd=directory)
 except FileNotFoundError: pass
 os.close(directory)`, sourceId, name, digest]), { input: read.stdout, timeoutMs: 30000 });
    if (write.code !== 0) throw new Error(write.stderr.trim().split("\n").at(-1).slice(0, 300) || "file delivery failed");
    const receipt = JSON.parse(write.stdout.toString("utf8"));
    if (receipt.sha256 !== digest || receipt.bytes !== read.stdout.length) throw new Error("file delivery checksum mismatch");
    return receipt;
  }
}
