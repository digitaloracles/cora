import assert from "node:assert/strict";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { EMBED_DAILY, EMBED_LIMITS, canUseSealedEmbedMemories, embedDomain, embedFieldProblem, embedFont, embedFontHref, embedFontStack, frameAncestors } from "../src/embed.js";
import { encodePng } from "../src/png.js";
import { passKeys, signPass } from "../src/pass.js";
import { fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";
import { knowledgeWorld } from "./knowledge-fixtures.js";

const keys = passKeys("fixture-embed-agent-signing-seed-0123456789abcdef");
const VISITOR_A = "a".repeat(40);
const VISITOR_B = "b".repeat(40);
const VISITOR_C = "c".repeat(40);
const VISITOR_D = "d".repeat(40);

/** Runs the floating button's script as a page at pageUrl would, and says whether it put its button there. */
function widgetShows(code, scriptSrc, pageUrl) {
  const page = new URL(pageUrl);
  let appended = false;
  const node = () => ({ style: {}, setAttribute() {}, attachShadow: () => shadow, appendChild() {}, addEventListener() {}, classList: { toggle() {} }, focus() {} });
  const shadow = { set innerHTML(_) {}, querySelector: () => ({ ...node(), querySelector: () => node(), hidden: false }) };
  const document = { currentScript: { src: scriptSrc }, createElement: node, addEventListener() {}, body: { appendChild: () => { appended = true; } } };
  const window = { addEventListener() {} };
  new Function("window", "document", "location", "navigator", code)(window, document, { origin: page.origin, host: page.host, protocol: page.protocol }, { language: "it" });
  return appended;
}

test("embed sites are plain hosts, and the chat may be framed only by them", () => {
  assert.equal(embedDomain("https://Shop.Example.com/page?x=1"), "shop.example.com");
  assert.equal(embedDomain("*.example.it"), "*.example.it");
  assert.equal(embedDomain("localhost:5173"), "localhost:5173");
  assert.equal(embedDomain("javascript:alert(1)"), "");
  assert.equal(embedDomain("exa mple.com"), "");
  assert.equal(frameAncestors([]), "*");
  assert.equal(frameAncestors(["example.com", "localhost:3000"]), "'self' https://example.com http://localhost:3000 https://localhost:3000");
});

test("a visitor's details read like real ones: a name of letters, a mail address, a phone number", () => {
  for (const name of ["Giulia Neri", "Zoë D'Amico", "Jean-Luc", "王伟", "O’Neil"]) assert.equal(embedFieldProblem("name", name), "", name);
  for (const name of ["G", "12", "Giulia2", "@giulia", "http://x.it"]) assert.equal(embedFieldProblem("name", name), "name", name);
  for (const email of ["giulia@example.com", "g.neri+chat@mail.example.co.uk"]) assert.equal(embedFieldProblem("email", email), "", email);
  for (const email of ["giulia@example", "giulia@.com", ".giulia@example.com", "giulia@example.c0m", `${"g".repeat(65)}@example.com`]) assert.equal(embedFieldProblem("email", email), "email", email);
  for (const phone of ["333 1234567", "+39 333 123 4567", "(06) 1234-5678"]) assert.equal(embedFieldProblem("phone", phone), "", phone);
  for (const phone of ["1234567", "1111111111", "39+3331234567", "333-abc-4567"]) assert.equal(embedFieldProblem("phone", phone), "phone", phone);
});

test("an agent's public chat: one conversation per visitor, no private context, owner-only settings, limits", async (t) => {
  const ollama = await fakeOllama(async (body) => ({ content: `Risposta a: ${body.messages.at(-1).content}` }));
  const docker = fakeDocker();
  const app = startCora({ home: tempHome(), host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", useResidentSubscriptions: false,
    cloudUrl: "https://usecora.test", cloudKey: keys.publicKey, cloudSpace: "embed", sessionKey: "fixture-embed", telegramToken: "", ollamaKey: "test-ollama-key", ollamaUrl: ollama.url, orcaKey: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse",
    botTokenFor: () => "", docker: docker.path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys", discordToken: "",
    embedMailDomain: async (domain) => !domain.endsWith(".invalid") });
  await app.ready;
  t.after(async () => { await app.stop(); await ollama.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = async (who) => (await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass: signPass(keys.privateKey, { aud: "embed.usecora.test", emailVerified: true, ...who }) })}`, { redirect: "manual" })).headers.get("set-cookie")?.split(";")[0] || "";
  const call = async (cookie, path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => null) };
  };
  const visit = async (path, visitor, { method = "GET", body, headers = {} } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "X-Cora": "1", "X-Cora-Visitor": visitor, "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => null), headers: response.headers };
  };

  const owner = await login({ sub: "ac_seb", role: "owner", name: "Sebastiano Rossi", email: "sebastiano@dopamina.test" });
  await call(owner, "/api/access", { method: "PUT", body: { domains: ["dopamina.test"] } });
  const member = await login({ sub: "ac_marta", role: "member", name: "Marta Bianchi", email: "marta@dopamina.test" });
  const agent = (await call(owner, "/api/agents", { method: "POST", body: { name: "Lumen", model: "ollama/test-model", tools: true, description: "Assistente del negozio", personality: "Gentile e preciso." } })).data;
  app.store.setCore(agent.id, "SEGRETO-CORE: il fatturato di Seb è riservato.");
  app.store.addMemory(agent.id, "SEGRETO-MEMORIA: la password del Wi-Fi è nel cassetto.", "manual", { pinned: true });
  app.store.setAvatarImage(agent.id, encodePng(64, 64, Buffer.alloc(64 * 64 * 4, 90)));

  assert.equal((await call(member, `/api/agents/${agent.id}/embed`)).status, 403, "a member who does not manage the agent cannot open its embed");
  const first = (await call(owner, `/api/agents/${agent.id}/embed`)).data;
  assert.equal(first.enabled, false);
  assert.match(first.token, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(first.path, `/embed/${first.token}`);
  assert.equal((await fetch(`${base}${first.path}`)).status, 404, "off by default");

  const bad = await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { domains: ["not a site"] } });
  assert.equal(bad.status, 400);
  const on = (await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { enabled: true, domains: ["https://shop.example.com/", "*.example.it"], brief: "Il negozio apre alle 9. Spedizione gratuita sopra 50 euro." } })).data;
  assert.equal(on.enabled, true);
  assert.deepEqual(on.domains, ["shop.example.com", "*.example.it"]);

  assert.deepEqual(on.theme, { accent: "#264cd6", background: "#f5f3ec", card: "#ffffff", text: "#0f1a3d", displayFont: "", bodyFont: "" }, "Cora's colours and default fonts until the owner picks others");
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { accent: "red; background:url(x)" } } })).status, 400, "only #rrggbb colours");
  for (const badFont of ["Chakra; url(x)", 'Inter" onclick="x', "https://evil.test/f.css", "A", "12345", "x".repeat(51), 42]) {
    assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { bodyFont: badFont } } })).status, 400, `reject invalid font ${JSON.stringify(badFont)}`);
  }
  const painted = (await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { accent: "#E4572E", background: "#0F1420", displayFont: "ibm plex mono", bodyFont: "chakra   petch" } } })).data;
  assert.deepEqual(painted.theme, { accent: "#e4572e", background: "#0f1420", card: "#ffffff", text: "#0f1a3d", displayFont: "IBM Plex Mono", bodyFont: "Chakra Petch" });
  assert.equal(painted.brief, on.brief, "saving colours and fonts keeps the rest");
  const keepFonts = (await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { card: "#141414" } } })).data;
  assert.deepEqual(keepFonts.theme, { accent: "#e4572e", background: "#0f1420", card: "#141414", text: "#0f1a3d", displayFont: "IBM Plex Mono", bodyFont: "Chakra Petch" }, "updating colours preserves chosen fonts");
  await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { card: "#ffffff" } } });

  const page = await fetch(`${base}${on.path}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'self' https:\/\/shop\.example\.com https:\/\/\*\.example\.it$/);
  assert.equal(page.headers.get("x-frame-options"), null, "frame-ancestors decides who frames it");
  const pageHtml = await page.text();
  assert.match(pageHtml, /\/assets\/v\/[^/]+\/embed\.js/);
  assert.match(pageHtml, /id="em-fonts" rel="stylesheet" href="https:\/\/fonts\.googleapis\.com\/css2\?family=Chakra\+Petch:wght@400;500;600;700&family=IBM\+Plex\+Mono:wght@400;500;600;700&display=swap"/, "server renders the configured Google Fonts stylesheet");

  await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { displayFont: "system-ui", bodyFont: "monospace" } } });
  const systemHtml = await (await fetch(`${base}${on.path}`)).text();
  assert.doesNotMatch(systemHtml, /fonts\.googleapis\.com/, "system-only fonts omit external Google Fonts links");
  await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { displayFont: "IBM Plex Mono", bodyFont: "Chakra Petch" } } });
  assert.equal((await fetch(`${base}/assets/embed.js`)).status, 200, "the page's script opens without a session");
  assert.equal((await fetch(`${base}/assets/embed.css`)).status, 200);

  const state = (await visit(`${on.path}/state`, VISITOR_A)).data;
  assert.equal(state.agent.name, "Lumen");
  assert.deepEqual(state.theme, painted.theme, "the page paints itself with the owner's colours");
  assert.equal((await fetch(`${base}${state.agent.avatar}`)).status, 200, "the avatar opens without a session");
  assert.doesNotMatch(JSON.stringify(state), /SEGRETO|Gentile|personality|model/);

  assert.equal((await visit(`${on.path}/messages`, "short")).status, 400, "a visitor needs a key");
  assert.equal((await visit(`${on.path}/messages`, VISITOR_A, { method: "POST", body: { text: "ciao" }, headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await visit(`${on.path}/messages`, VISITOR_A, { method: "POST", body: { text: "x".repeat(EMBED_LIMITS.text + 1) } })).status, 400);

  const sent = await visit(`${on.path}/messages`, VISITOR_A, { method: "POST", body: { text: "A che ora aprite?" } });
  assert.equal(sent.status, 201);
  await waitFor(async () => (await visit(`${on.path}/messages`, VISITOR_A)).data.messages.some((item) => item.role === "agent"), { what: "embed reply" });
  const thread = (await visit(`${on.path}/messages`, VISITOR_A)).data;
  assert.deepEqual(thread.messages.map((item) => [item.role, item.content]), [["visitor", "A che ora aprite?"], ["agent", "Risposta a: A che ora aprite?"]]);
  assert.equal(thread.running, false);

  const request = ollama.calls.filter((item) => item.messages).at(-1);
  const system = request.messages[0].content;
  assert.match(system, /Lumen/);
  assert.match(system, /Il negozio apre alle 9/);
  assert.doesNotMatch(JSON.stringify(request), /SEGRETO|Sebastiano|dopamina/, "no core, memories or owner in the public turn");
  assert.ok(!request.tools || request.tools.length === 0, "no tools in the public turn");

  assert.deepEqual((await visit(`${on.path}/messages`, VISITOR_B)).data.messages, [], "another visitor sees nothing of the first");
  const owned = (await call(owner, `/api/agents/${agent.id}/embed`)).data;
  assert.equal(owned.conversations.length, 1);
  assert.equal(owned.conversations[0].opener, "A che ora aprite?");
  assert.equal(owned.visitorsToday, 1);
  const log = (await call(owner, `/api/agents/${agent.id}/embed/conversations/${owned.conversations[0].visitor}`)).data;
  assert.equal(log.messages.length, 2);
  const archive = JSON.stringify((await call(owner, "/api/rooms/web/messages")).data || {});
  assert.doesNotMatch(archive, /A che ora aprite/, "visitors' messages stay out of the panel chat");

  assert.deepEqual(owned.limits, EMBED_DAILY, "until the owner chooses, the default daily caps stand");
  for (const limits of [{ perVisitorDay: -1 }, { perVisitorDay: 1.5 }, { perVisitorDay: "" }, { perAgentDay: 100001 }, { perHour: 3 }]) {
    assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { limits } })).status, 400, JSON.stringify(limits));
  }
  assert.equal((await call(member, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { limits: { perVisitorDay: 0 } } })).status, 403, "only who manages the agent sets the caps");
  assert.deepEqual((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { limits: { perVisitorDay: 2 } } })).data.limits, { perVisitorDay: 2, perAgentDay: EMBED_DAILY.perAgentDay });
  assert.equal((await visit(`${on.path}/messages`, VISITOR_A, { method: "POST", body: { text: "Spedite?" } })).status, 201);
  await waitFor(async () => (await visit(`${on.path}/messages`, VISITOR_A)).data.running === false);
  assert.equal((await visit(`${on.path}/messages`, VISITOR_A, { method: "POST", body: { text: "Ancora?" } })).status, 429, "the visitor's daily cap the owner set");
  assert.deepEqual((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { limits: { perVisitorDay: 0, perAgentDay: 3 } } })).data.limits, { perVisitorDay: 0, perAgentDay: 3 });
  assert.equal((await visit(`${on.path}/messages`, VISITOR_A, { method: "POST", body: { text: "Ancora?" } })).status, 201, "0 lifts the visitor's cap");
  await waitFor(async () => (await visit(`${on.path}/messages`, VISITOR_A)).data.running === false);
  assert.equal((await visit(`${on.path}/messages`, VISITOR_D, { method: "POST", body: { text: "Ciao" } })).status, 429, "the agent's daily cap counts every visitor");
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { limits: { perAgentDay: 0 } } })).status, 200);
  assert.equal((await visit(`${on.path}/messages`, VISITOR_D, { method: "POST", body: { text: "Ciao" } })).status, 201, "0 lifts the agent's cap too");
  await waitFor(async () => (await visit(`${on.path}/messages`, VISITOR_D)).data.running === false);
  await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { limits: EMBED_DAILY } });

  assert.deepEqual(state.ask, { name: "off", email: "off", phone: "off" }, "by default the chat asks nothing");
  assert.equal(thread.details.needed, false);
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { ask: { phone: "always" } } })).status, 400);
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { ask: { address: "required" } } })).status, 400);
  const optional = (await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { ask: { name: "optional" } } })).data;
  assert.deepEqual(optional.ask, { name: "optional", email: "off", phone: "off" });
  assert.equal((await visit(`${on.path}/messages`, VISITOR_C)).data.details.needed, true, "an optional form is shown once");
  assert.equal((await visit(`${on.path}/messages`, VISITOR_C, { method: "POST", body: { text: "Salve" } })).status, 428, "the form comes first");
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_C, { method: "POST", body: {} })).data.details, { needed: false, given: true }, "an optional form can be skipped");

  const asked = (await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { ask: { email: "required" } } })).data;
  assert.deepEqual(asked.ask, { name: "optional", email: "required", phone: "off" });
  assert.equal(asked.brief, on.brief, "saving the form keeps the rest");
  assert.deepEqual((await visit(`${on.path}/state`, VISITOR_B)).data.ask, asked.ask);
  assert.equal((await visit(`${on.path}/messages`, VISITOR_C)).data.details.needed, true, "a field turned required asks again");
  assert.equal((await visit(`${on.path}/messages`, VISITOR_B, { method: "POST", body: { text: "Avete il rosso?" } })).status, 428);
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { name: "Giulia" } })).data, { error: "email" }, "a required field cannot be left out");
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { email: "giulia@" } })).data, { error: "email" });
  for (const email of ["giulia@example", "a@b.c", "giulia..neri@example.com", "giulia@-example.com", "giulia neri@example.com"]) {
    assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { email } })).data, { error: "email" }, email);
  }
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { email: "giulia@nowhere.invalid", consent: true } })).data, { error: "email-domain" }, "a domain that receives no mail");
  for (const name of ["G", "1234", "asd123", "https://spam.example", "<b>Giulia</b>"]) {
    assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { name, email: "giulia@example.com" } })).data, { error: "name" }, name);
  }
  assert.equal((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { email: "giulia@example.com" }, headers: { Origin: "https://evil.example" } })).status, 403);
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { name: "Giulia Neri", email: "giulia@example.com" } })).data, { error: "consent" }, "no details are kept without the consent");
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { name: "Giulia Neri", email: "giulia@example.com", consent: "yes" } })).data, { error: "consent" });
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { privacyUrl: "javascript:alert(1)" } })).status, 400);
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { privacyUrl: "https://shop.example.com/privacy" } })).data.privacyUrl, "https://shop.example.com/privacy");
  assert.equal((await visit(`${on.path}/state`, VISITOR_B)).data.privacyUrl, "https://shop.example.com/privacy", "the form links the owner's notice");
  const given = await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { name: "  Giulia   Neri ", email: "Giulia@Example.com", phone: "333 1234567", consent: true } });
  assert.equal(given.status, 200);
  assert.deepEqual(given.data.details, { needed: false, given: true });
  assert.equal((await visit(`${on.path}/messages`, VISITOR_B, { method: "POST", body: { text: "Avete il rosso?" } })).status, 201);
  await waitFor(async () => (await visit(`${on.path}/messages`, VISITOR_B)).data.messages.some((item) => item.role === "agent"), { what: "embed reply with details" });
  const named = ollama.calls.filter((item) => item.messages).at(-1).messages[0].content;
  assert.match(named, /"Giulia Neri"/, "the agent may call the visitor by name");
  assert.match(named, /an email address/);
  assert.doesNotMatch(named, /giulia@example\.com|333/i, "contacts go to the owner, not into the prompt");
  const withDetails = (await call(owner, `/api/agents/${agent.id}/embed`)).data.conversations.find((item) => item.opener === "Avete il rosso?");
  assert.deepEqual([withDetails.name, withDetails.email, withDetails.phone], ["Giulia Neri", "giulia@example.com", ""], "the phone was not asked, so it is not kept");
  assert.ok(withDetails.consentAt > 0, "the owner sees when the visitor consented");
  const consentProfile = (await call(owner, `/api/agents/${agent.id}/embed/conversations/${withDetails.visitor}`)).data.profile;
  assert.equal(consentProfile.email, "giulia@example.com");
  assert.equal(consentProfile.consentUrl, "https://shop.example.com/privacy", "which notice they agreed to is kept with the consent");

  await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { ask: { phone: "required" } } });
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { phone: "12ab" } })).data, { error: "email" }, "every required field is checked");
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { email: "giulia@example.com", phone: "12ab" } })).data, { error: "phone" });
  for (const phone of ["12345", "0000000000", "333+1234567", "+39 333 123 4567 8901 234"]) {
    assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { email: "giulia@example.com", phone } })).data, { error: "phone" }, phone);
  }
  assert.deepEqual((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { email: "giulia@example.com", phone: "+39 333 123 4567" } })).data, { error: "consent" }, "new details need the consent again");
  assert.equal((await visit(`${on.path}/visitor`, VISITOR_B, { method: "POST", body: { email: "giulia@example.com", phone: "+39 333 123 4567", consent: true } })).status, 200);
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed/conversations/${withDetails.visitor}`)).data.profile.name, "Giulia Neri", "answering again keeps what was given before");

  assert.equal(on.mode, "inline", "always open until the owner picks floating");
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { mode: "popup" } })).status, 400);
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { mode: "floating" } })).data.mode, "floating");
  const widget = await fetch(`${base}${on.path}/widget.js`);
  assert.equal(widget.status, 200);
  assert.match(widget.headers.get("content-type"), /^text\/javascript/);
  const widgetCode = await widget.text();
  assert.ok(widgetCode.includes(JSON.stringify({ path: on.path, name: "Lumen", accent: "#e4572e", domains: ["shop.example.com", "*.example.it"], avatar: state.agent.avatar })), "the button carries the chat's name, colour, sites and face");
  const shown = (page) => widgetShows(widgetCode, `${base}${on.path}/widget.js`, page);
  assert.equal(shown("https://shop.example.com/prodotti"), true);
  assert.equal(shown("https://blog.example.it/"), true);
  assert.equal(shown("https://example.it/"), false, "a wildcard covers subdomains only, as frame-ancestors does");
  assert.equal(shown("http://shop.example.com/"), false, "a listed site over plain http cannot frame the chat either");
  assert.equal(shown("https://evil.test/"), false, "on a site the owner did not list there is no button");
  assert.equal(shown("https://shop.example.com.evil.test/"), false);
  assert.equal(shown(`${base}/agents`), true, "the panel itself may always show it");
  assert.doesNotMatch(widgetCode, /CONFIG|SEGRETO|Il negozio/);
  assert.equal((await fetch(`${base}/embed/${"x".repeat(24)}/widget.js`)).status, 404);

  const rotated = (await call(owner, `/api/agents/${agent.id}/embed/token`, { method: "POST" })).data;
  assert.notEqual(rotated.token, on.token);
  assert.equal((await fetch(`${base}${on.path}`)).status, 404, "the old link stops working");
  assert.equal((await fetch(`${base}${rotated.path}`)).status, 200);

  await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { enabled: false } });
  assert.equal((await visit(`${rotated.path}/state`, VISITOR_A)).status, 404, "off again");
  assert.equal((await fetch(`${base}${rotated.path}/widget.js`)).status, 404, "the floating button goes with it");

  assert.equal((await call(owner, `/api/agents/${agent.id}`, { method: "DELETE" })).status, 200);
  assert.equal(app.store.db.prepare("SELECT COUNT(*) AS n FROM embed_messages WHERE agent_id = ?").get(agent.id).n, 0, "deleting the agent deletes its visitors' conversations");
  assert.equal(app.store.db.prepare("SELECT COUNT(*) AS n FROM embed_visitors WHERE agent_id = ?").get(agent.id).n, 0, "and their details");
});

test("embed font validation, Google Fonts URLs and CSS stacks", () => {
  assert.equal(embedFont(""), "");
  assert.equal(embedFont("   "), "");
  assert.equal(embedFont("chakra  petch"), "Chakra Petch");
  assert.equal(embedFont("IBM Plex Mono"), "IBM Plex Mono");
  assert.equal(embedFont("Fira Code"), "Fira Code");
  assert.equal(embedFont("SYSTEM-UI"), "system-ui");
  assert.equal(embedFont("monospace"), "monospace");
  for (const bad of ["Inter; color:red", "Inter, Arial", "https://evil.test", "A", "999", "x".repeat(51), {}, []]) {
    assert.equal(embedFont(bad), null, JSON.stringify(bad));
  }
  assert.equal(
    embedFontHref({}),
    "https://fonts.googleapis.com/css2?family=Schibsted+Grotesk:wght@400;500;600&family=Unbounded:wght@500;600&display=swap",
  );
  assert.equal(
    embedFontHref({ displayFont: "IBM Plex Mono", bodyFont: "Chakra Petch" }),
    "https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600;700&display=swap",
  );
  assert.equal(
    embedFontHref({ displayFont: "Chakra Petch", bodyFont: "Chakra Petch" }),
    "https://fonts.googleapis.com/css2?family=Chakra+Petch:wght@400;500;600;700&display=swap",
    "same font in both slots is requested once",
  );
  assert.equal(
    embedFontHref({ displayFont: "Press Start 2P", bodyFont: "system-ui" }),
    "https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap",
    "single-weight and custom Google Fonts omit unsafe weight axes",
  );
  assert.equal(embedFontHref({ displayFont: "system-ui", bodyFont: "serif" }), "");
  assert.equal(embedFontStack("", "display"), '"Unbounded", "Helvetica Neue", Arial, sans-serif');
  assert.equal(embedFontStack("", "body"), '"Schibsted Grotesk", "Helvetica Neue", Arial, sans-serif');
  assert.equal(embedFontStack("IBM Plex Mono", "display"), '"IBM Plex Mono", monospace');
  assert.equal(embedFontStack("Chakra Petch", "body"), '"Chakra Petch", sans-serif');
  assert.match(embedFontStack("system-ui", "body"), /^system-ui,/);
});

test("sealed-agent Embed memories: opt-in only for sealed agents, isolated read-only context, and immediate cutoff on unseal", async (t) => {
  const f = await knowledgeWorld({ embedMailDomain: async () => true });
  t.after(f.close);
  f.app.boxes.inspect = async () => ({ exists: false });
  const prompts = [];
  f.state.answer = (body) => {
    prompts.push(body);
    return { content: `Risposta: ${body.messages.at(-1).content}` };
  };
  const visit = async (p, visitor, { method = "GET", body, headers = {} } = {}) => {
    const response = await fetch(`${f.base}${p}`, { method, headers: { "X-Cora": "1", "X-Cora-Visitor": visitor, "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json().catch(() => null), headers: response.headers };
  };

  assert.equal(canUseSealedEmbedMemories({ sealed: true }), true);
  assert.equal(canUseSealedEmbedMemories({ sealed: false }), false);
  assert.equal(canUseSealedEmbedMemories({ sealed: true, brainSource: "external" }), false);

  const normal = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "NormalBot", model: "ollama/test-model", tools: false } })).data;
  const sealed = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Sarah", model: "ollama/test-model", tools: false, sealed: true } })).data;
  assert.equal(sealed.sealed, true);

  // Non-sealed agent cannot enable useSealedMemories.
  const normalCfg = (await f.request(f.alice, `/api/agents/${normal.id}/embed`)).data;
  assert.equal(normalCfg.useSealedMemories, false);
  assert.equal(normalCfg.sealed, false);
  assert.equal(normalCfg.sealedMemoriesAvailable, false);
  const refuseNormal = await f.request(f.alice, `/api/agents/${normal.id}/embed`, { method: "PUT", body: { useSealedMemories: true } });
  assert.equal(refuseNormal.status, 400);
  assert.equal((await f.request(f.alice, `/api/agents/${normal.id}/embed`)).data.useSealedMemories, false);

  // Populate sealed agent's own core + pinned + searchable facts, plus private non-sealed data that must NEVER leak.
  f.app.store.setCore(sealed.id, "CORE_SEALED_CARD_SARAH_CONNOR", "manual");
  f.app.store.addMemory(sealed.id, "PINNED_SEALED_MOTTO_NO_FATE", "manual", { pinned: true });
  for (let i = 0; i < 40; i += 1) {
    f.app.store.addMemory(sealed.id, `FILLER_PINNED_FACT_${i}_GENERAL_LORE`, "manual", { pinned: true });
  }
  f.app.store.addMemory(sealed.id, "CROMARTIE_MEXICO_CHIP_EXTRACTION_DETAIL", "manual", { pinned: false });
  f.app.store.addMemory(f.app.knowledge.memoryKey(normal), "OWNER_PRIVATE_MEMORY_NEVER_LEAK", "manual", { pinned: true });
  f.app.store.addMemory("shared", "SHARED_MEMORY_NEVER_LEAK", "manual", { pinned: true });
  f.app.store.addMemory(normal.id, "OTHER_AGENT_MEMORY_NEVER_LEAK", "manual", { pinned: true });
  f.app.store.addDiary(sealed.id, "DIARY_ENTRY_NEVER_LEAK");
  await f.app.knowledge.ownerBrain(f.alice.user.id).write({ slug: "secret-client", kind: "client", title: "Secret Client", body: "BRAIN_PAGE_NEVER_LEAK", author: "librarian" });

  // Enable Embed with default useSealedMemories=false: sealed memories must NOT be injected yet.
  const embedOff = (await f.request(f.alice, `/api/agents/${sealed.id}/embed`, {
    method: "PUT",
    body: { enabled: true, brief: "Brief evento Ragusa." },
  })).data;
  assert.equal(embedOff.useSealedMemories, false);
  assert.equal(embedOff.sealed, true);
  assert.equal(embedOff.sealedMemoriesAvailable, true);
  assert.equal(embedOff.sealedCorePresent, true);
  assert.equal(embedOff.sealedMemoriesCount, 42);

  await visit(`${embedOff.path}/messages`, VISITOR_A, { method: "POST", body: { text: "Parlami di Cromartie" } });
  await waitFor(async () => (await visit(`${embedOff.path}/messages`, VISITOR_A)).data.messages.some((m) => m.role === "agent"));
  const promptOff = prompts.at(-1).messages.find((m) => m.role === "system").content;
  assert.match(promptOff, /Brief evento Ragusa/);
  assert.doesNotMatch(promptOff, /CORE_SEALED_CARD_SARAH_CONNOR/);
  assert.doesNotMatch(promptOff, /PINNED_SEALED_MOTTO_NO_FATE/);
  assert.doesNotMatch(promptOff, /CROMARTIE_MEXICO_CHIP_EXTRACTION_DETAIL/);

  // Turn on useSealedMemories for the sealed agent.
  const embedOn = (await f.request(f.alice, `/api/agents/${sealed.id}/embed`, {
    method: "PUT",
    body: { useSealedMemories: true },
  })).data;
  assert.equal(embedOn.useSealedMemories, true);

  // Public state must never expose internal memory flags or counts.
  const publicState = (await visit(`${embedOn.path}/state`, VISITOR_B)).data;
  assert.equal(Object.hasOwn(publicState, "useSealedMemories"), false);
  assert.equal(Object.hasOwn(publicState, "sealedMemoriesCount"), false);
  assert.doesNotMatch(JSON.stringify(publicState), /CORE_SEALED_CARD|PINNED_SEALED|CROMARTIE/);

  // Ask about Cromartie: FTS5-relevant unpinned fact must appear even with 41 pinned facts, along with core & pinned, with zero leaks.
  await visit(`${embedOn.path}/messages`, VISITOR_B, { method: "POST", body: { text: "Cosa sai di Cromartie?" } });
  await waitFor(async () => (await visit(`${embedOn.path}/messages`, VISITOR_B)).data.messages.some((m) => m.role === "agent"));
  const promptOn = prompts.at(-1).messages.find((m) => m.role === "system").content;
  assert.match(promptOn, /## Your core card\nCORE_SEALED_CARD_SARAH_CONNOR/);
  assert.match(promptOn, /CROMARTIE_MEXICO_CHIP_EXTRACTION_DETAIL/, "relevant unpinned fact must not be crowded out by pinned facts");
  assert.match(promptOn, /PINNED_SEALED_MOTTO_NO_FATE/);
  assert.match(promptOn, /read-only/);
  for (const forbidden of [
    "OWNER_PRIVATE_MEMORY_NEVER_LEAK",
    "SHARED_MEMORY_NEVER_LEAK",
    "OTHER_AGENT_MEMORY_NEVER_LEAK",
    "DIARY_ENTRY_NEVER_LEAK",
    "BRAIN_PAGE_NEVER_LEAK",
  ]) {
    assert.doesNotMatch(promptOn, new RegExp(forbidden), `must never leak ${forbidden}`);
  }

  // Empty brief with sealed memories active must not emit "Nothing specific yet".
  await f.request(f.alice, `/api/agents/${sealed.id}/embed`, { method: "PUT", body: { brief: "" } });
  await visit(`${embedOn.path}/messages`, VISITOR_D, { method: "POST", body: { text: "Chi è Cromartie?" } });
  await waitFor(async () => (await visit(`${embedOn.path}/messages`, VISITOR_D)).data.messages.some((m) => m.role === "agent"));
  const noBriefSystem = prompts.at(-1).messages.find((m) => m.role === "system").content;
  assert.doesNotMatch(noBriefSystem, /Nothing specific yet/);
  assert.match(noBriefSystem, /CROMARTIE_MEXICO_CHIP_EXTRACTION_DETAIL/);

  // Budget cap: even if many long memories exceed memoryChars, total injected memories stay within budget and FTS5 match stays included.
  for (let i = 0; i < 90; i += 1) {
    f.app.store.addMemory(sealed.id, `BULK_LORE_${i}_${"x".repeat(450)}`, "manual", { pinned: false });
  }
  await visit(`${embedOn.path}/messages`, VISITOR_D, { method: "POST", body: { text: "Ricordami Cromartie in Messico" } });
  await waitFor(async () => (await visit(`${embedOn.path}/messages`, VISITOR_D)).data.messages.filter((m) => m.role === "agent").length >= 2);
  const cappedSystem = prompts.at(-1).messages.find((m) => m.role === "system").content;
  const memSection = cappedSystem.split("## Your memories\n")[1].split("\n\n## Rules")[0];
  assert.ok(memSection.length <= EMBED_LIMITS.memoryChars + EMBED_LIMITS.memoryFacts * 4, `memories section exceeded budget: ${memSection.length}`);
  assert.match(memSection, /CROMARTIE_MEXICO_CHIP_EXTRACTION_DETAIL/, "FTS5 match must survive under full memory budget");

  // Unseal the agent: public chat must stop injecting memories immediately even while the flag remains stored.
  const unsealed = await f.request(f.alice, `/api/agents/${sealed.id}/knowledge`, { method: "PUT", body: { sealed: false } });
  assert.equal(unsealed.status, 200);
  const pausedView = (await f.request(f.alice, `/api/agents/${sealed.id}/embed`)).data;
  assert.equal(pausedView.useSealedMemories, true);
  assert.equal(pausedView.sealed, false);
  assert.equal(pausedView.sealedMemoriesAvailable, false);
  assert.equal(pausedView.sealedMemoriesCount, 0);

  await visit(`${embedOn.path}/messages`, VISITOR_C, { method: "POST", body: { text: "Dimmi ancora di Cromartie" } });
  await waitFor(async () => (await visit(`${embedOn.path}/messages`, VISITOR_C)).data.messages.some((m) => m.role === "agent"));
  const promptAfterUnseal = prompts.at(-1).messages.find((m) => m.role === "system").content;
  assert.doesNotMatch(promptAfterUnseal, /CORE_SEALED_CARD_SARAH_CONNOR/);
  assert.doesNotMatch(promptAfterUnseal, /PINNED_SEALED_MOTTO_NO_FATE/);
  assert.doesNotMatch(promptAfterUnseal, /CROMARTIE_MEXICO_CHIP_EXTRACTION_DETAIL/);

  // Turning off useSealedMemories is still allowed while unsealed, while re-enabling is rejected with 400.
  assert.equal((await f.request(f.alice, `/api/agents/${sealed.id}/embed`, { method: "PUT", body: { useSealedMemories: false } })).status, 200);
  assert.equal((await f.request(f.alice, `/api/agents/${sealed.id}/embed`, { method: "PUT", body: { useSealedMemories: true } })).status, 400);
});
