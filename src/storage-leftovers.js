import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { removeTree } from "./remove-tree.js";

const DAY = 86400000;
const nightly = /^(?:cora-\d{4}-\d{2}-\d{2}\.db(?:-wal|-shm|-journal)?|brain-\d{4}-\d{2}-\d{2}\.json)$/;
const runFolder = /^(?:grok|gemini|kimi|qwen|mistral|pi)-[0-9a-f]{12}$/;
const runFile = /^(?:mcp|codex|muse|dsh|hermes-usage)-[0-9a-f]{12}\.(?:json|txt|md|yml)$/;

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

/**
 * Release backups (everything in the backup folder that is not a nightly copy) older than
 * `backupDays`, and CLI run folders and files left behind by turns that never reached their
 * own cleanup, older than `runDays`. Age is the newest change anywhere inside the entry.
 */
export function sweepLeftovers({ backups, cliWork, backupDays = 3, runDays = 1, now = Date.now(), preview = false }) {
  if (!Number.isInteger(backupDays) || backupDays < 1 || backupDays > 90) throw new Error("Invalid release backup retention");
  const release = entries(backups, name => !nightly.test(name));
  const run = name => runFolder.test(name) || runFile.test(name);
  const runs = [...entries(cliWork, run), ...entries(cliWork, name => /^sub_[0-9a-f]+$/.test(name))
    .filter(path => !lstatSync(path).isSymbolicLink() && lstatSync(path).isDirectory())
    .flatMap(sub => entries(sub, run))];
  return {
    backups: sweep(release, now - backupDays * DAY, preview),
    runs: sweep(runs, now - runDays * DAY, preview),
    preview
  };
}
