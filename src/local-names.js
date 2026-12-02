import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Names on this Mac alone for the links of a space that runs here: <label>.cora.local,
 * registered with mDNS on the loopback only (dns-sd -lo -P), so nothing leaves the
 * machine and no root is needed. Where dns-sd is missing, <label>.localhost: every
 * resolver sends it to this machine.
 */
export class LocalNames {
  constructor({ domain = "cora.local", port, bin = "/usr/bin/dns-sd", platform = process.platform, log = () => {}, run = spawn } = {}) {
    this.domain = String(domain || "cora.local").toLowerCase().replace(/^\.+|\.+$/g, "");
    this.port = Number(port) || 4370;
    this.bin = bin;
    this.run = run;
    this.log = log;
    this.mdns = platform === "darwin" && this.domain.endsWith(".local") && existsSync(bin);
    this.children = new Map();
    this.stopped = false;
    this.exit = () => this.close();
    process.once("exit", this.exit);
  }

  /** The host a label answers on here. */
  host(label) {
    return this.mdns ? `${label}.${this.domain}` : `${label}.localhost`;
  }

  /** The label a Host header names here, or "". */
  label(hostHeader) {
    const host = String(hostHeader || "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
    for (const suffix of [`.${this.domain}`, ".localhost"]) {
      if (host.endsWith(suffix)) {
        const label = host.slice(0, -suffix.length);
        return LABEL.test(label) ? label : "";
      }
    }
    return "";
  }

  /** Keeps exactly these labels registered. */
  sync(labels) {
    if (!this.mdns || this.stopped) return;
    const wanted = new Set([...labels].filter((label) => LABEL.test(label)));
    for (const [label, child] of this.children) {
      if (!wanted.has(label)) {
        this.children.delete(label);
        child.kill();
      }
    }
    for (const label of wanted) if (!this.children.has(label)) this.register(label);
  }

  register(label) {
    const child = this.run(this.bin, ["-lo", "-P", `Cora ${label}`, "_http._tcp", "local", String(this.port), this.host(label), "127.0.0.1"], { stdio: "ignore" });
    this.children.set(label, child);
    child.on("error", (error) => this.log({ type: "warning", text: `nome locale ${this.host(label)}: ${error.message}` }));
    child.on("exit", () => {
      if (this.children.get(label) !== child || this.stopped) return;
      this.children.delete(label);
      setTimeout(() => { if (!this.stopped && !this.children.has(label)) this.register(label); }, 5000).unref?.();
    });
  }

  close() {
    this.stopped = true;
    for (const child of this.children.values()) child.kill();
    this.children.clear();
    process.removeListener("exit", this.exit);
  }
}
