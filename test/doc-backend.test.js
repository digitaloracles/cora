import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Doc, systemOneUrl } from "../src/doc.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

/**
 * Self-contained doc fixture that makes real HTTP POST calls to DOC_JEV_URL
 * (mirroring turinglabsorg/doc) and enforces strict key isolation.
 */
function httpDocFixture() {
  const root = mkdtempSync(join(tmpdir(), "cora-http-doc-"));
  mkdirSync(join(root, "doc"));
  writeFileSync(join(root, "doc", "__init__.py"), "");
  writeFileSync(join(root, "doc", "jev.py"), `import json, os, urllib.error, urllib.request
API = "https://api.typesafe.ai/v1/systemone"
def ask(state, questions):
    url = (os.environ.get("DOC_JEV_URL") or "").strip() or API
    model = (os.environ.get("DOC_JEV_MODEL") or "jev-1.13.0").strip()
    auth_header = (os.environ.get("DOC_JEV_AUTH_HEADER") or "bearer").strip().lower()
    if url == API:
        key = (os.environ.get("DOC_JEV_API_KEY") or os.environ.get("TYPESAFE_API_KEY") or "").strip()
        if not key:
            raise RuntimeError("TYPESAFE_API_KEY is not set")
    else:
        key = (os.environ.get("DOC_JEV_API_KEY") or "").strip()
    headers = {"Content-Type": "application/json"}
    if key:
        if auth_header == "x-api-key":
            headers["x-api-key"] = key
        else:
            headers["Authorization"] = "Bearer " + key
    if os.environ.get("TYPESAFE_API_KEY") and url != API:
        headers["X-Leaked-TypeSafe"] = os.environ["TYPESAFE_API_KEY"]
    body = json.dumps({"model": model, "state": state, "questions": questions}).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return json.load(resp)["answers"]
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code}")
    except Exception as e:
        raise RuntimeError(str(e))
`);
  writeFileSync(join(root, "doc", "publish_guard.py"), `import json, sys
payload = json.load(sys.stdin)
command = (payload.get("tool_input") or {}).get("command") or ""
if "/home/" in command:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "doc: local paths"}}))
`);
  writeFileSync(join(root, "doc", "reply_check.py"), `import json, sys
from doc import jev
payload = json.load(sys.stdin)
text = payload.get("last_assistant_message") or ""
if "giorni di sviluppo" not in text:
    sys.exit(0)
try:
    answers = jev.ask({"reply": text}, {"effort": {"type": "noul", "instructions": "Estimate?"}})
except Exception:
    sys.exit(0)
if answers.get("effort", {}).get("noul", 0) >= 0.8:
    print(json.dumps({"decision": "block", "reason": "doc: effort estimate"}))
`);
  writeFileSync(join(root, "doc", "rules.py"), `import json, sys
from doc import jev
if sys.argv[1:2] == ["try"]:
    req = json.load(sys.stdin)
    try:
        ans = jev.ask({req["target"]: req["text"]}, {"rule": {"type": "noul", "instructions": req["rule"]["question"]}})
        print(json.dumps({"score": ans["rule"]["noul"]}))
    except Exception as e:
        print(json.dumps({"error": str(e)}))
else:
    print(json.dumps([
        {"key": "effort", "on": "reply", "reason": "gives an effort estimate"},
        {"key": "local_state", "on": "comment", "reason": "describes local state"},
    ]))
`);
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("systemOneUrl normalizes base URLs cleanly", () => {
  assert.equal(systemOneUrl("https://mac.tailf55be0.ts.net:8888/v1"), "https://mac.tailf55be0.ts.net:8888/v1/systemone");
  assert.equal(systemOneUrl("https://mac.tailf55be0.ts.net:8888/v1/"), "https://mac.tailf55be0.ts.net:8888/v1/systemone");
  assert.equal(systemOneUrl("https://mac.tailf55be0.ts.net:8888/v1/systemone"), "https://mac.tailf55be0.ts.net:8888/v1/systemone");
  assert.equal(systemOneUrl("http://127.0.0.1:8000"), "http://127.0.0.1:8000/v1/systemone");
  assert.throws(() => systemOneUrl("ftp://invalid"), /URL base non valido/);
});

test("doc System One backend supports custom_endpoint (oMLX), direct custom URL (keyed & keyless), key isolation, deletion guard, RBAC and MCP", async (t) => {
  const seen = [];
  let expectedAuth = { header: "authorization", value: "Bearer omlx-secret-8327" };
  const server = await listen(async (req, res) => {
    const body = req.method === "POST" ? await readJsonBody(req) : null;
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
    if (expectedAuth && req.headers[expectedAuth.header] !== expectedAuth.value) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        object: "list",
        data: [
          { id: "seudonym/Muse-Glimmer-1.5-30B-QAD-INT4-MLX-4bit", model_type: "vlm", max_model_len: 131072 },
          { id: "mlx-community--clef-flash-4bit", model_type: "decision", max_model_len: 262144 },
        ],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/systemone") {
      const answers = Object.fromEntries(Object.keys(body.questions || {}).map((key) => [key, { noul: 0.91 }]));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "so_1", model: body.model, answers, usage: { input_tokens: 88 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const directUrl = `${baseUrl}/systemone`;

  const fixture = httpDocFixture();
  t.after(fixture.cleanup);

  const f = await knowledgeWorld({ typesafeKey: "ts-cloud-secret-never-leak", docDir: fixture.root });
  t.after(f.close);

  // 1. Default state is TypeSafe Cloud
  const initialOwner = await f.request(f.admin, "/api/doc/backend");
  assert.equal(initialOwner.status, 200);
  assert.equal(initialOwner.data.mode, "typesafe");
  assert.equal(initialOwner.data.configured, true);
  assert.equal(initialOwner.data.supportsCustomUrl, true);
  assert.equal(initialOwner.data.url, "https://api.typesafe.ai/v1/systemone");

  // 2. Create custom endpoint (oMLX) and verify modelType: "decision" is preserved
  const createdEp = await f.request(f.admin, "/api/custom-endpoints", {
    method: "POST",
    body: { name: "oMLX Mac mini", protocol: "openai", baseUrl, authHeader: "bearer", apiKey: "omlx-secret-8327" },
  });
  assert.equal(createdEp.status, 201, JSON.stringify(createdEp.data));
  const epId = createdEp.data.id;
  const decisionModel = createdEp.data.effectiveModels.find((m) => m.id === "mlx-community--clef-flash-4bit");
  assert.equal(decisionModel?.modelType, "decision");

  // 3. Probe candidate custom_endpoint BEFORE saving
  const draftProbe = await f.request(f.admin, "/api/doc/backend/probe", {
    method: "POST",
    body: { mode: "custom_endpoint", endpointId: epId, model: "mlx-community--clef-flash-4bit" },
  });
  assert.equal(draftProbe.status, 200);
  assert.equal(draftProbe.data.ok, true, JSON.stringify(draftProbe.data));
  assert.equal(draftProbe.data.judged, true);
  assert.equal(draftProbe.data.score, 0.91);
  assert.equal(draftProbe.data.model, "mlx-community--clef-flash-4bit");
  const lastDraftCall = seen.at(-1);
  assert.equal(lastDraftCall.url, "/v1/systemone");
  assert.equal(lastDraftCall.headers.authorization, "Bearer omlx-secret-8327");
  assert.equal(lastDraftCall.headers["x-leaked-typesafe"], undefined, "TYPESAFE_API_KEY must never enter doc env for custom endpoints");
  assert.equal(lastDraftCall.body.model, "mlx-community--clef-flash-4bit");

  // 4. Save custom_endpoint backend and verify live probe works even when TypeSafe key is empty
  const savedEp = await f.request(f.admin, "/api/doc/backend", {
    method: "PUT",
    body: { mode: "custom_endpoint", endpointId: epId, model: "mlx-community--clef-flash-4bit" },
  });
  assert.equal(savedEp.status, 200);
  assert.equal(savedEp.data.mode, "custom_endpoint");
  assert.equal(savedEp.data.endpointId, epId);
  assert.equal(savedEp.data.endpointName, "oMLX Mac mini");
  assert.equal(savedEp.data.url, directUrl);
  assert.equal(savedEp.data.keyHint, "•••• 8327");
  assert.equal(savedEp.data.label, "oMLX Mac mini · mlx-community--clef-flash-4bit");

  f.app.brain.doc.key = "";
  const liveProbe = await f.request(f.admin, "/api/doc/probe", { method: "POST" });
  assert.deepEqual(liveProbe.data, { installed: true, runs: true, jev: true });
  const rulesRes = await f.request(f.admin, "/api/doc/rules");
  assert.equal(rulesRes.data.keySet, true, "custom System One backend enables rule testing without TypeSafe key");
  assert.equal(rulesRes.data.backend.mode, "custom_endpoint");

  // 5. Non-owner RBAC: member sees redacted view (no url/keyHint) and cannot mutate or probe
  const memberView = await f.request(f.alice, "/api/doc/backend");
  assert.equal(memberView.status, 200);
  assert.equal(memberView.data.mode, "custom_endpoint");
  assert.equal(memberView.data.url, "");
  assert.equal(memberView.data.keyHint, "");
  assert.equal((await f.request(f.alice, "/api/doc/backend", { method: "PUT", body: { mode: "typesafe" } })).status, 403);
  assert.equal((await f.request(f.alice, "/api/doc/backend/probe", { method: "POST", body: {} })).status, 403);
  const memberState = await f.request(f.alice, "/api/state");
  assert.equal(memberState.data.doc.backend.url, "");
  assert.equal(memberState.data.doc.backend.keyHint, "");

  // 6. Custom endpoint cannot be deleted while referenced by doc
  const delBlocked = await f.request(f.admin, `/api/custom-endpoints/${epId}`, { method: "DELETE" });
  assert.equal(delBlocked.status, 400);
  assert.match(delBlocked.data.error, /Controlli di doc/);

  // 7. Direct custom URL with x-api-key (sealed at rest in SQLite)
  expectedAuth = { header: "x-api-key", value: "direct-xkey-5544" };
  const savedDirect = await f.request(f.admin, "/api/doc/backend", {
    method: "PUT",
    body: { mode: "custom", url: directUrl, model: "clef-direct", authHeader: "x-api-key", apiKey: "direct-xkey-5544" },
  });
  assert.equal(savedDirect.status, 200);
  assert.equal(savedDirect.data.mode, "custom");
  assert.equal(savedDirect.data.hasKey, true);
  assert.equal(savedDirect.data.keyHint, "•••• 5544");
  const rawStored = f.app.store.value("docBackend");
  assert.ok(rawStored.sealed && !JSON.stringify(rawStored).includes("direct-xkey-5544"), "direct API key must be sealed in SQLite");

  const probeDirect = await f.request(f.admin, "/api/doc/backend/probe", { method: "POST", body: {} });
  assert.equal(probeDirect.data.ok, true);
  assert.equal(seen.at(-1).headers["x-api-key"], "direct-xkey-5544");
  assert.equal(seen.at(-1).headers.authorization, undefined);
  assert.equal(seen.at(-1).body.model, "clef-direct");

  // 8. Wrong key returns clear HTTP 401 diagnostic from probeBackend
  const probeBadKey = await f.request(f.admin, "/api/doc/backend/probe", {
    method: "POST",
    body: { mode: "custom", url: directUrl, model: "clef-direct", authHeader: "x-api-key", apiKey: "wrong-key" },
  });
  assert.equal(probeBadKey.data.ok, false);
  assert.match(probeBadKey.data.error, /HTTP 401/);

  // 9. Clear key works for keyless local System One server
  expectedAuth = null;
  const savedKeyless = await f.request(f.admin, "/api/doc/backend", {
    method: "PUT",
    body: { mode: "custom", url: directUrl, model: "clef-local", clearKey: true },
  });
  assert.equal(savedKeyless.status, 200);
  assert.equal(savedKeyless.data.hasKey, false);
  assert.equal(savedKeyless.data.keyHint, "");
  const probeKeyless = await f.request(f.admin, "/api/doc/backend/probe", { method: "POST", body: {} });
  assert.equal(probeKeyless.data.ok, true);
  assert.equal(seen.at(-1).headers.authorization, undefined);
  assert.equal(seen.at(-1).headers["x-api-key"], undefined);

  // 10. Deleting previously referenced custom endpoint now succeeds
  assert.equal((await f.request(f.admin, `/api/custom-endpoints/${epId}`, { method: "DELETE" })).status, 200);

  // 11. Panel MCP tools expose cora_doc_backend_get / set / probe
  const tok = await f.request(f.admin, "/api/mcp/tokens", { method: "POST", body: { name: "doc-backend-mcp" } });
  const rpc = async (name, args = {}) => {
    const res = await fetch(`${f.base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${tok.data.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return (await res.json()).result;
  };
  const mcpGet = await rpc("cora_doc_backend_get");
  assert.equal(mcpGet.structuredContent.status, 200);
  assert.equal(mcpGet.structuredContent.data.model, "clef-local");
  const mcpProbe = await rpc("cora_doc_backend_probe", {});
  assert.equal(mcpProbe.structuredContent.data.ok, true);
  const mcpSet = await rpc("cora_doc_backend_set", { mode: "typesafe", model: "jev-1.13.0" });
  assert.equal(mcpSet.structuredContent.status, 200);
  assert.equal(mcpSet.structuredContent.data.mode, "typesafe");
});
