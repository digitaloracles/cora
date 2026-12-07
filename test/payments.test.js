import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { startCora } from "../src/main.js";
import { passKeys, signPass } from "../src/pass.js";
import { isManagedPaymentsRejection, isPublicWebhookUrl, STRIPE_WEBHOOK_EVENTS } from "../src/payments.js";
import { classifyStripeKey, encodeStripeForm, StripeApiError, toMinorUnits, verifyStripeSignature } from "../src/stripe-api.js";
import { fakeDocker, fakeOllama, tempHome } from "./helpers.js";

const keys = passKeys("fixture-payments-signing-seed-0123456789abcdef");
const VISITOR_A = "a".repeat(40);
const VISITOR_B = "b".repeat(40);
const TEST_SK = "sk_test_51CoraFixtureKey0123456789abcdef";
const TEST_RK = "rk_test_51CoraRestricted0123456789abcdef";
const TEST_RK_RO_WH = "rk_test_51CoraReadOnlyWh0123456789abcdef";
const TEST_WHSEC = "whsec_CoraFixtureWebhookSecret0123456789";

function signStripeWebhook(raw, secret, ts = Math.floor(Date.now() / 1000)) {
  const sig = createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

/** Local fake Stripe REST v1 server implementing the endpoints used by Cora Payments & Embed Paywall. */
async function fakeStripe() {
  let seq = 1;
  const state = {
    validKeys: new Set([TEST_SK, TEST_RK, TEST_RK_RO_WH]),
    revokedKeys: new Set(),
    chargesEnabled: true,
    requireManagedPaymentsFallback: false,
    eligibleTaxCodes: new Set(["txcd_10000000"]),
    restrictedDeny: new Set(["/subscriptions", "/webhook_endpoints"]),
    readOnlyWebhookKeys: new Set([TEST_RK_RO_WH]),
    webhookEndpoints: new Map(),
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
    if (state.readOnlyWebhookKeys.has(token) && path.startsWith("/webhook_endpoints") && req.method !== "GET") {
      return reply(403, { error: { type: "permission_error", message: "The provided key does not have the required permissions for this endpoint (rak_webhook_endpoint_write)." } });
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
    const checkManagedPayments = (form) => {
      if (!state.requireManagedPaymentsFallback) return null;
      if (form["managed_payments[enabled]"] === "false") return null;
      const priceId = form["line_items[0][price]"] || "";
      const price = priceId ? state.prices.get(priceId) : null;
      const prod = price ? state.products.get(price.product) : null;
      const taxCode = prod?.tax_code || form["line_items[0][price_data][product_data][tax_code]"] || "";
      if (!taxCode) {
        return { error: { type: "invalid_request_error", param: "line_items[0][price]", message: "This product cannot be used with Managed Payments because it is missing a tax_code." } };
      }
      if (!state.eligibleTaxCodes.has(taxCode)) {
        return { error: { type: "invalid_request_error", param: "managed_payments", message: `The product's tax code (${taxCode}) is not eligible for Managed Payments.` } };
      }
      return null;
    };

    if (path === "/checkout/sessions" && req.method === "POST") {
      const mpErr = checkManagedPayments(form);
      if (mpErr) return reply(400, mpErr);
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
      const prod = { id, object: "product", name: form.name, description: form.description || "", tax_code: form.tax_code || "", active: true };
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
      if (!found) return reply(404, { error: { message: "No such price" } });
      const wantsProduct = form["expand[0]"] === "product" || url.searchParams.getAll("expand[]").includes("product");
      const out = wantsProduct ? { ...found, product: state.products.get(found.product) || found.product } : found;
      return reply(200, out);
    }
    if (path === "/payment_links" && req.method === "GET") {
      let data = [...state.paymentLinks.values()];
      if (form.active === "true") data = data.filter((l) => l.active);
      if (form.active === "false") data = data.filter((l) => !l.active);
      return reply(200, { object: "list", data });
    }
    if (path === "/payment_links" && req.method === "POST") {
      const mpErr = checkManagedPayments(form);
      if (mpErr) return reply(400, mpErr);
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
        metadata: {
          ...(form["metadata[cora_created_by]"] ? { cora_created_by: form["metadata[cora_created_by]"] } : {}),
          ...(form["metadata[cora_actor_id]"] ? { cora_actor_id: form["metadata[cora_actor_id]"] } : {}),
        },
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
        metadata: {
          ...(form["metadata[cora_created_by]"] ? { cora_created_by: form["metadata[cora_created_by]"] } : {}),
          ...(form["metadata[cora_actor_id]"] ? { cora_actor_id: form["metadata[cora_actor_id]"] } : {}),
        },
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
    if (path === "/webhook_endpoints" && req.method === "GET") {
      const list = [...state.webhookEndpoints.values()].map(({ secret, ...pub }) => pub);
      return reply(200, { object: "list", data: list.slice(0, Number(form.limit) || 100) });
    }
    if (path === "/webhook_endpoints" && req.method === "POST") {
      const id = `we_test_${String(seq++).padStart(10, "0")}`;
      const secret = `whsec_auto_${String(seq).padStart(12, "0")}abcdef1234`;
      const enabled_events = Object.entries(form)
        .filter(([k]) => /^enabled_events\[\d+\]$/.test(k))
        .sort((a, b) => Number(a[0].match(/\d+/)[0]) - Number(b[0].match(/\d+/)[0]))
        .map(([, v]) => v);
      const metadata = {};
      for (const [k, v] of Object.entries(form)) {
        const m = /^metadata\[([^\]]+)\]$/.exec(k);
        if (m) metadata[m[1]] = v;
      }
      const ep = {
        id,
        object: "webhook_endpoint",
        url: form.url || "",
        status: "enabled",
        enabled_events,
        description: form.description || "",
        metadata,
        livemode: token.includes("_live_"),
        secret,
      };
      state.webhookEndpoints.set(id, ep);
      return reply(200, ep);
    }
    const whMatch = /^\/webhook_endpoints\/(we_[A-Za-z0-9_]+)$/.exec(path);
    if (whMatch) {
      const found = state.webhookEndpoints.get(whMatch[1]);
      if (!found) return reply(404, { error: { message: "No such webhook endpoint" } });
      if (req.method === "GET") {
        const { secret, ...pub } = found;
        return reply(200, pub);
      }
      if (req.method === "POST") {
        const enabled_events = Object.entries(form)
          .filter(([k]) => /^enabled_events\[\d+\]$/.test(k))
          .sort((a, b) => Number(a[0].match(/\d+/)[0]) - Number(b[0].match(/\d+/)[0]))
          .map(([, v]) => v);
        if (enabled_events.length) found.enabled_events = enabled_events;
        if (form.disabled === "false") found.status = "enabled";
        if (form.disabled === "true") found.status = "disabled";
        const { secret, ...pub } = found;
        return reply(200, pub);
      }
      if (req.method === "DELETE") {
        state.webhookEndpoints.delete(whMatch[1]);
        return reply(200, { id: whMatch[1], deleted: true });
      }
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

test("isPublicWebhookUrl accepts public HTTPS origins and rejects local or non-HTTPS URLs", () => {
  assert.equal(isPublicWebhookUrl("https://notseb.usecora.space/webhooks/stripe"), true);
  assert.equal(isPublicWebhookUrl("https://pay.usecora.test/webhooks/stripe"), true);
  assert.equal(isPublicWebhookUrl("http://notseb.usecora.space/webhooks/stripe"), false);
  assert.equal(isPublicWebhookUrl("https://localhost/webhooks/stripe"), false);
  assert.equal(isPublicWebhookUrl("https://127.0.0.1:4100/webhooks/stripe"), false);
  assert.equal(isPublicWebhookUrl("https://192.168.1.5/webhooks/stripe"), false);
  assert.equal(isPublicWebhookUrl("https://10.0.0.2/webhooks/stripe"), false);
  assert.equal(isPublicWebhookUrl("https://cora.local/webhooks/stripe"), false);
  assert.equal(isPublicWebhookUrl("/webhooks/stripe"), false);
});

test("Stripe webhook auto-provisioning checks permissions, creates automatically when permitted, reconciles/replaces, and falls back to manual when restricted or local", async (t) => {
  const stripe = await fakeStripe();
  const ollama = await fakeOllama(async () => ({ content: "ok" }));
  const docker = fakeDocker();

  const app = startCora({
    home: tempHome(),
    host: "127.0.0.1",
    port: 0,
    insecureCookies: true,
    adminPassword: "fixture-password",
    useResidentSubscriptions: false,
    cloudUrl: "https://usecora.test",
    cloudKey: keys.publicKey,
    cloudSpace: "auto-wh",
    sessionKey: "fixture-auto-wh-session-key-0123456789",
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
    paymentsEmailSender: async () => {},
    embedMailDomain: async () => true,
  });
  await app.ready;
  t.after(async () => { await app.stop(); await ollama.close(); await stripe.close(); });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = async (who) => (await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass: signPass(keys.privateKey, { aud: "auto-wh.usecora.test", emailVerified: true, ...who }) })}`, { redirect: "manual" })).headers.get("set-cookie")?.split(";")[0] || "";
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

  // 1. Restricted key with NO webhook permission falls back cleanly to manual_required
  const rkDenied = await api(owner, "/api/payments/stripe", { method: "PUT", body: { apiKey: TEST_RK } });
  assert.equal(rkDenied.status, 200);
  assert.equal(rkDenied.data.webhookAction, "no_permission");
  assert.equal(rkDenied.data.webhookConfigured, false);
  assert.equal(rkDenied.data.webhook.status, "manual_required");
  assert.equal(rkDenied.data.webhook.reason, "no_permission");
  assert.equal(rkDenied.data.webhook.canAutoManage, false);
  assert.equal(rkDenied.data.health.checks.webhooks.ok, false);
  assert.equal(stripe.state.webhookEndpoints.size, 0);

  // 2. Restricted key with READ-only webhook permission fails safely on POST without destroying anything
  const rkReadOnly = await api(owner, "/api/payments/stripe", { method: "PUT", body: { apiKey: TEST_RK_RO_WH } });
  assert.equal(rkReadOnly.status, 200);
  assert.equal(rkReadOnly.data.webhookAction, "no_write_permission");
  assert.equal(rkReadOnly.data.webhookConfigured, false);
  assert.equal(rkReadOnly.data.webhook.status, "manual_required");
  assert.equal(rkReadOnly.data.webhook.reason, "no_write_permission");
  assert.equal(rkReadOnly.data.webhook.canAutoManage, false);
  assert.equal(rkReadOnly.data.health.status, "healthy", "missing webhook write permission never degrades key health");
  assert.equal(stripe.state.webhookEndpoints.size, 0);

  // 3. Full key with webhook write permission automatically provisions the endpoint and stores secret encrypted
  const autoRes = await api(owner, "/api/payments/stripe", { method: "PUT", body: { apiKey: TEST_SK } });
  assert.equal(autoRes.status, 200);
  assert.equal(autoRes.data.webhookAction, "created");
  assert.equal(autoRes.data.webhookConfigured, true);
  assert.equal(autoRes.data.webhook.managed, true);
  assert.equal(autoRes.data.webhook.status, "active_auto");
  assert.equal(autoRes.data.webhook.canAutoManage, true);
  assert.match(autoRes.data.webhook.endpointId, /^we_test_/);
  assert.equal(autoRes.data.webhook.configuredUrl, "https://auto-wh.usecora.test/webhooks/stripe");
  assert.equal(stripe.state.webhookEndpoints.size, 1);

  const createdEp = stripe.state.webhookEndpoints.get(autoRes.data.webhook.endpointId);
  assert.equal(createdEp.url, "https://auto-wh.usecora.test/webhooks/stripe");
  assert.deepEqual(createdEp.enabled_events, STRIPE_WEBHOOK_EVENTS);
  assert.equal(createdEp.metadata.cora_managed, "true");
  assert.ok(!JSON.stringify(autoRes.data).includes(createdEp.secret), "auto-created webhook secret is never echoed in plaintext");

  // Verify the auto-created signing secret actually authenticates real /webhooks/stripe deliveries
  const evtBody = JSON.stringify({ id: "evt_auto_1", type: "customer.subscription.updated", data: { object: { id: "sub_none", status: "active" } } });
  const whDelivery = await api("", "/webhooks/stripe", {
    method: "POST",
    body: evtBody,
    headers: { "Content-Type": "application/json", "Stripe-Signature": signStripeWebhook(evtBody, createdEp.secret) },
  });
  assert.equal(whDelivery.status, 200);
  assert.equal(whDelivery.data.received, true);

  // 4. Health check detects disabled endpoint on Stripe, and auto setup reconciles it in place without rotating secret
  createdEp.status = "disabled";
  const checkDisabled = await api(owner, "/api/payments/stripe/check", { method: "POST" });
  assert.equal(checkDisabled.status, 200);
  assert.equal(checkDisabled.data.webhook.status, "error");
  assert.equal(checkDisabled.data.webhook.reason, "endpoint_disabled");

  const reconcileRes = await api(owner, "/api/payments/stripe/webhook/auto", { method: "POST", body: { replaceExisting: false } });
  assert.equal(reconcileRes.status, 200);
  assert.equal(reconcileRes.data.webhookAction, "reconciled");
  assert.equal(reconcileRes.data.webhook.status, "active_auto");
  assert.equal(reconcileRes.data.webhook.endpointId, createdEp.id);
  assert.equal(createdEp.status, "enabled");

  // 5. Health check detects endpoint deleted on Stripe; replaceExisting recreates cleanly
  stripe.state.webhookEndpoints.delete(createdEp.id);
  const checkDeleted = await api(owner, "/api/payments/stripe/check", { method: "POST" });
  assert.equal(checkDeleted.data.webhook.status, "error");
  assert.equal(checkDeleted.data.webhook.reason, "deleted_on_stripe");

  const recreated = await api(owner, "/api/payments/stripe/webhook/auto", { method: "POST", body: { replaceExisting: true } });
  assert.equal(recreated.data.webhookAction, "created");
  assert.equal(recreated.data.webhook.status, "active_auto");
  assert.notEqual(recreated.data.webhook.endpointId, createdEp.id);
  assert.equal(stripe.state.webhookEndpoints.size, 1);

  // 6. Clearing webhook deletes the managed endpoint on Stripe and prevents checkStripe from recreating it silently
  const removed = await api(owner, "/api/payments/stripe", { method: "PUT", body: { clearWebhook: true } });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.webhookConfigured, false);
  assert.equal(removed.data.webhook.reason, "removed_by_user");
  assert.equal(stripe.state.webhookEndpoints.size, 0);

  const checkAfterRemove = await api(owner, "/api/payments/stripe/check", { method: "POST" });
  assert.equal(checkAfterRemove.data.webhookConfigured, false, "explicit user removal is respected by health checks");

  // 7. Existing external (non-Cora) endpoint on the same URL is never silently destroyed; replaceExisting replaces it safely
  stripe.state.webhookEndpoints.set("we_external_01", {
    id: "we_external_01",
    object: "webhook_endpoint",
    url: "https://auto-wh.usecora.test/webhooks/stripe",
    status: "enabled",
    enabled_events: ["checkout.session.completed"],
    description: "Created by hand",
    metadata: {},
    livemode: false,
    secret: "whsec_external_unknown_0123456789",
  });
  const extDetected = await api(owner, "/api/payments/stripe/webhook/auto", { method: "POST", body: { replaceExisting: false } });
  assert.equal(extDetected.data.webhookAction, "existing_needs_secret");
  assert.equal(extDetected.data.webhook.status, "existing_needs_secret");
  assert.equal(extDetected.data.webhook.existingEndpointId, "we_external_01");
  assert.ok(stripe.state.webhookEndpoints.has("we_external_01"), "external endpoint left untouched until owner confirms replacement");

  const extReplaced = await api(owner, "/api/payments/stripe/webhook/auto", { method: "POST", body: { replaceExisting: true } });
  assert.equal(extReplaced.data.webhookAction, "created");
  assert.equal(extReplaced.data.webhook.status, "active_auto");
  assert.equal(stripe.state.webhookEndpoints.has("we_external_01"), false, "old external endpoint cleaned up after new endpoint creation");
  assert.equal(stripe.state.webhookEndpoints.size, 1);

  // 8. Disconnecting Stripe cleans up the managed webhook endpoint on Stripe
  const disconnected = await api(owner, "/api/payments/stripe", { method: "DELETE" });
  assert.equal(disconnected.status, 200);
  assert.equal(disconnected.data.configured, false);
  assert.equal(stripe.state.webhookEndpoints.size, 0);
});

test("Stripe webhook auto-provisioning falls back to manual_required on non-public localhost spaces", async (t) => {
  const stripe = await fakeStripe();
  const ollama = await fakeOllama(async () => ({ content: "ok" }));
  const docker = fakeDocker();

  const app = startCora({
    home: tempHome(),
    host: "127.0.0.1",
    port: 0,
    insecureCookies: true,
    adminPassword: "fixture-password",
    useResidentSubscriptions: false,
    sessionKey: "fixture-local-wh-session-key-0123456789",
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
  });
  await app.ready;
  t.after(async () => { await app.stop(); await ollama.close(); await stripe.close(); });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const loginRes = await fetch(`${base}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Cora": "1" },
    body: JSON.stringify({ password: "fixture-password" }),
  });
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";
  const res = await fetch(`${base}/api/payments/stripe`, {
    method: "PUT",
    headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey: TEST_SK }),
  });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.webhookAction, "non_public_url");
  assert.equal(data.webhook.status, "manual_required");
  assert.equal(data.webhook.reason, "non_public_url");
  assert.equal(data.webhook.urlIsPublic, false);
  assert.equal(data.webhook.canAutoManage, false);
  assert.equal(stripe.state.webhookEndpoints.size, 0, "never calls POST /webhook_endpoints for a local non-HTTPS origin");
});

test("isManagedPaymentsRejection recognizes Managed Payments and tax code errors only on HTTP 400", () => {
  assert.equal(isManagedPaymentsRejection(new StripeApiError("Product not eligible for Managed Payments", { status: 400 })), true);
  assert.equal(isManagedPaymentsRejection(new StripeApiError("Invalid managed_payments config", { status: 400, param: "managed_payments" })), true);
  assert.equal(isManagedPaymentsRejection(new StripeApiError("The product tax code is not eligible", { status: 400 })), true);
  assert.equal(isManagedPaymentsRejection(new StripeApiError("Invalid amount", { status: 400, param: "amount" })), false);
  assert.equal(isManagedPaymentsRejection(new StripeApiError("Managed Payments outage", { status: 502 })), false);
  assert.equal(isManagedPaymentsRejection(new Error("Managed Payments")), false);
});

test("Managed Payments fallback, tax_code, stripe_api auto-tracking, and live Stripe reconciliation in Overview", async (t) => {
  const stripe = await fakeStripe();
  stripe.state.requireManagedPaymentsFallback = true;
  const ollama = await fakeOllama(async () => ({ content: "ok" }));
  const docker = fakeDocker();

  const app = startCora({
    home: tempHome(),
    host: "127.0.0.1",
    port: 0,
    insecureCookies: true,
    adminPassword: "fixture-password",
    useResidentSubscriptions: false,
    cloudUrl: "https://usecora.test",
    cloudKey: keys.publicKey,
    cloudSpace: "mp-sync",
    sessionKey: "fixture-mp-sync-session-key-0123456789",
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
    paymentsEmailSender: async () => {},
    embedMailDomain: async () => true,
  });
  await app.ready;
  t.after(async () => { await app.stop(); await ollama.close(); await stripe.close(); });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const ownerPass = signPass(keys.privateKey, {
    aud: "mp-sync.usecora.test",
    emailVerified: true,
    sub: "owner-mp",
    email: "owner@mp.test",
    name: "Seb",
    role: "owner",
  });
  const loginRes = await fetch(`${base}/auth/cloud?${new URLSearchParams({ pass: ownerPass })}`, { redirect: "manual" });
  const owner = loginRes.headers.get("set-cookie")?.split(";")[0] || "";
  const api = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Cookie: owner, "X-Cora": "1", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  };

  // Seed a pre-existing Stripe Payment Link (like the €5 link created externally) and pre-existing Stripe Subscription BEFORE Cora connects
  stripe.state.products.set("prod_existing_5eur", { id: "prod_existing_5eur", object: "product", name: "Link 5 euro", description: "", tax_code: "", active: true });
  stripe.state.prices.set("price_existing_5eur", { id: "price_existing_5eur", object: "price", product: "prod_existing_5eur", currency: "eur", unit_amount: 500, recurring: null });
  stripe.state.paymentLinks.set("plink_existing_5eur", {
    id: "plink_existing_5eur",
    object: "payment_link",
    active: true,
    livemode: false,
    url: "https://buy.stripe.test/plink_existing_5eur",
    line_items: { data: [{ description: "Link 5 euro", price: stripe.state.prices.get("price_existing_5eur") }] },
    metadata: {},
  });
  stripe.state.customers.set("cus_existing_1", { id: "cus_existing_1", object: "customer", email: "cliente@esempio.it", name: "Cliente", created: Math.floor(Date.now() / 1000) });
  stripe.state.prices.set("price_existing_sub", { id: "price_existing_sub", object: "price", product: "prod_existing_5eur", currency: "eur", unit_amount: 2900, nickname: "Pro Mensile", recurring: { interval: "month", interval_count: 1 } });
  stripe.state.subscriptions.set("sub_existing_1", {
    id: "sub_existing_1",
    object: "subscription",
    status: "active",
    cancel_at_period_end: false,
    customer: "cus_existing_1",
    items: { data: [{ price: stripe.state.prices.get("price_existing_sub") }] },
    current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    metadata: {},
  });

  // Connect Stripe and authorize agent Primo
  assert.equal((await api("/api/payments/stripe", { method: "PUT", body: { apiKey: TEST_SK } })).status, 200);
  const agRes = await api("/api/agents", { method: "POST", body: { name: "Primo", model: "ollama/test", enabled: true, tools: false } });
  assert.equal(agRes.status, 201);
  const primo = app.store.agent(agRes.data.id);
  assert.equal((await api("/api/payments/agents", { method: "PATCH", body: { agents: [primo.id], syncSkill: true } })).status, 200);

  // 1. Overview immediately reconciles pre-existing Stripe payment link & subscription even with an empty local payment_records table
  const ov0 = await api("/api/payments");
  assert.equal(ov0.status, 200);
  assert.deepEqual(ov0.data.stripeSynced, { links: true, subscriptions: true });
  assert.equal(ov0.data.summary.activeLinks, 1);
  assert.equal(ov0.data.summary.totalLinks, 1);
  assert.equal(ov0.data.summary.activeSubscriptions, 1);
  assert.equal(ov0.data.summary.totalSubscriptions, 1);
  assert.equal(ov0.data.recentLinks.length, 1);
  assert.equal(ov0.data.recentLinks[0].id, "plink_existing_5eur");
  assert.equal(ov0.data.recentLinks[0].title, "Link 5 euro");
  assert.equal(ov0.data.recentLinks[0].amountCents, 500);

  // 2. stripe_create_payment_link without tax_code on a Managed Payments account automatically retries with managed_payments[enabled]=false
  const callsBeforeLink = stripe.state.calls.length;
  const autoFallbackLink = await app.brain.payments.runTool(primo, "stripe_create_payment_link", {
    name: "Consulenza lampo",
    amount: 50,
    currency: "eur",
  });
  assert.ok(!autoFallbackLink.text.startsWith("error:"), autoFallbackLink.text);
  const autoFallbackData = JSON.parse(autoFallbackLink.text);
  assert.equal(autoFallbackData.managedPayments, false);
  const linkPostCalls = stripe.state.calls.slice(callsBeforeLink).filter((c) => c.method === "POST" && c.path === "/payment_links");
  assert.equal(linkPostCalls.length, 2, "first try hits Managed Payments error, retry passes managed_payments[enabled]=false");
  assert.equal(linkPostCalls[1].form["managed_payments[enabled]"], "false");

  // 3. stripe_create_payment_link WITH eligible tax_code succeeds on first attempt without fallback
  const callsBeforeEligible = stripe.state.calls.length;
  const eligibleLink = await app.brain.payments.runTool(primo, "stripe_create_payment_link", {
    name: "Software SaaS",
    amount: 19,
    currency: "eur",
    tax_code: "txcd_10000000",
  });
  assert.ok(!eligibleLink.text.startsWith("error:"), eligibleLink.text);
  const eligibleData = JSON.parse(eligibleLink.text);
  assert.equal(eligibleData.managedPayments, undefined);
  const eligiblePostCalls = stripe.state.calls.slice(callsBeforeEligible).filter((c) => c.method === "POST" && c.path === "/payment_links");
  assert.equal(eligiblePostCalls.length, 1, "eligible tax_code succeeds on first attempt");

  // 4. Explicit managed_payments: true with ineligible tax_code is NOT silently overridden; invalid tax_code fails validation
  const explicitFail = await app.brain.payments.runTool(primo, "stripe_create_payment_link", {
    name: "Servizio non idoneo",
    amount: 10,
    currency: "eur",
    tax_code: "txcd_20030000",
    managed_payments: true,
  });
  assert.match(explicitFail.text, /^error:.*not eligible for Managed Payments/i);
  const invalidTax = await app.brain.payments.runTool(primo, "stripe_create_payment_link", {
    name: "Bad tax",
    amount: 10,
    currency: "eur",
    tax_code: "not_a_tax_code",
  });
  assert.match(invalidTax.text, /^error:.*tax_code/i);

  // 5. stripe_create_checkout_session and Embed Paywall checkout automatically fall back when Managed Payments rejects
  const chkRes = await app.brain.payments.runTool(primo, "stripe_create_checkout_session", {
    name: "Sessione singola",
    amount: 25,
    currency: "eur",
    customer_email: "buyer@mp.test",
  });
  assert.ok(!chkRes.text.startsWith("error:"), chkRes.text);
  assert.equal(JSON.parse(chkRes.text).managedPayments, false);

  const embedRes = await api(`/api/agents/${primo.id}/embed`, {
    method: "PUT",
    body: { enabled: true, paywall: { enabled: true, mode: "lifetime", amountCents: 900, currency: "eur" } },
  });
  assert.equal(embedRes.status, 200);
  const embedToken = embedRes.data.token;
  const pwCheckout = await fetch(`${base}/embed/${embedToken}/paywall/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Cora": "1", "X-Cora-Visitor": VISITOR_A },
    body: JSON.stringify({ email: "visitor@mp.test" }),
  });
  assert.equal(pwCheckout.status, 201);
  const pwData = await pwCheckout.json();
  assert.match(pwData.checkoutUrl, /^https:\/\/checkout\.stripe\.test\//);

  // 6. stripe_api fallback (POST /payment_links with flat bracket keys, POST /payment_links/:id deactivate, POST /checkout/sessions, POST & DELETE /subscriptions) auto-tags & tracks in payment_records
  const prodUsd = await app.brain.payments.runTool(primo, "stripe_create_product", { name: "USD Pack", amount: 15, currency: "usd" });
  const prodUsdData = JSON.parse(prodUsd.text);
  const rawLinkRes = await app.brain.payments.runTool(primo, "stripe_api", {
    method: "POST",
    path: "/payment_links",
    params: {
      "line_items[0][price]": prodUsdData.priceId,
      "line_items[0][quantity]": 1,
      "managed_payments[enabled]": false,
    },
  });
  assert.ok(!rawLinkRes.text.startsWith("error:"), rawLinkRes.text);
  const rawLink = JSON.parse(rawLinkRes.text);
  assert.equal(rawLink.metadata.cora_created_by, "Primo");
  assert.equal(rawLink.metadata.cora_actor_id, primo.id);
  const localRawLink = app.store.db.prepare("SELECT * FROM payment_records WHERE kind = 'payment_link' AND stripe_id = ?").get(rawLink.id);
  assert.ok(localRawLink, "stripe_api POST /payment_links persisted locally");
  assert.equal(localRawLink.title, "USD Pack");
  assert.equal(localRawLink.amount_cents, 1500);
  assert.equal(localRawLink.currency, "usd");
  assert.equal(localRawLink.created_by_name, "Primo");
  assert.equal(localRawLink.status, "active");

  // Deactivating via stripe_api updates status without wiping USD currency or amount
  const rawDeact = await app.brain.payments.runTool(primo, "stripe_api", {
    method: "POST",
    path: `/payment_links/${rawLink.id}`,
    params: { active: false },
  });
  assert.ok(!rawDeact.text.startsWith("error:"), rawDeact.text);
  const afterDeact = app.store.db.prepare("SELECT * FROM payment_records WHERE kind = 'payment_link' AND stripe_id = ?").get(rawLink.id);
  assert.equal(afterDeact.status, "inactive");
  assert.equal(afterDeact.amount_cents, 1500);
  assert.equal(afterDeact.currency, "usd");

  // Checkout session created via stripe_api is tagged and recorded locally
  const rawChkRes = await app.brain.payments.runTool(primo, "stripe_api", {
    method: "POST",
    path: "/checkout/sessions",
    params: {
      mode: "payment",
      customer_email: "chkapi@mp.test",
      "line_items[0][price]": prodUsdData.priceId,
      "line_items[0][quantity]": 1,
      "managed_payments[enabled]": false,
      success_url: "https://example.test/ok",
      cancel_url: "https://example.test/ko",
    },
  });
  assert.ok(!rawChkRes.text.startsWith("error:"), rawChkRes.text);
  const rawChk = JSON.parse(rawChkRes.text);
  assert.equal(rawChk.metadata.cora_created_by, "Primo");
  const localRawChk = app.store.db.prepare("SELECT kind, customer_email, created_by_name FROM payment_records WHERE stripe_id = ?").get(rawChk.id);
  assert.equal(localRawChk.kind, "checkout");
  assert.equal(localRawChk.customer_email, "chkapi@mp.test");
  assert.equal(localRawChk.created_by_name, "Primo");

  // Subscriptions created & deleted via stripe_api are tracked and updated
  const custRes = await app.brain.payments.runTool(primo, "stripe_create_customer", { email: "subapi@mp.test", name: "Sub Api" });
  const custData = JSON.parse(custRes.text);
  const rawSubCreate = await app.brain.payments.runTool(primo, "stripe_api", {
    method: "POST",
    path: "/subscriptions",
    params: { customer: custData.id, items: [{ price: "price_existing_sub" }] },
  });
  assert.ok(!rawSubCreate.text.startsWith("error:"), rawSubCreate.text);
  const rawSub = JSON.parse(rawSubCreate.text);
  assert.equal(rawSub.metadata.cora_created_by, "Primo");
  assert.equal(app.store.db.prepare("SELECT status, created_by_name FROM payment_records WHERE kind = 'subscription' AND stripe_id = ?").get(rawSub.id).status, "active");

  const rawSubDel = await app.brain.payments.runTool(primo, "stripe_api", {
    method: "DELETE",
    path: `/subscriptions/${rawSub.id}`,
  });
  assert.ok(!rawSubDel.text.startsWith("error:"), rawSubDel.text);
  assert.equal(app.store.db.prepare("SELECT status FROM payment_records WHERE kind = 'subscription' AND stripe_id = ?").get(rawSub.id).status, "canceled");

  // Overview reflects exact reconciled active/total counts after all creations & deactivations
  const ov1 = await api("/api/payments");
  assert.equal(ov1.status, 200);
  assert.equal(ov1.data.summary.activeLinks, 3, "existing 5eur + fallback + eligible (USD Pack deactivated)");
  assert.equal(ov1.data.summary.totalLinks, 4);
  assert.equal(ov1.data.summary.coraLinks, 2);
  assert.equal(ov1.data.summary.activeSubscriptions, 1, "existing sub active; rawSub canceled");
  assert.equal(ov1.data.summary.totalSubscriptions, 2);

  // 7. Graceful degradation with restricted key lacking /subscriptions permission
  assert.equal((await api("/api/payments/stripe", { method: "PUT", body: { apiKey: TEST_RK } })).status, 200);
  const ovDegraded = await api("/api/payments");
  assert.equal(ovDegraded.status, 200);
  assert.equal(ovDegraded.data.stripeSynced.links, true);
  assert.equal(ovDegraded.data.stripeSynced.subscriptions, false);
  assert.equal(ovDegraded.data.summary.activeLinks, 3);
  assert.equal(ovDegraded.data.summary.activeSubscriptions, 1, "falls back cleanly to local payment_records when Stripe denies /subscriptions");
});
