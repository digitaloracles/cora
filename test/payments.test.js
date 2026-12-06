import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { passKeys, signPass } from "../src/pass.js";
import { classifyStripeKey, encodeStripeForm, toMinorUnits, verifyStripeSignature } from "../src/stripe-api.js";
import { fakeDocker, fakeOllama, tempHome } from "./helpers.js";

const keys = passKeys("fixture-payments-signing-seed-0123456789abcdef");
const VISITOR_A = "a".repeat(40);
const VISITOR_B = "b".repeat(40);
const TEST_SK = "sk_test_51CoraFixtureKey0123456789abcdef";
const TEST_RK = "rk_test_51CoraRestricted0123456789abcdef";
const TEST_WHSEC = "whsec_CoraFixtureWebhookSecret0123456789";

function signStripeWebhook(raw, secret, ts = Math.floor(Date.now() / 1000)) {
  const sig = createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

/** Local fake Stripe REST v1 server implementing the endpoints used by Cora Payments & Embed Paywall. */
async function fakeStripe() {
  let seq = 1;
  const state = {
    validKeys: new Set([TEST_SK, TEST_RK]),
    revokedKeys: new Set(),
    chargesEnabled: true,
    restrictedDeny: new Set(["/subscriptions"]),
    products: new Map(),
    prices: new Map(),
    sessions: new Map(),
    paymentLinks: new Map(),
    customers: new Map(),
    subscriptions: new Map(),
    paymentIntents: [],
    refunds: [],
    calls: [],
  };

  const parseForm = (raw) => {
    const out = {};
    const params = new URLSearchParams(raw);
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/v1/, "");
    const auth = String(req.headers.authorization || "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const form = req.method === "POST" ? parseForm(rawBody) : Object.fromEntries(url.searchParams.entries());
    state.calls.push({ method: req.method, path, form, token });

    const reply = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (!state.validKeys.has(token) || state.revokedKeys.has(token)) {
      return reply(401, { error: { type: "authentication_error", message: "Invalid API Key provided" } });
    }
    if (token === TEST_RK && state.restrictedDeny.has(path)) {
      return reply(403, { error: { type: "permission_error", message: `Restricted key lacks permission for ${path}` } });
    }

    if (path === "/account" && req.method === "GET") {
      return reply(200, {
        id: "acct_cora_fixture",
        country: "IT",
        default_currency: "eur",
        charges_enabled: state.chargesEnabled,
        payouts_enabled: state.chargesEnabled,
        details_submitted: true,
        business_profile: { name: "Cora Studio Test" },
      });
    }
    if (path === "/balance" && req.method === "GET") {
      return reply(200, { object: "balance", livemode: token.includes("_live_"), available: [{ amount: 12500, currency: "eur" }], pending: [] });
    }
    if (path === "/checkout/sessions" && req.method === "GET") {
      return reply(200, { object: "list", data: [...state.sessions.values()].slice(0, Number(form.limit) || 10) });
    }
    if (path === "/checkout/sessions" && req.method === "POST") {
      const id = `cs_test_${String(seq++).padStart(12, "0")}`;
      const metadata = {};
      for (const [k, v] of Object.entries(form)) {
        const m = /^metadata\[([^\]]+)\]$/.exec(k);
        if (m) metadata[m[1]] = v;
      }
      const session = {
        id,
        object: "checkout.session",
        mode: form.mode || "payment",
        status: "open",
        payment_status: "unpaid",
        livemode: false,
        url: `https://checkout.stripe.test/c/pay/${id}`,
        customer_email: form.customer_email || "",
        customer_details: { email: form.customer_email || "", name: "" },
        amount_total: Number(form["line_items[0][price_data][unit_amount]"]) || 0,
        currency: form["line_items[0][price_data][currency]"] || "eur",
        payment_intent: `pi_test_${String(seq++).padStart(12, "0")}`,
        metadata,
        success_url: form.success_url || "",
        cancel_url: form.cancel_url || "",
      };
      state.sessions.set(id, session);
      return reply(200, session);
    }
    const sessMatch = /^\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(path);
    if (sessMatch && req.method === "GET") {
      const found = state.sessions.get(sessMatch[1]);
      return found ? reply(200, found) : reply(404, { error: { message: "No such checkout.session" } });
    }
    if (path === "/products" && req.method === "GET") {
      return reply(200, { object: "list", data: [...state.products.values()] });
    }
    if (path === "/products" && req.method === "POST") {
      const id = `prod_test_${seq++}`;
      const prod = { id, object: "product", name: form.name, description: form.description || "", active: true };
      state.products.set(id, prod);
      return reply(200, prod);
    }
    if (path === "/prices" && req.method === "POST") {
      const id = `price_test_${seq++}`;
      const price = {
        id,
        object: "price",
        product: form.product,
        currency: form.currency,
        unit_amount: Number(form.unit_amount),
        recurring: form["recurring[interval]"] ? { interval: form["recurring[interval]"], interval_count: Number(form["recurring[interval_count]"] || 1) } : null,
      };
      state.prices.set(id, price);
      return reply(200, price);
    }
    const priceMatch = /^\/prices\/(price_[A-Za-z0-9_]+)$/.exec(path);
    if (priceMatch && req.method === "GET") {
      const found = state.prices.get(priceMatch[1]);
      return found ? reply(200, found) : reply(404, { error: { message: "No such price" } });
    }
    if (path === "/payment_links" && req.method === "GET") {
      let data = [...state.paymentLinks.values()];
      if (form.active === "true") data = data.filter((l) => l.active);
      if (form.active === "false") data = data.filter((l) => !l.active);
      return reply(200, { object: "list", data });
    }
    if (path === "/payment_links" && req.method === "POST") {
      const id = `plink_test_${seq++}`;
      const price = state.prices.get(form["line_items[0][price]"]);
      const prod = price ? state.products.get(price.product) : null;
      const link = {
        id,
        object: "payment_link",
        active: true,
        livemode: false,
        url: `https://buy.stripe.test/${id}`,
        line_items: { data: [{ description: prod?.name || id, price }] },
        metadata: { cora_created_by: form["metadata[cora_created_by]"] || "" },
      };
      state.paymentLinks.set(id, link);
      return reply(200, link);
    }
    const plMatch = /^\/payment_links\/(plink_[A-Za-z0-9_]+)$/.exec(path);
    if (plMatch && req.method === "POST") {
      const found = state.paymentLinks.get(plMatch[1]);
      if (!found) return reply(404, { error: { message: "No such payment link" } });
      if (form.active !== undefined) found.active = form.active === "true";
      return reply(200, found);
    }
    if (path === "/customers" && req.method === "GET") {
      let data = [...state.customers.values()];
      if (form.email) data = data.filter((c) => c.email === form.email);
      return reply(200, { object: "list", data });
    }
    if (path === "/customers" && req.method === "POST") {
      const id = `cus_test_${seq++}`;
      const cust = { id, object: "customer", email: form.email || "", name: form.name || "", phone: form.phone || "", created: Math.floor(Date.now() / 1000) };
      state.customers.set(id, cust);
      return reply(200, cust);
    }
    if (path === "/subscriptions" && req.method === "GET") {
      let data = [...state.subscriptions.values()].map((sub) => ({
        ...sub,
        customer: state.customers.get(sub.customer) || sub.customer,
      }));
      if (form.customer) data = data.filter((s) => (s.customer?.id || s.customer) === form.customer);
      if (form.status && form.status !== "all") data = data.filter((s) => s.status === form.status);
      return reply(200, { object: "list", data });
    }
    if (path === "/subscriptions" && req.method === "POST") {
      const id = `sub_test_${seq++}`;
      const price = state.prices.get(form["items[0][price]"]);
      const sub = {
        id,
        object: "subscription",
        status: form.collection_method === "send_invoice" ? "incomplete" : "active",
        cancel_at_period_end: false,
        customer: form.customer,
        items: { data: [{ price }] },
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        latest_invoice: { id: `in_test_${seq++}`, hosted_invoice_url: `https://invoice.stripe.test/i/${id}` },
        metadata: { cora_created_by: form["metadata[cora_created_by]"] || "" },
      };
      state.subscriptions.set(id, sub);
      return reply(200, sub);
    }
    const subMatch = /^\/subscriptions\/(sub_[A-Za-z0-9_]+)$/.exec(path);
    if (subMatch && (req.method === "POST" || req.method === "DELETE")) {
      const found = state.subscriptions.get(subMatch[1]);
      if (!found) return reply(404, { error: { message: "No such subscription" } });
      if (req.method === "DELETE") found.status = "canceled";
      else if (form.cancel_at_period_end === "true") found.cancel_at_period_end = true;
      return reply(200, found);
    }
    if (path === "/payment_intents" && req.method === "GET") {
      return reply(200, { object: "list", data: state.paymentIntents });
    }
    if (path === "/refunds" && req.method === "POST") {
      const refund = { id: `re_test_${seq++}`, status: "succeeded", amount: Number(form.amount) || 5000, currency: "eur" };
      state.refunds.push(refund);
      return reply(200, refund);
    }
    return reply(404, { error: { message: `Unhandled fake Stripe endpoint: ${req.method} ${path}` } });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  return { url, state, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("stripe-api helpers: key classification, nested form encoding, minor units, webhook signature", () => {
  assert.deepEqual(classifyStripeKey(TEST_SK), { valid: true, keyType: "secret", mode: "test", hint: "sk_test_…cdef" });
  assert.deepEqual(classifyStripeKey(TEST_RK), { valid: true, keyType: "restricted", mode: "test", hint: "rk_test_…cdef" });
  assert.equal(classifyStripeKey("pk_live_1234567890123456").valid, false);
  assert.equal(classifyStripeKey("not-a-key").valid, false);

  const encoded = encodeStripeForm({
    mode: "payment",
    allow_promotion_codes: true,
    line_items: [{ quantity: 1, price_data: { currency: "eur", unit_amount: 5000 } }],
  });
  assert.match(encoded, /line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=5000/);
  assert.match(encoded, /allow_promotion_codes=true/);

  assert.equal(toMinorUnits(50, "eur"), 5000);
  assert.equal(toMinorUnits(19.99, "usd"), 1999);
  assert.equal(toMinorUnits(1500, "jpy"), 1500);

  const payload = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });
  const now = 1765000000;
  const goodSig = signStripeWebhook(payload, TEST_WHSEC, now);
  assert.equal(verifyStripeSignature(payload, goodSig, TEST_WHSEC, { nowSec: now + 30 }), true);
  assert.equal(verifyStripeSignature(payload, goodSig, TEST_WHSEC, { nowSec: now + 600 }), false, "expired timestamp rejected");
  assert.equal(verifyStripeSignature(payload + " ", goodSig, TEST_WHSEC, { nowSec: now }), false, "tampered payload rejected");
  assert.equal(verifyStripeSignature(payload, `t=${now},v1=${"0".repeat(64)},${goodSig.split(",")[1]}`, TEST_WHSEC, { nowSec: now }), true, "multiple v1 signatures supported");
});

test("Stripe settings health check, Embed paywall (lifetime email + timed 24h + webhooks), dashboard, and agent stripe_* tools + built-in skill", async (t) => {
  const stripe = await fakeStripe();
  let llmCalls = 0;
  const ollama = await fakeOllama(async (body) => { llmCalls++; return { content: `Risposta a: ${body.messages.at(-1).content}` }; });
  const docker = fakeDocker();
  const sentEmails = [];

  const app = startCora({
    home: tempHome(),
    host: "127.0.0.1",
    port: 0,
    insecureCookies: true,
    adminPassword: "fixture-password",
    useResidentSubscriptions: false,
    cloudUrl: "https://usecora.test",
    cloudKey: keys.publicKey,
    cloudSpace: "pay",
    sessionKey: "fixture-payments-session-key-0123456789",
    telegramToken: "",
    ollamaKey: "test-ollama-key",
    ollamaUrl: ollama.url,
    orcaKey: "",
    claudeBin: "/missing/claude",
    codexBin: "/missing/codex",
    hermesBin: "/missing/hermes",
    grokBin: "/missing/grok",
    museBin: "/missing/muse",
    botTokenFor: () => "",
    docker: docker.path,
    startBoxes: false,
    schedulerTickMs: 3600000,
    ownerInstructions: "/missing/instructions",
    sshAuthorizedKeys: "/missing/keys",
    discordToken: "",
    stripeApi: stripe.url,
    paymentsEmailSender: async (mail) => { sentEmails.push(mail); },
    embedMailDomain: async () => true,
  });
  await app.ready;
  t.after(async () => { await app.stop(); await ollama.close(); await stripe.close(); });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = async (who) => (await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass: signPass(keys.privateKey, { aud: "pay.usecora.test", emailVerified: true, ...who }) })}`, { redirect: "manual" })).headers.get("set-cookie")?.split(";")[0] || "";
  const api = async (cookie, path, { method = "GET", body, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), "X-Cora": "1", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
    });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data };
  };

  const owner = await login({ sub: "u_owner", role: "owner", email: "owner@example.com", name: "Owner" });
  await api(owner, "/api/access", { method: "PUT", body: { domains: ["example.com"] } });
  const member = await login({ sub: "u_member", role: "member", email: "member@example.com", name: "Member" });

  // Non-owner cannot access /api/payments
  assert.equal((await api(member, "/api/payments")).status, 403);

  // Create two agents: one normal, one sealed
  const ag1 = (await api(owner, "/api/agents", { method: "POST", body: { name: "Sarah", model: "ollama/test", enabled: true, tools: false } })).data;
  const agSealed = (await api(owner, "/api/agents", { method: "POST", body: { name: "VaultBot", model: "ollama/test", enabled: true, tools: false, sealed: true } })).data;

  // Cannot enable embed paywall before Stripe is connected
  const prePw = await api(owner, `/api/agents/${ag1.id}/embed`, { method: "PUT", body: { enabled: true, paywall: { enabled: true, mode: "lifetime", amountCents: 1500, currency: "eur" } } });
  assert.equal(prePw.status, 409);

  // Bad Stripe key is rejected before saving
  const badKey = await api(owner, "/api/payments/stripe", { method: "PUT", body: { apiKey: "sk_test_invalidkey1234567890" } });
  assert.equal(badKey.status, 400);
  assert.equal((await api(owner, "/api/payments/stripe")).data.configured, false);

  // Restricted key missing subscriptions shows degraded health with clear warning
  const rkRes = await api(owner, "/api/payments/stripe", { method: "PUT", body: { apiKey: TEST_RK } });
  assert.equal(rkRes.status, 200);
  assert.equal(rkRes.data.health.status, "degraded");
  assert.ok(rkRes.data.health.warnings.includes("missing_subscriptions_permission"));

  // Connect healthy full test key + webhook secret
  const okRes = await api(owner, "/api/payments/stripe", { method: "PUT", body: { apiKey: TEST_SK, webhookSecret: TEST_WHSEC } });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.data.configured, true);
  assert.equal(okRes.data.mode, "test");
  assert.equal(okRes.data.keyHint, "sk_test_…cdef");
  assert.equal(okRes.data.webhookConfigured, true);
  assert.equal(okRes.data.health.status, "healthy");
  assert.equal(okRes.data.health.accountName, "Cora Studio Test");
  assert.ok(!JSON.stringify(okRes.data).includes(TEST_SK), "secret key never returned in plaintext");
  assert.ok(!JSON.stringify(okRes.data).includes(TEST_WHSEC), "webhook secret never returned in plaintext");

  // 1. EMBED PAYWALL: LIFETIME + ACCESS EMAIL
  const embSave = await api(owner, `/api/agents/${ag1.id}/embed`, {
    method: "PUT",
    body: { enabled: true, paywall: { enabled: true, mode: "lifetime", amountCents: 1500, currency: "eur", title: "Sblocca Sarah" } },
  });
  assert.equal(embSave.status, 200);
  const token = embSave.data.token;
  assert.ok(token);

  const pubState = await api("", `/embed/${token}/state`);
  assert.equal(pubState.status, 200);
  assert.equal(pubState.data.paywall.enabled, true);
  assert.equal(pubState.data.paywall.mode, "lifetime");
  assert.equal(pubState.data.paywall.amountCents, 1500);

  // Visitor A blocked with 402 before paying; LLM never called
  const blocked = await api("", `/embed/${token}/messages`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_A }, body: { text: "Ciao!" } });
  assert.equal(blocked.status, 402);
  assert.equal(blocked.data.error, "paywall");
  assert.equal(llmCalls, 0);

  // Visitor A starts checkout
  const co = await api("", `/embed/${token}/paywall/checkout`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_A }, body: { email: "giulia@example.com" } });
  assert.equal(co.status, 201);
  assert.ok(co.data.checkoutUrl.includes(co.data.sessionId));

  // Mark session paid on fake Stripe and verify synchronously
  const sess = stripe.state.sessions.get(co.data.sessionId);
  sess.payment_status = "paid";
  sess.status = "complete";
  sess.customer_details = { email: "giulia@example.com", name: "Giulia" };

  const verified = await api("", `/embed/${token}/paywall/verify`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_A }, body: { sessionId: co.data.sessionId } });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.paid, true);
  assert.equal(verified.data.access.unlocked, true);
  assert.equal(verified.data.emailStatus, "sent");
  assert.match(verified.data.accessCode, /^cp_/);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, "giulia@example.com");
  assert.ok(sentEmails[0].link.includes(`?access=${verified.data.accessCode}`));

  // Visitor A can now send messages
  const sentMsg = await api("", `/embed/${token}/messages`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_A }, body: { text: "Ciao Sarah!" } });
  assert.equal(sentMsg.status, 201);

  // Visitor B (second device) redeems access link -> unlocked too!
  const redeemed = await api("", `/embed/${token}/paywall/redeem`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_B }, body: { code: sentEmails[0].link } });
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.data.access.unlocked, true);
  const sentMsgB = await api("", `/embed/${token}/messages`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_B }, body: { text: "Ciao dal telefono!" } });
  assert.equal(sentMsgB.status, 201);

  // Resend access email works for active email and stays generic for unknown email
  assert.equal((await api("", `/embed/${token}/paywall/resend`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_B }, body: { email: "giulia@example.com" } })).status, 200);
  assert.equal(sentEmails.length, 2);
  assert.equal((await api("", `/embed/${token}/paywall/resend`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_B }, body: { email: "nobody@example.com" } })).status, 200);
  assert.equal(sentEmails.length, 2);

  // Owner revokes pass -> both Visitor A and Visitor B blocked immediately
  const listAcc = await api(owner, "/api/payments/access");
  assert.equal(listAcc.data.items.length, 1);
  const passId = listAcc.data.items[0].id;
  assert.equal((await api(owner, `/api/payments/access/${passId}/revoke`, { method: "POST" })).status, 200);
  assert.equal((await api("", `/embed/${token}/messages`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_A }, body: { text: "Ancora?" } })).status, 402);
  assert.equal((await api("", `/embed/${token}/messages`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_B }, body: { text: "Ancora?" } })).status, 402);

  // 2. EMBED PAYWALL: TIMED (24h) + STRIPE WEBHOOK + EXPIRATION + REFUND
  await api(owner, `/api/agents/${ag1.id}/embed`, {
    method: "PUT",
    body: { enabled: true, paywall: { enabled: true, mode: "timed", durationHours: 24, amountCents: 500, currency: "eur" } },
  });
  const co2 = await api("", `/embed/${token}/paywall/checkout`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_A }, body: { email: "luca@example.com" } });
  assert.equal(co2.status, 201);
  const sess2 = stripe.state.sessions.get(co2.data.sessionId);

  // Bad webhook signature rejected
  const whPayload = JSON.stringify({
    id: "evt_test_1",
    type: "checkout.session.completed",
    data: { object: { ...sess2, payment_status: "paid", status: "complete", customer_details: { email: "luca@example.com", name: "Luca" } } },
  });
  assert.equal((await api("", "/webhooks/stripe", { method: "POST", headers: { "Stripe-Signature": "t=1,v1=0000" }, body: whPayload })).status, 400);

  // Valid signed webhook unlocks timed 24h access
  const whOk = await api("", "/webhooks/stripe", { method: "POST", headers: { "Stripe-Signature": signStripeWebhook(whPayload, TEST_WHSEC) }, body: whPayload });
  assert.equal(whOk.status, 200);
  const msgsAfterWh = await api("", `/embed/${token}/messages`, { headers: { "X-Cora-Visitor": VISITOR_A } });
  assert.equal(msgsAfterWh.data.access.unlocked, true);
  assert.equal(msgsAfterWh.data.access.mode, "timed");
  assert.ok(msgsAfterWh.data.access.remainingMs > 23 * 3600000);

  // Simulate expiration -> blocked with paywall_expired
  app.store.db.prepare("UPDATE embed_payments SET expires_at = ? WHERE stripe_session_id = ?").run(Date.now() - 1000, co2.data.sessionId);
  const expiredResp = await api("", `/embed/${token}/messages`, { method: "POST", headers: { "X-Cora-Visitor": VISITOR_A }, body: { text: "Dopo 24 ore" } });
  assert.equal(expiredResp.status, 402);
  assert.equal(expiredResp.data.error, "paywall_expired");

  // Manual grant + CSV export + overview KPIs
  const granted = await api(owner, "/api/payments/access/grant", { method: "POST", body: { agentId: ag1.id, email: "vip@example.com", name: "VIP", mode: "lifetime", sendEmail: true } });
  assert.equal(granted.status, 201);
  assert.ok(granted.data.accessLink.includes("?access=cp_"));
  const csvRes = await api(owner, "/api/payments/access/export.csv");
  assert.equal(csvRes.status, 200);
  assert.match(String(csvRes.data), /vip@example\.com/);

  // 3. AGENT STRIPE TOOLS + BUILT-IN SKILL SYNC + SEALED ISOLATION
  const authAgents = await api(owner, "/api/payments/agents", { method: "PATCH", body: { agents: ["*"], syncSkill: true } });
  assert.equal(authAgents.status, 200);
  // Normal agent authorized & has built-in stripe skill; sealed agent NOT authorized by "*"
  assert.ok(authAgents.data.authorizedAgents.some((a) => a.id === ag1.id && a.hasSkill === true));
  assert.ok(!authAgents.data.authorizedAgents.some((a) => a.id === agSealed.id));
  const skillRead = app.brain.skills.read(ag1.id, "stripe");
  assert.ok(!skillRead.error && skillRead.text.includes("stripe_create_payment_link"));

  // Agent creates a 50 EUR payment link in one shot ("crea un pagamento per 50 euro e mandalo a X")
  const agObj = app.store.agent(ag1.id);
  const plTool = await app.brain.payments.runTool(agObj, "stripe_create_payment_link", { name: "Consulenza 50 euro", amount: 50, currency: "eur" });
  const plData = JSON.parse(plTool.text);
  assert.match(plData.url, /^https:\/\/buy\.stripe\.test\/plink_/);
  assert.equal(plData.amountCents, 5000);
  assert.equal(plData.currency, "eur");

  // Agent creates a subscription (checkout link + invoice mode)
  const subCoTool = await app.brain.payments.runTool(agObj, "stripe_create_subscription", { name: "Abbonamento Pro", amount: 29, currency: "eur", interval: "month", customer_email: "cliente@example.com" });
  const subCoData = JSON.parse(subCoTool.text);
  assert.equal(subCoData.mode, "subscription");
  assert.match(subCoData.url, /^https:\/\/checkout\.stripe\.test/);

  const subInvTool = await app.brain.payments.runTool(agObj, "stripe_create_subscription", { mode: "invoice", name: "Abbonamento Fattura", amount: 99, currency: "eur", interval: "month", customer_email: "azienda@example.com" });
  const subInvData = JSON.parse(subInvTool.text);
  assert.match(subInvData.id, /^sub_test_/);
  assert.match(subInvData.hostedInvoiceUrl, /^https:\/\/invoice\.stripe\.test/);

  // Sealed agent cannot call Stripe tools unless explicitly authorized
  const sealedRefused = await app.brain.payments.runTool(app.store.agent(agSealed.id), "stripe_status", {});
  assert.match(sealedRefused.text, /^error:/);

  // Panel dashboard endpoints show links, subscriptions, and overview KPIs
  const linksList = await api(owner, "/api/payments/links");
  assert.equal(linksList.status, 200);
  assert.equal(linksList.data.links.length, 1);
  assert.equal(linksList.data.links[0].createdBy.name, "Sarah");

  const subsList = await api(owner, "/api/payments/subscriptions");
  assert.equal(subsList.status, 200);
  assert.equal(subsList.data.subscriptions.length, 1);
  assert.equal(subsList.data.subscriptions[0].customerEmail, "azienda@example.com");

  // Revoking key on Stripe is surfaced clearly by health check
  stripe.state.revokedKeys.add(TEST_SK);
  const revokedCheck = await api(owner, "/api/payments/stripe/check", { method: "POST" });
  assert.equal(revokedCheck.status, 200);
  assert.equal(revokedCheck.data.health.status, "error");
  assert.match(revokedCheck.data.health.error, /Invalid API Key/);

  const stateAfterErr = await api(owner, "/api/state");
  assert.equal(stateAfterErr.data.payments.status, "error");
});
