#!/bin/sh
# Run as the user running Cora, after deploying a compatible server.
set -eu
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
ROOT=${CORA_INSTALL_ROOT:-"$HOME/Services/cora"}
DATA=${CORA_HOME:-"$HOME/.cora"}
NODE=${CORA_NODE:-$(command -v node)}
PORT=${PORT:-4370}
TIMEZONE=${CORA_TZ:-Europe/Rome}
UNIT=${CORA_SERVER_SERVICE:-cora.service}
BOX_IMAGE=${CORA_BOX_IMAGE:-cora-box:latest}

case "$ROOT:$DATA:$NODE" in *[!a-zA-Z0-9._:/-]*) echo "Updater paths must contain simple absolute path components" >&2; exit 1 ;; esac
for path in "$ROOT" "$DATA" "$NODE"; do case "$path" in /*) ;; *) exit 1 ;; esac; done
case "$DATA/" in "$ROOT/"*) echo "Keep Cora data outside its release directory" >&2; exit 1 ;; esac
case "$UNIT" in *[!a-zA-Z0-9_.@-]*) exit 1 ;; *.service) ;; *) exit 1 ;; esac
if [ -L "$ROOT" ] || [ -e "$ROOT/.git" ] || [ ! -f "$ROOT/package.json" ] || [ ! -x "$NODE" ]; then
  echo "Install the updater next to a deployed Cora server with Node 22.13 or later" >&2
  exit 1
fi
STATE="$DATA/server-updates"
RUNNER="$STATE/runner"
umask 077
mkdir -p "$RUNNER"
export PATH="$(dirname "$NODE"):$PATH"
"$NODE" --disable-warning=ExperimentalWarning -e '
  const fs = require("node:fs");
  const [file, previous, root, port, timezone, unit, boxImage] = process.argv.slice(1);
  if (!Number.isInteger(+port) || +port < 1 || +port > 65535) throw new Error("Invalid port");
  new Intl.DateTimeFormat("en", { timeZone: timezone });
  const installation = { root, port: +port, timezone, unit, boxImage };
  try {
    if (JSON.parse(fs.readFileSync(previous, "utf8"))?.lockedMode === "notify") installation.lockedMode = "notify";
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temp = file + "." + process.pid;
  fs.writeFileSync(temp, JSON.stringify(installation) + "\n", { flag: "wx" });
  fs.renameSync(temp, file);
' "$STATE/installation.pending.json" "$STATE/installation.json" "$ROOT" "$PORT" "$TIMEZONE" "$UNIT" "$BOX_IMAGE"
cp "$ROOT/src/server-update-state.js" "$RUNNER/server-update-state.js"
cp "$ROOT/src/server-update-worker.js" "$RUNNER/server-update-worker.pending-$$.js"
mv -f "$RUNNER/server-update-worker.pending-$$.js" "$RUNNER/server-update-worker.js"
cat > "$RUNNER/package.json" <<'JSON'
{"type":"module"}
JSON
cat > "$RUNNER/run.sh" <<SCRIPT
#!/bin/sh
set -eu
export PATH="$PATH"
exec "$NODE" --disable-warning=ExperimentalWarning "$RUNNER/server-update-worker.js" "$DATA"
SCRIPT
case "$(uname -s)" in
  Linux)
    UNITS="$HOME/.config/systemd/user"
    mkdir -p "$UNITS"
    cat > "$UNITS/cora-server-updater.service" <<UNIT_FILE
[Unit]
Description=Cora server release updater
[Service]
Type=oneshot
ExecStart=/bin/sh $RUNNER/run.sh
TimeoutStartSec=20min
UNIT_FILE
    cat > "$UNITS/cora-server-updater.timer" <<'TIMER'
[Unit]
Description=Check for Cora server update requests
[Timer]
OnBootSec=10s
OnUnitInactiveSec=30s
AccuracySec=5s
[Install]
WantedBy=timers.target
TIMER
    systemctl --user daemon-reload
    systemctl --user enable --now cora-server-updater.timer
    ;;
  Darwin)
    mkdir -p "$HOME/Library/LaunchAgents"
    PLIST="$HOME/Library/LaunchAgents/org.turinglabs.cora.updater.plist"
    cat > "$PLIST" <<PLIST_FILE
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>org.turinglabs.cora.updater</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$RUNNER/run.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>30</integer>
  <key>StandardErrorPath</key><string>$STATE/worker.log</string>
</dict></plist>
PLIST_FILE
    DOMAIN="gui/$(id -u)"
    launchctl bootout "$DOMAIN/org.turinglabs.cora.updater" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    ;;
  *) exit 1 ;;
esac
mv -f "$STATE/installation.pending.json" "$STATE/installation.json"
