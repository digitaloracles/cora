import { existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { removeTree } from "./remove-tree.js";

const DAY = 86400000;
const nightly = /^(?:cora-\d{4}-\d{2}-\d{2}\.db(?:-wal|-shm|-journal)?|brain-\d{4}-\d{2}-\d{2}\.json)$/;
const runFolder = /^(?:grok|gemini|kimi|qwen|mistral|pi)-[0-9a-f]{12}$/;
const runFile = /^(?:mcp|codex|muse|dsh|hermes-usage)-[0-9a-f]{12}\.(?:json|txt|md|yml)$/;
const sqliteCompanion = ["-wal", "-shm", "-journal"];
// Database copies left by hand in the data root before a migration or a release: cora.db.bak-<tag>, cora.db.before-<what>.
const strayCopy = /^cora\.db\.(?:bak|before)(?:[-_.][\w.-]*)?$/;
const liveDatabase = new Set(["cora.db", ...sqliteCompanion.map(suffix => "cora.db" + suffix)]);

// Size and newest change of a tree, without following links.
function measure(path) {
  const stat = lstatSync(path);
  let bytes = stat.blocks * 512;
  let newest = stat.mtimeMs;
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) {
      const child = measure(join(path, name));
      bytes += child.bytes;
      newest = Math.max(newest, child.newest);
    }
  }
  return { bytes, newest };
}

function sweep(candidates, cutoff, preview) {
  const report = { entries: 0, bytes: 0 };
  for (const path of candidates) {
    let size;
    try { size = measure(path); } catch { continue; }
    if (size.newest >= cutoff) continue;
    if (!preview) removeTree(path);
    report.entries += 1;
    report.bytes += size.bytes;
  }
  return report;
}

function entries(folder, keep) {
  if (!existsSync(folder) || !lstatSync(folder).isDirectory()) return [];
  return readdirSync(folder).filter(keep).map(name => join(folder, name));
}

// A database copy made before a release: a `.db` file, or a folder holding one.
function databaseCopy(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isFile()) return path.endsWith(".db");
    return stat.isDirectory() && readdirSync(path).some(name => name.endsWith(".db"));
  } catch { return false; }
}

// Stray copies in the data root: regular files only, never the live database or its companions.
function strayCopies(home) {
  return entries(home, name => strayCopy.test(name) && !liveDatabase.has(name)).filter(path => {
    try { return lstatSync(path).isFile(); } catch { return false; }
  });
}

/**
 * Release backups (everything in the backup folder that is not a nightly copy) older than
 * `backupDays`, every database copy made before a release beyond the newest `backupCopies`
 * (with its SQLite companions), and CLI run folders and files left behind by turns that never
 * reached their own cleanup, older than `runDays`. Age is the newest change anywhere inside the entry.
 * With `home`, the database copies left in the data root (`cora.db.bak-*`, `cora.db.before-*`)
 * count as release copies too; the live `cora.db` and its `-wal`, `-shm` and `-journal` are never touched.
 * `databases` names every database copy the sweep removes (or would remove, in a preview).
 */
export function sweepLeftovers({ backups, cliWork, home = null, backupDays = 3, backupCopies = 3, runDays = 1, now = Date.now(), preview = false }) {
  if (!Number.isInteger(backupDays) || backupDays < 1 || backupDays > 90) throw new Error("Invalid release backup retention");
  if (!Number.isInteger(backupCopies) || backupCopies < 1 || backupCopies > 90) throw new Error("Invalid release database copies");
  const all = entries(backups, name => !nightly.test(name));
  const stray = home ? strayCopies(home) : [];
  // A stray `-wal`, `-shm` or `-journal` goes with the copy it belongs to, when that copy is there too.
  const baseOf = path => { const suffix = sqliteCompanion.find(item => path.endsWith(item)); return suffix ? path.slice(0, -suffix.length) : null; };
  const strayBases = stray.filter(path => !stray.includes(baseOf(path)));
  const copies = [...all.filter(path => !sqliteCompanion.some(suffix => path.endsWith(".db" + suffix)) && databaseCopy(path)), ...strayBases]
    .map(path => { try { return { path, newest: measure(path).newest }; } catch { return null; } })
    .filter(Boolean).sort((a, b) => b.newest - a.newest);
  const withCompanions = path => [path, ...sqliteCompanion.map(suffix => path + suffix).filter(existsSync)];
  const extra = new Set(copies.slice(backupCopies).flatMap(({ path }) => withCompanions(path)));
  const release = [...all, ...stray].filter(path => !extra.has(path));
  const cutoff = now - backupDays * DAY;
  const databases = copies.filter(({ newest }, index) => index >= backupCopies || newest < cutoff)
    .map(({ path }) => ({ name: relative(home || dirname(backups), path), bytes: withCompanions(path).reduce((sum, item) => { try { return sum + measure(item).bytes; } catch { return sum; } }, 0) }));
  const run = name => runFolder.test(name) || runFile.test(name);
  const runs = [...entries(cliWork, run), ...entries(cliWork, name => /^sub_[0-9a-f]+$/.test(name))
    .filter(path => !lstatSync(path).isSymbolicLink() && lstatSync(path).isDirectory())
    .flatMap(sub => entries(sub, run))];
  const capped = sweep([...extra], Infinity, preview);
  const aged = sweep(release, cutoff, preview);
  return {
    backups: { entries: aged.entries + capped.entries, bytes: aged.bytes + capped.bytes, copies: Math.max(0, copies.length - backupCopies), databases },
    runs: sweep(runs, now - runDays * DAY, preview),
    preview
  };
}
