import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Removes a folder whole, even when a CLI left read-only folders in it (Mistral Vibe's plugin
 * cache): each folder is made writable before the removal. Links are removed as links, never followed.
 */
export function removeTree(path) {
  const open = (folder) => {
    try { chmodSync(folder, 0o700); } catch { return; }
    let entries = [];
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) if (entry.isDirectory()) open(join(folder, entry.name));
  };
  try {
    if (lstatSync(path).isDirectory()) open(path);
  } catch { return; }
  rmSync(path, { recursive: true, force: true });
}
