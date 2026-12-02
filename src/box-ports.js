import net from "node:net";
import { spawn } from "node:child_process";

const RELAY = `import os, socket, sys, threading
s = socket.create_connection(("localhost", int(sys.argv[1])), 5)
s.settimeout(None)
def up():
    while True:
        data = os.read(0, 65536)
        if not data:
            break
        s.sendall(data)
    try:
        s.shutdown(socket.SHUT_WR)
    except OSError:
        pass
threading.Thread(target=up, daemon=True).start()
out = sys.stdout.buffer
while True:
    data = s.recv(65536)
    if not data:
        break
    out.write(data)
    out.flush()
`;
const PROBE = `import socket, sys
socket.create_connection(("localhost", int(sys.argv[1])), 3).close()`;

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "0.0.0.0", "[::1]", "::1"]);

/**
 * A port of an agent's desktop, opened on this computer: the Cora app beside the panel runs here (a space on
 * this Mac), so an agent's 127.0.0.1:<port> reaches the person as 127.0.0.1:<another port> on the same loopback,
 * one docker exec per connection. Like the desktop's own screen, it answers on the loopback only.
 */
export class BoxPorts {
  constructor({ boxes, idleMs = 30 * 60 * 1000, log = () => {} } = {}) {
    this.boxes = boxes;
    this.idleMs = idleMs;
    this.log = log;
    this.open = new Map();
  }

  /** Whether something answers on that port inside the agent's desktop. */
  async listening(agentId, port) {
    const child = spawn(this.boxes.docker, ["exec", this.boxes.name(agentId), "python3", "-c", PROBE, String(port)], { stdio: "ignore" });
    return new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(false); }, 8000);
      child.on("error", () => { clearTimeout(timer); resolve(false); });
      child.on("close", (code) => { clearTimeout(timer); resolve(code === 0); });
    });
  }

  /** The loopback port of this computer that leads to `port` of the agent's desktop. */
  async forward(agentId, port) {
    const key = `${agentId}:${port}`;
    const found = this.open.get(key);
    if (found) { found.touch(); return found.port; }
    const sockets = new Set();
    let timer = null;
    const server = net.createServer((socket) => {
      entry.touch();
      sockets.add(socket);
      const child = spawn(this.boxes.docker, ["exec", "-i", this.boxes.name(agentId), "python3", "-u", "-c", RELAY, String(port)], { stdio: ["pipe", "pipe", "ignore"] });
      socket.pipe(child.stdin).on("error", () => {});
      child.stdout.pipe(socket).on("error", () => {});
      const end = () => { sockets.delete(socket); socket.destroy(); child.kill("SIGKILL"); entry.touch(); };
      socket.on("close", end);
      socket.on("error", end);
      child.on("close", () => socket.end());
      child.on("error", end);
    });
    const entry = {
      port: 0,
      touch: () => {
        clearTimeout(timer);
        timer = setTimeout(() => { if (!sockets.size) this.close(key); else entry.touch(); }, this.idleMs);
        timer.unref?.();
      },
      close: () => { clearTimeout(timer); server.close(); for (const socket of sockets) socket.destroy(); },
    };
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    entry.port = server.address().port;
    this.open.set(key, entry);
    entry.touch();
    this.log({ type: "box-port", text: `${agentId} ${port} → 127.0.0.1:${entry.port}` });
    return entry.port;
  }

  close(key) {
    const entry = this.open.get(key);
    if (!entry) return;
    this.open.delete(key);
    entry.close();
  }

  closeAll() { for (const key of [...this.open.keys()]) this.close(key); }
}
