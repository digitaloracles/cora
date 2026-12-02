import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UPDATE_MODES, newerVersion, readJsonFile, readVersion, removeFile, updatePaths, updatePolicy, writeJsonFile } from "./server-update-state.js";

const codeRoot = fileURLToPath(new URL("../", import.meta.url));

class UpdateError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class ServerUpdates {
  constructor({ home, root = codeRoot }) {
    this.paths = updatePaths(home);
    this.root = root;
    this.current = readVersion(root);
  }

  installation() {
    return readJsonFile(this.paths.installation);
  }

  probation() {
    if (!this.current.commit) return false;
    const test = readJsonFile(this.paths.transaction);
    return test?.phase === "testing" && test.release?.commit === this.current.commit;
  }

  manualRestart() {
    const transaction = readJsonFile(this.paths.transaction);
    if (!transaction?.manual || transaction.phase === "preparing") return false;
    return Boolean(this.current.commit &&
      [transaction.release?.commit, transaction.previous?.commit].includes(this.current.commit));
  }

  refreshRunner() {
    const installation = this.installation();
    if (!this.current.commit || !installation || resolve(installation.root) !== resolve(this.root)) return;
    const runner = join(dirname(this.paths.installation), "runner");
    const worker = "server-update-worker.js";
    const entry = join(runner, worker);
    const existing = lstatSync(entry, { throwIfNoEntry: false });
    if (!existing) return;
    const release = join(runner, "releases", this.current.commit);
    const target = relative(runner, join(release, worker));
    if (existing.isSymbolicLink() && readlinkSync(entry) === target) return;

    mkdirSync(release, { recursive: true, mode: 0o700 });
    for (const file of [worker, "server-update-state.js"]) {
      copyFileSync(join(this.root, "src", file), join(release, file));
    }
    const temp = entry + "." + randomUUID();
    try {
      symlinkSync(target, temp);
      renameSync(temp, entry);
    } finally {
      removeFile(temp);
    }
  }

  available() {
    const latest = readJsonFile(this.paths.status)?.latest;
    return Boolean(latest && newerVersion(latest.version, this.current.version));
  }

  view(build) {
    const installation = this.installation();
    const status = readJsonFile(this.paths.status);
    const latest = status?.latest;
    const mode = installation ? updatePolicy(this.paths, installation) : null;
    return {
      current: { ...this.current, build },
      enabled: Boolean(installation),
      mode,
      timezone: installation?.timezone || null,
      available: Boolean(latest && newerVersion(latest.version, this.current.version)),
      latest: latest ? { version: latest.version, commit: latest.commit, notes: latest.notes, url: latest.url } : null,
      pending: readJsonFile(this.paths.transaction) ? "install" : readJsonFile(this.paths.request)?.action || null,
      checkedAt: status?.checkedAt || null,
      checkFailed: status?.checkFailed === true,
      result: status?.result || null,
    };
  }

  requireReady() {
    const installation = this.installation();
    if (!installation) throw new UpdateError(409, "Gli aggiornamenti dal pannello non sono configurati su questo server.");
    if (this.view().pending) throw new UpdateError(409, "C’è già un aggiornamento o una verifica in corso.");
    return installation;
  }

  setMode(mode) {
    const installation = this.requireReady();
    if (!UPDATE_MODES.includes(mode)) throw new UpdateError(400, "Modalità di aggiornamento non valida.");
    writeJsonFile(this.paths.policy, { mode });
    // The existing updater reads this file on each tick, including after an in-panel upgrade.
    if (Object.hasOwn(installation, "lockedMode")) {
      delete installation.lockedMode;
      writeJsonFile(this.paths.installation, installation);
    }
  }

  request(action, body) {
    this.requireReady();
    const request = { id: randomUUID(), action };
    if (action === "install") {
      const { latest, available } = this.view();
      if (!available || body.version !== latest.version || body.commit !== latest.commit) {
        throw new UpdateError(409, "La release è cambiata. Verifica gli aggiornamenti e riprova.");
      }
      Object.assign(request, { version: latest.version, commit: latest.commit });
    }
    try { writeJsonFile(this.paths.request, request, { exclusive: true }); }
    catch (error) {
      if (error.code === "EEXIST") throw new UpdateError(409, "C’è già un aggiornamento o una verifica in corso.");
      throw error;
    }
  }

  recordResult(store, log) {
    const result = readJsonFile(this.paths.status)?.result;
    if (!result || readJsonFile(this.paths.transaction) || result.id === store.value("lastServerUpdateActivity")) return;
    const version = "v" + result.version;
    const text = {
      installed: "Aggiornamento server: installata " + version,
      "rolled-back": "Aggiornamento server: " + version + " non è partita; ripristinata v" + result.restored,
      failed: "Aggiornamento server: installazione di " + version + " non riuscita",
      "release-changed": "Aggiornamento server: " + version + " è cambiata prima dell’installazione",
    }[result.outcome];
    if (!text) return;
    store.tx(() => {
      log({ type: result.outcome === "installed" ? "settings" : "error", text });
      store.setValue("lastServerUpdateActivity", result.id);
    });
  }
}
