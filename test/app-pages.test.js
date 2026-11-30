import assert from "node:assert/strict";
import { test } from "node:test";
import { executeTool } from "../src/tools.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

async function connect(f, actor, name) {
  const pairing = await f.request(actor, "/api/app/pairings", { method: "POST", body: {} });
  assert.equal(pairing.status, 201, JSON.stringify(pairing.data));
  const code = new URL(pairing.data.link).searchParams.get("code");
  const response = await fetch(f.base + "/app/v1/session", { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ code, name, platform: "macOS 27" }) });
  return (await response.json()).token;
}

function stream(base, token, headers = {}) {
  const controller = new AbortController(), events = [];
  const ready = fetch(base + "/app/v1/events", { headers: { Authorization: `Bearer ${token}`, ...headers }, signal: controller.signal }).then((response) => {
    assert.equal(response.status, 200);
    const decoder = new TextDecoder(); let buffer = "";
    (async () => {
      try {
        for await (const chunk of response.body) {
          buffer += decoder.decode(chunk, { stream: true });
          let index;
          while ((index = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, index); buffer = buffer.slice(index + 2);
            const data = block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
            if (data) events.push(JSON.parse(data));
          }
        }
      } catch {}
    })();
  });
  const until = async (check, what) => {
    for (let i = 0; i < 150; i++) { const found = events.find(check); if (found) return found; await new Promise((resolve) => setTimeout(resolve, 20)); }
    throw new Error(`missing event: ${what}`);
  };
  return { ready, events, until, close: () => controller.abort() };
}

const answer = (base, token, id, body) => fetch(`${base}/app/v1/pages/${id}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify(body) });

test("an agent drives the pages beside the panel in the owner's Cora app, through its event stream, only on the owner's word", async (t) => {
  const f = await knowledgeWorld(); t.after(f.close);
  const agent = f.app.store.createAgent({ name: "Gino", brainOwnerId: f.alice.user.id, tools: false, enabled: true, color: "#2e9d5a" });
  const ctx = { agent, store: f.app.store, appPages: f.app.appPages, channelId: "chan-1", requester: { kind: "owner", id: f.alice.user.id, name: "alice" } };

  const none = await executeTool({ name: "app_browser", args: { action: "tabs" } }, ctx);
  assert.match(none.text, /^error: no Cora app is open/, "without an app that shows pages there is nobody to drive");

  const plainToken = await connect(f, f.alice, "iPhone");
  const plain = stream(f.base, plainToken); t.after(plain.close); await plain.ready;
  await plain.until((event) => event.type === "hello", "hello");
  assert.match((await executeTool({ name: "app_browser", args: { action: "tabs" } }, ctx)).text, /^error: no Cora app is open/, "an app that did not offer pages gets no commands");

  const macToken = await connect(f, f.alice, "MacBook");
  const mac = stream(f.base, macToken, { "X-Cora-Pages": "1" }); t.after(mac.close); await mac.ready;
  await mac.until((event) => event.type === "hello", "hello");

  const call = executeTool({ name: "app_browser", args: { action: "click", tab: 2, ref: 7 } }, ctx);
  const command = await mac.until((event) => event.type === "page-command", "page-command");
  assert.equal(command.action, "click");
  assert.deepEqual(command.args, { tab: 2, ref: 7 });
  assert.deepEqual(command.agent, { id: agent.id, name: "Gino", color: "#2e9d5a" }, "the app draws the cursor in the agent's color with its name");
  assert.ok(!plain.events.some((event) => event.type === "page-command"), "the other device never sees it");

  assert.equal((await answer(f.base, plainToken, command.id, { result: "forged" })).status, 404, "only the device the command went to answers it");
  assert.equal((await answer(f.base, macToken, command.id, { result: { clicked: "Accedi", tab: 2 } })).status, 200);
  assert.deepEqual(JSON.parse((await call).text), { clicked: "Accedi", tab: 2 });
  assert.equal((await answer(f.base, macToken, command.id, { result: "again" })).status, 404, "a command is answered once");

  const failing = executeTool({ name: "app_browser", args: { action: "read", tab: 9 } }, ctx);
  const second = await mac.until((event) => event.type === "page-command" && event.id !== command.id, "second command");
  await answer(f.base, macToken, second.id, { error: "no tab 9: there are 2" });
  assert.equal((await failing).text, "error: no tab 9: there are 2");

  const shot = executeTool({ name: "app_browser", args: { action: "snapshot" } }, ctx);
  const third = await mac.until((event) => event.type === "page-command" && event.action === "snapshot", "snapshot command");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
  await answer(f.base, macToken, third.id, { result: { tab: 1, title: "Desktop di Gino", url: "http://127.0.0.1:4370/box/ag_1/vnc.html", width: 1280, height: 800, png } });
  const seen = await shot;
  assert.equal(seen.text, "Tab 1 as it looks now (1280x800): Desktop di Gino http://127.0.0.1:4370/box/ag_1/vnc.html");
  assert.equal(seen.image, png, "the agent sees the page as a picture");

  assert.match((await executeTool({ name: "app_browser", args: { action: "format_disk" } }, ctx)).text, /^error: unknown action format_disk/);
  const stranger = await executeTool({ name: "app_browser", args: { action: "tabs" } }, { ...ctx, requester: { kind: "human", id: "x", name: "someone" } });
  assert.equal(stranger.text, "error: you drive the owner's pages only when the owner asks you in this conversation");
  assert.equal((await fetch(`${f.base}/app/v1/pages/pc_0123456789abcdef`, { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: "{}" })).status, 401, "answers need the device token");
});
