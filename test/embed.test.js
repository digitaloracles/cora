import assert from "node:assert/strict";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { EMBED_DAILY, EMBED_LIMITS, EMBED_STATUSES, canUseSealedEmbedMemories, embedConversationsCsv, embedDomain, embedFieldProblem, embedFont, embedFontHref, embedFontStack, embedLocale,
  embedShowHeader,
  embedThemeCss,
  embedThemeHash, embedSourceUrl, frameAncestors, normalizeTags, summarizeUserAgent } from "../src/embed.js";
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

  assert.deepEqual(on.theme, { accent: "#264cd6", background: "#f5f3ec", card: "#ffffff", text: "#0f1a3d", displayFont: "", bodyFont: "", showHeader: true }, "Cora's colours, default fonts and visible header until the owner picks others");
  assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { accent: "red; background:url(x)" } } })).status, 400, "only #rrggbb colours");
  for (const badFont of ["Chakra; url(x)", 'Inter" onclick="x', "https://evil.test/f.css", "A", "12345", "x".repeat(51), 42]) {
    assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { bodyFont: badFont } } })).status, 400, `reject invalid font ${JSON.stringify(badFont)}`);
  }
  for (const badHeader of ["no", 0, 1, null, {}]) {
    assert.equal((await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { showHeader: badHeader } } })).status, 400, `reject invalid showHeader ${JSON.stringify(badHeader)}`);
  }
  const painted = (await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { accent: "#E4572E", background: "#0F1420", displayFont: "ibm plex mono", bodyFont: "chakra   petch" } } })).data;
  assert.deepEqual(painted.theme, { accent: "#e4572e", background: "#0f1420", card: "#ffffff", text: "#0f1a3d", displayFont: "IBM Plex Mono", bodyFont: "Chakra Petch", showHeader: true });
  assert.equal(painted.brief, on.brief, "saving colours and fonts keeps the rest");
  const hiddenHeader = (await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { showHeader: false } } })).data;
  assert.deepEqual(hiddenHeader.theme, { accent: "#e4572e", background: "#0f1420", card: "#ffffff", text: "#0f1a3d", displayFont: "IBM Plex Mono", bodyFont: "Chakra Petch", showHeader: false });
  const keepFonts = (await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { card: "#141414" } } })).data;
  assert.deepEqual(keepFonts.theme, { accent: "#e4572e", background: "#0f1420", card: "#141414", text: "#0f1a3d", displayFont: "IBM Plex Mono", bodyFont: "Chakra Petch", showHeader: false }, "updating colours preserves chosen fonts and header visibility");
  const hiddenHtml = await (await fetch(`${base}${on.path}`)).text();
  assert.match(hiddenHtml, /<div class="pv em em-loading em-no-header" id="pv" aria-busy="true">/, "server-renders em-loading and em-no-header when theme.showHeader is false");
  const forceShowHtml = await (await fetch(`${base}${on.path}?header=1`)).text();
  assert.match(forceShowHtml, /<div class="pv em em-loading" id="pv" aria-busy="true">/, "?header=1 overrides saved showHeader: false");
  await call(owner, `/api/agents/${agent.id}/embed`, { method: "PUT", body: { theme: { card: "#ffffff", showHeader: true } } });

  const page = await fetch(`${base}${on.path}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'self' https:\/\/shop\.example\.com https:\/\/\*\.example\.it$/);
  assert.equal(page.headers.get("x-frame-options"), null, "frame-ancestors decides who frames it");
  const pageHtml = await page.text();
  assert.match(pageHtml, /<div class="pv em em-loading" id="pv" aria-busy="true">/, "default HTML shows the agent header and starts in em-loading");
  assert.match(pageHtml, /\/assets\/v\/[^/]+\/embed\.js/);
  assert.match(pageHtml, /id="em-fonts" rel="stylesheet" href="https:\/\/fonts\.googleapis\.com\/css2\?family=Chakra\+Petch:wght@400;500;600;700&family=IBM\+Plex\+Mono:wght@400;500;600;700&display=swap"/, "server renders the configured Google Fonts stylesheet");
  const queryHiddenHtml = await (await fetch(`${base}${on.path}?header=0`)).text();
  assert.match(queryHiddenHtml, /<div class="pv em em-loading em-no-header" id="pv" aria-busy="true">/, "?header=0 hides the agent header per iframe");
  const floatingHiddenHtml = await (await fetch(`${base}${on.path}?floating=1&header=0`)).text();
  assert.match(floatingHiddenHtml, /<div class="pv em em-loading em-floating em-no-header" id="pv" aria-busy="true">/, "floating + header=0 keeps floating class alongside em-loading and em-no-header");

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
  assert.ok(widgetCode.includes(JSON.stringify({ path: on.path, name: "Lumen", accent: "#e4572e", background: "#0f1420", text: "#0f1a3d", domains: ["shop.example.com", "*.example.it"], avatar: state.agent.avatar })), "the button carries the chat's name, theme colours, sites and face");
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

test("CRM helpers normalize source URLs, user agents, tags and formula-safe CSV", () => {
  assert.equal(embedSourceUrl("https://glitchsociety.dev/talk?ref=ig#hero"), "https://glitchsociety.dev/talk?ref=ig");
  assert.equal(embedSourceUrl("javascript:alert(1)"), "");
  assert.equal(embedSourceUrl("https://user:pass@example.com/"), "");
  assert.equal(summarizeUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"), "Chrome · macOS");
  assert.equal(summarizeUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"), "Safari · iPhone");
  assert.deepEqual(normalizeTags(["VIP", "vip", "  GL!TCH  ", "", "follow-up"]), ["VIP", "GL!TCH", "follow-up"]);
  const csv = embedConversationsCsv([{
    visitor: "a".repeat(32), status: "qualified", name: "=CMD()", email: "a@example.com", phone: "+39 333 1234567",
    tags: ["VIP", "GL!TCH"], notes: "Line 1\nLine 2, \"quoted\"", sourceUrl: "https://glitchsociety.dev/", sourceMode: "floating",
    language: "it-IT", userAgent: "Chrome · macOS", consentAt: 1700000000000, consentUrl: "https://glitchsociety.dev/privacy",
    first: 1700000000000, last: 1700000060000, count: 2, visitorMessages: 1, agentMessages: 1, errorCount: 0,
    tokensIn: 120, tokensOut: 45, opener: "Ciao",
  }]);
  assert.ok(csv.startsWith("\uFEFFvisitor_id,status,name,email,phone,tags,notes,"), "UTF-8 BOM and CRM columns");
  assert.ok(csv.includes("'=CMD()"), "leading formula character neutralized");
  assert.ok(csv.includes("'+39 333 1234567"), "leading plus neutralized for spreadsheet safety");
  assert.ok(csv.includes('"Line 1\nLine 2, ""quoted"""'), "multiline and quoted notes RFC 4180 escaped");
  const crossCsv = embedConversationsCsv([{
    agentId: "ag_sarah", agentName: "=Sarah", visitor: "a".repeat(32), status: "new",
    name: "Zeno", email: "", phone: "3293523356", tags: [], notes: "",
    sourceUrl: "https://glitchsociety.dev/sarah", sourceMode: "inline", language: "it", userAgent: "Chrome · macOS",
    consentAt: 0, consentUrl: "", first: 0, last: 0, count: 2, visitorMessages: 1, agentMessages: 1, errorCount: 0, tokensIn: 10, tokensOut: 20, opener: "Ciao",
  }], { includeAgent: true });
  assert.ok(crossCsv.startsWith("\uFEFFagent_id,agent_name,visitor_id,"), "cross-agent CSV includes agent columns");
  assert.ok(crossCsv.includes("ag_sarah,'=Sarah,"), "cross-agent CSV protects agent_name formulas");
});

test("external conversations record full reasoning traces and support the CRM workflow (NOT-215)", async (t) => {
  let failNext = false;
  const ollama = await fakeOllama(async (body) => {
    const last = body.messages.at(-1).content;
    if (failNext) throw new Error("provider refused request");
    return {
      thinking: `Valuto la domanda del visitatore: ${last}`,
      content: `Ecco i dettagli per: ${last}`,
    };
  });
  const docker = fakeDocker();
  const app = startCora({
    home: tempHome(), host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", useResidentSubscriptions: false,
    cloudUrl: "https://usecora.test", cloudKey: keys.publicKey, cloudSpace: "embed-crm", sessionKey: "fixture-embed-crm", telegramToken: "",
    ollamaKey: "test-ollama-key", ollamaUrl: ollama.url, orcaKey: "",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse",
    botTokenFor: () => "", docker: docker.path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys", discordToken: "",
    embedMailDomain: async (domain) => !domain.endsWith(".invalid"),
  });
  await app.ready;
  t.after(async () => { await app.stop(); await ollama.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = async (who) => (await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass: signPass(keys.privateKey, { aud: "embed-crm.usecora.test", emailVerified: true, ...who }) })}`, { redirect: "manual" })).headers.get("set-cookie")?.split(";")[0] || "";
  const call = async (cookie, reqPath, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${reqPath}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  const jsonCall = async (cookie, reqPath, opts) => {
    const res = await call(cookie, reqPath, opts);
    return { status: res.status, data: res.text ? JSON.parse(res.text) : null };
  };
  const visit = async (reqPath, key, { method = "GET", body, headers = {} } = {}) => {
    const response = await fetch(`${base}${reqPath}`, {
      method,
      headers: {
        "x-cora": "1",
        "x-cora-visitor": key,
        "content-type": "application/json",
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };

  const owner = await login({ sub: "u_owner", email: "owner@example.com", name: "Owner", role: "owner" });
  await jsonCall(owner, "/api/access", { method: "PUT", body: { domains: ["example.com"] } });
  const member = await login({ sub: "u_member", email: "member@example.com", name: "Member", role: "member" });
  const agent = (await jsonCall(owner, "/api/agents", { method: "POST", body: { name: "Sarah", model: "ollama/llama3" } })).data;
  const embed = (await jsonCall(owner, `/api/agents/${agent.id}/embed`, {
    method: "PUT",
    body: {
      enabled: true,
      brief: "Evento GL!TCH Society il 12 dicembre a Ragusa.",
      ask: { name: "optional", email: "optional", phone: "optional" },
      privacyUrl: "https://glitchsociety.dev/privacy",
    },
  })).data;

  // 1. Visitor A submits details + asks a question -> trace recorded with thinking, prompt, system, tokens, and source metadata.
  const metaA = { "x-cora-embed-page": "https://glitchsociety.dev/talk", "x-cora-embed-mode": "floating", "x-cora-embed-lang": "it-IT" };
  assert.equal((await visit(`${embed.path}/visitor`, VISITOR_A, {
    method: "POST",
    headers: metaA,
    body: { name: "Marco Rossi", email: "marco@example.com", phone: "+39 333 1112233", consent: true },
  })).status, 200);
  assert.equal((await visit(`${embed.path}/messages`, VISITOR_A, { method: "POST", headers: metaA, body: { text: "A che ora inizia il talk?" } })).status, 201);
  await waitFor(async () => (await visit(`${embed.path}/messages`, VISITOR_A)).data.running === false);

  // 2. Visitor A triggers an error reply -> recorded in trace (status error) and hidden from public messages endpoint.
  failNext = true;
  assert.equal((await visit(`${embed.path}/messages`, VISITOR_A, { method: "POST", headers: metaA, body: { text: "Serve prenotazione?" } })).status, 201);
  await waitFor(async () => (await visit(`${embed.path}/messages`, VISITOR_A)).data.running === false);
  failNext = false;

  const publicA = (await visit(`${embed.path}/messages`, VISITOR_A)).data.messages;
  assert.equal(publicA.length, 4);
  assert.equal(publicA[1].traceId, undefined, "public messages never expose traceId");
  assert.equal(publicA[3].role, "error");
  assert.equal(publicA[3].content, "", "public messages never expose internal error text");

  // 3. Visitor B submits contact details only (no chat messages yet) -> still appears in CRM!
  assert.equal((await visit(`${embed.path}/visitor`, VISITOR_B, {
    method: "POST",
    headers: { "x-cora-embed-page": "https://glitchsociety.dev/contatti", "x-cora-embed-mode": "inline", "x-cora-embed-lang": "en-US" },
    body: { name: "Elena Verdi", email: "elena@example.com", consent: true },
  })).status, 200);

  // 4. Visitor C skips optional form and chats anonymously.
  assert.equal((await visit(`${embed.path}/visitor`, VISITOR_C, { method: "POST", body: {} })).status, 200);
  assert.equal((await visit(`${embed.path}/messages`, VISITOR_C, { method: "POST", headers: { "x-cora-embed-mode": "direct" }, body: { text: "Parole chiave segrete Ragusa" } })).status, 201);
  await waitFor(async () => (await visit(`${embed.path}/messages`, VISITOR_C)).data.running === false);

  // Check Ragionamento endpoints: traces recorded with kind=embed, thinking steps, tokens, visitorLabel, OTLP & usage!
  const agentTraces = (await jsonCall(owner, `/api/agents/${agent.id}/traces`)).data;
  assert.equal(agentTraces.length, 3, "2 turns for Marco (done + error) + 1 turn for anonymous visitor");
  assert.ok(agentTraces.every((tr) => tr.kind === "embed"));
  const marcoDone = agentTraces.find((tr) => tr.visitorLabel === "Marco Rossi" && tr.status === "done");
  const marcoErr = agentTraces.find((tr) => tr.visitorLabel === "Marco Rossi" && tr.status === "error");
  const anonTrace = agentTraces.find((tr) => !tr.visitorLabel && tr.status === "done");
  assert.ok(marcoDone && marcoErr && anonTrace);
  assert.ok(marcoDone.visitor && marcoDone.channelId === `embed:${marcoDone.visitor}`);
  assert.match(marcoErr.error, /provider refused request/);

  const fullTrace = (await jsonCall(owner, `/api/traces/${marcoDone.id}`)).data;
  assert.equal(fullTrace.kind, "embed");
  assert.equal(fullTrace.visitorLabel, "Marco Rossi");
  assert.equal(fullTrace.requestOrigin?.sourceUrl, "https://glitchsociety.dev/talk");
  assert.match(fullTrace.system, /Evento GL!TCH Society/);
  assert.match(fullTrace.prompt, /A che ora inizia il talk/);
  assert.ok(fullTrace.steps.some((step) => step.type === "thinking" && step.text.includes("A che ora inizia il talk")), "thinking steps captured in trace");
  assert.ok(fullTrace.tokensIn > 0 && fullTrace.tokensOut > 0, "tokens captured in trace");

  const otlp = (await jsonCall(owner, `/api/traces/${marcoDone.id}/otlp`)).data;
  const rootSpan = otlp.resourceSpans[0].scopeSpans[0].spans[0];
  assert.ok(rootSpan.attributes.some((a) => a.key === "cora.trace.kind" && a.value.stringValue === "embed"));

  const recentTraces = (await jsonCall(owner, "/api/traces")).data;
  assert.ok(recentTraces.some((tr) => tr.id === marcoDone.id && tr.visitorLabel === "Marco Rossi"));

  const usage = (await jsonCall(owner, "/api/usage")).data.usage;
  assert.ok(usage.some((row) => row.agentId === agent.id && (row.tokensIn + row.tokensOut) > 0), "embed token usage counted in /api/usage");

  // Check CRM list & KPI stats
  const crmAll = (await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations`)).data;
  assert.equal(crmAll.totalVisitors, 3, "includes form-only visitor Elena");
  assert.equal(crmAll.totalContacts, 2, "Marco + Elena have contact info");
  assert.equal(crmAll.totalErrors, 1);
  assert.equal(crmAll.byStatus.new, 3);
  assert.equal(crmAll.traceCount, 3);
  const elenaRow = crmAll.conversations.find((item) => item.email === "elena@example.com");
  const marcoRow = crmAll.conversations.find((item) => item.email === "marco@example.com");
  const anonRow = crmAll.conversations.find((item) => !item.email);
  assert.ok(elenaRow && elenaRow.count === 0 && elenaRow.sourceUrl === "https://glitchsociety.dev/contatti" && elenaRow.sourceMode === "inline");
  assert.ok(marcoRow && marcoRow.errorCount === 1 && marcoRow.sourceUrl === "https://glitchsociety.dev/talk" && marcoRow.sourceMode === "floating" && marcoRow.language === "it-IT" && marcoRow.userAgent === "Chrome · macOS");
  assert.ok(anonRow && anonRow.sourceMode === "direct");

  // Check full CRM dossier
  const dossier = (await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations/${marcoRow.visitor}`)).data;
  assert.equal(dossier.messages.length, 4);
  assert.equal(dossier.messages[1].traceId, marcoDone.id);
  assert.equal(dossier.messages[3].traceId, marcoErr.id);
  assert.match(dossier.messages[3].content, /provider refused request/, "owner sees the real error detail");
  assert.equal(dossier.traces.length, 2);
  assert.ok(dossier.traces[0].steps.some((step) => step.type === "thinking"));
  assert.equal(dossier.profile.consentUrl, "https://glitchsociety.dev/privacy");

  // Check CRM PATCH: stage, notes, tags, and promoting anonymous visitor to named contact
  assert.equal((await jsonCall(member, `/api/agents/${agent.id}/embed/conversations/${marcoRow.visitor}`, { method: "PATCH", body: { status: "qualified" } })).status, 403);
  assert.equal((await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations/${marcoRow.visitor}`, { method: "PATCH", body: { status: "bogus" } })).status, 400);
  assert.equal((await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations/${marcoRow.visitor}`, { method: "PATCH", body: { email: "bad-email" } })).status, 400);

  const patchedMarco = (await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations/${marcoRow.visitor}`, {
    method: "PATCH",
    body: { status: "qualified", notes: "Interessato al talk, mandare locandina", tags: ["GL!TCH", "VIP", "vip"] },
  })).data;
  assert.equal(patchedMarco.profile.status, "qualified");
  assert.equal(patchedMarco.profile.notes, "Interessato al talk, mandare locandina");
  assert.deepEqual(patchedMarco.profile.tags, ["GL!TCH", "VIP"]);

  const promotedAnon = (await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations/${anonRow.visitor}`, {
    method: "PATCH",
    body: { name: "Luca Bianchi", status: "contacted", notes: "Identificato via chat" },
  })).data;
  assert.equal(promotedAnon.profile.name, "Luca Bianchi");
  assert.equal(promotedAnon.profile.status, "contacted");

  // Updated CRM name reflects immediately in Ragionamento trace visitorLabel!
  const refreshedAnonTrace = (await jsonCall(owner, `/api/traces/${anonTrace.id}`)).data;
  assert.equal(refreshedAnonTrace.visitorLabel, "Luca Bianchi");

  // Check CRM filters (status, hasContact, tag, full-text message body search)
  assert.equal((await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations?status=qualified`)).data.conversations.length, 1);
  assert.equal((await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations?tag=vip`)).data.conversations.length, 1);
  assert.equal((await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations?hasContact=1`)).data.conversations.length, 3);
  const byMessageBody = (await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations?q=segrete`)).data.conversations;
  assert.equal(byMessageBody.length, 1);
  assert.equal(byMessageBody[0].name, "Luca Bianchi");

  // Check CSV export
  const csvRes = await call(owner, `/api/agents/${agent.id}/embed/conversations/export.csv?status=qualified`);
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get("content-type"), /^text\/csv/);
  assert.match(csvRes.text, /Marco Rossi/);
  assert.doesNotMatch(csvRes.text, /Elena Verdi/);

  // Check DELETE cleans messages, profile, and traces for that visitor only
  assert.equal((await jsonCall(member, `/api/agents/${agent.id}/embed/conversations/${marcoRow.visitor}`, { method: "DELETE" })).status, 403);
  assert.equal((await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations/${marcoRow.visitor}`, { method: "DELETE" })).status, 200);
  assert.equal((await jsonCall(owner, `/api/agents/${agent.id}/embed/conversations/${marcoRow.visitor}`)).status, 404);
  assert.equal((await jsonCall(owner, `/api/traces/${marcoDone.id}`)).status, 404, "deleted conversation removes its embed traces too");
  const remainingTraces = (await jsonCall(owner, `/api/agents/${agent.id}/traces`)).data;
  assert.equal(remainingTraces.length, 1, "other visitors' traces remain untouched");
  assert.equal(remainingTraces[0].id, anonTrace.id);
  assert.deepEqual(EMBED_STATUSES, ["new", "contacted", "qualified", "closed", "archived"]);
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
  assert.equal(embedShowHeader({}, ""), true);
  assert.equal(embedShowHeader({ showHeader: false }, ""), false);
  assert.equal(embedShowHeader({ showHeader: true }, "0"), false);
  assert.equal(embedShowHeader({ showHeader: true }, "false"), false);
  assert.equal(embedShowHeader({ showHeader: false }, "1"), true);
  assert.equal(embedShowHeader({ showHeader: false }, "true"), true);
  assert.equal(embedShowHeader({ showHeader: false }, "invalid"), false);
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

test("cross-agent external conversations API, state badge summary, CSV export, and owner isolation (NOT-236)", async (t) => {
  const f = await knowledgeWorld({ embedMailDomain: async () => true });
  t.after(f.close);
  f.app.boxes.inspect = async () => ({ exists: false });
  f.state.answer = (body) => ({ content: `Risposta: ${body.messages.at(-1).content}` });

  const visit = async (path, visitor, { method = "GET", body, headers = {} } = {}) => {
    const response = await fetch(`${f.base}${path}`, {
      method,
      headers: { "X-Cora": "1", "X-Cora-Visitor": visitor, "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };

  const sarah = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Sarah Connor", model: "ollama/test-model", tools: false } })).data;
  const support = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Support Desk", model: "ollama/test-model", tools: false } })).data;
  const bobBot = (await f.request(f.bob, "/api/agents", { method: "POST", body: { name: "Bob Private", model: "ollama/test-model", tools: false } })).data;

  const sarahEmbed = (await f.request(f.alice, `/api/agents/${sarah.id}/embed`, { method: "PUT", body: { enabled: true, ask: { name: "optional", phone: "optional", email: "off" } } })).data;
  const supportEmbed = (await f.request(f.alice, `/api/agents/${support.id}/embed`, { method: "PUT", body: { enabled: true, ask: { name: "optional", email: "optional", phone: "off" } } })).data;
  const bobEmbed = (await f.request(f.bob, `/api/agents/${bobBot.id}/embed`, { method: "PUT", body: { enabled: true } })).data;

  // Internal chat message on Sarah must NEVER leak into /api/embed/conversations.
  await f.request(f.alice, `/api/rooms/web-${sarah.id}/messages`, { method: "POST", body: { text: "INTERNAL_PRIVATE_CHAT_ONLY" } });

  // External conversation 1 on Sarah
  await visit(`${sarahEmbed.path}/visitor`, VISITOR_A, { method: "POST", body: { name: "Davide", phone: "+39 333 176 9430", consent: true } });
  await visit(`${sarahEmbed.path}/messages`, VISITOR_A, { method: "POST", body: { text: "Come funziona l'evento del 12 dicembre?" } });
  await waitFor(async () => (await visit(`${sarahEmbed.path}/messages`, VISITOR_A)).data.messages.some((m) => m.role === "agent"));

  // External conversation 2 on Support Desk
  await visit(`${supportEmbed.path}/visitor`, VISITOR_B, { method: "POST", body: { name: "Elena", email: "elena@example.com", consent: true } });
  await visit(`${supportEmbed.path}/messages`, VISITOR_B, { method: "POST", body: { text: "Vorrei info sul piano enterprise" } });
  await waitFor(async () => (await visit(`${supportEmbed.path}/messages`, VISITOR_B)).data.messages.some((m) => m.role === "agent"));

  // External conversation 3 on Bob's private agent
  await visit(`${bobEmbed.path}/messages`, VISITOR_C, { method: "POST", body: { text: "BOB_SECRET_EXTERNAL_MESSAGE" } });
  await waitFor(async () => (await visit(`${bobEmbed.path}/messages`, VISITOR_C)).data.messages.some((m) => m.role === "agent"));

  // /api/state exposes sidebar summary scoped strictly to manageable agents
  const aliceState = (await f.request(f.alice, "/api/state")).data;
  assert.deepEqual(aliceState.externalConversations, { total: 2, new: 2, enabledAgents: 2 });
  const bobState = (await f.request(f.bob, "/api/state")).data;
  assert.deepEqual(bobState.externalConversations, { total: 1, new: 1, enabledAgents: 1 });

  // Cross-agent list for Alice: only Sarah + Support, never Bob, never internal messages
  const allAlice = (await f.request(f.alice, "/api/embed/conversations")).data;
  assert.equal(allAlice.totalVisitors, 2);
  assert.equal(allAlice.totalContacts, 2);
  assert.equal(allAlice.byStatus.new, 2);
  assert.equal(allAlice.agents.length, 2);
  assert.deepEqual(allAlice.agents.map((a) => a.name), ["Sarah Connor", "Support Desk"]);
  assert.equal(allAlice.conversations.length, 2);
  assert.doesNotMatch(JSON.stringify(allAlice), /INTERNAL_PRIVATE_CHAT_ONLY|BOB_SECRET_EXTERNAL_MESSAGE/);
  const davideRow = allAlice.conversations.find((c) => c.name === "Davide");
  const elenaRow = allAlice.conversations.find((c) => c.name === "Elena");
  assert.equal(davideRow.agentId, sarah.id);
  assert.equal(davideRow.agentName, "Sarah Connor");
  assert.equal(elenaRow.agentId, support.id);
  assert.equal(elenaRow.agentName, "Support Desk");

  // Filter by agentId, agent name query, and message body
  const onlySarah = (await f.request(f.alice, `/api/embed/conversations?agentId=${sarah.id}`)).data;
  assert.equal(onlySarah.totalVisitors, 1);
  assert.equal(onlySarah.conversations.length, 1);
  assert.equal(onlySarah.conversations[0].name, "Davide");
  assert.equal(onlySarah.agents.length, 2, "agent selector keeps all manageable embed agents");

  const byAgentName = (await f.request(f.alice, "/api/embed/conversations?q=Support")).data;
  assert.equal(byAgentName.conversations.length, 1);
  assert.equal(byAgentName.conversations[0].name, "Elena");

  const byBody = (await f.request(f.alice, "/api/embed/conversations?q=enterprise")).data;
  assert.equal(byBody.conversations.length, 1);
  assert.equal(byBody.conversations[0].name, "Elena");

  // Isolation: Alice cannot filter to Bob's agent; missing agent returns 404
  assert.equal((await f.request(f.alice, `/api/embed/conversations?agentId=${bobBot.id}`)).status, 403);
  assert.equal((await f.request(f.alice, "/api/embed/conversations?agentId=ag_doesnotexist")).status, 404);
  assert.equal((await f.request(f.alice, `/api/embed/conversations/export.csv?agentId=${bobBot.id}`)).status, 403);

  // Stage update lowers /api/state externalConversations.new immediately
  const patched = await f.request(f.alice, `/api/agents/${sarah.id}/embed/conversations/${davideRow.visitor}`, {
    method: "PATCH",
    body: { status: "qualified", tags: ["vip"] },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.agentId, sarah.id);
  assert.equal((await f.request(f.alice, "/api/state")).data.externalConversations.new, 1);

  // Cross-agent CSV export includes agent columns, respects filters, excludes Bob
  const csvRes = await fetch(`${f.base}/api/embed/conversations/export.csv?status=qualified`, { headers: { ...f.alice.headers, "X-Cora": "1" } });
  assert.equal(csvRes.status, 200);
  const csvBuf = Buffer.from(await csvRes.arrayBuffer());
  assert.deepEqual([...csvBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM bytes");
  const csvText = csvBuf.toString("utf8");
  assert.ok(csvText.startsWith("\uFEFFagent_id,agent_name,visitor_id,"));
  assert.match(csvText, /Sarah Connor/);
  assert.match(csvText, /Davide/);
  assert.doesNotMatch(csvText, /Elena|BOB_SECRET_EXTERNAL_MESSAGE/);
});

test("embed initial loading markup, server-served theme.css, locale selection, and floating widget theme (NOT-249)", async (t) => {
  // Pure helpers: dark vs light theme CSS, deterministic hash, and locale resolution
  const darkTheme = { accent: "#ff6a38", background: "#080808", card: "#141414", text: "#ebebeb", displayFont: "IBM Plex Mono", bodyFont: "system-ui" };
  const darkCss = embedThemeCss(darkTheme);
  assert.match(darkCss, /--cobalt:#ff6a38/);
  assert.match(darkCss, /--paper:#080808/);
  assert.match(darkCss, /--card:#141414/);
  assert.match(darkCss, /--ink:#ebebeb/);
  assert.match(darkCss, /--red:#ff9b8f/);
  assert.match(darkCss, /color-scheme:dark/);
  assert.match(darkCss, /--display:"IBM Plex Mono", monospace/);

  const lightCss = embedThemeCss({ accent: "#264cd6", background: "#f5f3ec", card: "#ffffff", text: "#0f1a3d" });
  assert.match(lightCss, /--red:#b42318/);
  assert.match(lightCss, /color-scheme:light/);
  assert.notEqual(embedThemeHash(darkTheme), embedThemeHash({ ...darkTheme, accent: "#264cd6" }));

  assert.equal(embedLocale("it-IT,it;q=0.9,en;q=0.8", "en"), "it");
  assert.equal(embedLocale("fr-FR,fr;q=0.9", "de"), "de");
  assert.equal(embedLocale("", ""), "en");

  const f = await knowledgeWorld({ embedMailDomain: async () => true });
  t.after(f.close);
  f.app.boxes.inspect = async () => ({ exists: false });
  const agent = (await f.request(f.alice, "/api/agents", { method: "POST", body: { name: "Sarah Connor", model: "ollama/test-model", tools: false, language: "it" } })).data;
  const saved = await f.request(f.alice, `/api/agents/${agent.id}/embed`, {
    method: "PUT",
    body: { enabled: true, domains: ["example.com"], theme: darkTheme },
  });
  assert.equal(saved.status, 200);
  const token = saved.data.token;
  const expectedHash = embedThemeHash(saved.data.theme);

  // Initial HTML includes em-loading, aria-busy, localized loader/composer text, disabled controls, and hashed theme.css link
  const pageRes = await fetch(`${f.base}/embed/${token}?header=0`, { headers: { "Accept-Language": "it-IT,it;q=0.9" } });
  assert.equal(pageRes.status, 200);
  const csp = pageRes.headers.get("content-security-policy") || "";
  assert.match(csp, /style-src 'self' https:\/\/fonts\.googleapis\.com/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  const html = await pageRes.text();
  assert.match(html, /class="pv em em-loading em-no-header" id="pv" aria-busy="true"/);
  assert.match(html, /<html lang="it">/);
  assert.match(html, /id="em-loader"[^>]*role="status"/);
  assert.match(html, /Caricamento della chat…/);
  assert.match(html, /<textarea id="pv-input"[^>]*disabled>/);
  assert.match(html, /<button type="submit" id="pv-send" disabled>Invia<\/button>/);
  assert.ok(html.includes(`<link id="em-theme" rel="stylesheet" href="/embed/${token}/theme.css?v=${expectedHash}">`));

  // Hashed theme.css is immutable; unversioned theme.css is no-store; unknown token is 404; POST is 405
  const cssVersioned = await fetch(`${f.base}/embed/${token}/theme.css?v=${expectedHash}`);
  assert.equal(cssVersioned.status, 200);
  assert.match(cssVersioned.headers.get("content-type") || "", /^text\/css/);
  assert.match(cssVersioned.headers.get("cache-control") || "", /immutable/);
  assert.equal(await cssVersioned.text(), embedThemeCss(saved.data.theme));

  const cssUnversioned = await fetch(`${f.base}/embed/${token}/theme.css`);
  assert.equal(cssUnversioned.status, 200);
  assert.equal(cssUnversioned.headers.get("cache-control"), "no-store");

  const cssPost = await fetch(`${f.base}/embed/${token}/theme.css`, { method: "POST" });
  assert.equal(cssPost.status, 405);

  const cssMissing = await fetch(`${f.base}/embed/aaaaaaaaaaaaaaaaaaaaaaaa/theme.css`);
  assert.equal(cssMissing.status, 404);

  // Floating widget includes theme background/text and loading overlay markup
  const widgetRes = await fetch(`${f.base}/embed/${token}/widget.js`);
  assert.equal(widgetRes.status, 200);
  const widgetJs = await widgetRes.text();
  assert.match(widgetJs, /"background":"#080808"/);
  assert.match(widgetJs, /"text":"#ebebeb"/);
  assert.match(widgetJs, /frame-loading/);
});
