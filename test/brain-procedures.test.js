import assert from "node:assert/strict";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ACCESS_ERROR, blockQuery, declaresBlock, findProcedures, issueKeys, toolFailure } from "../src/brain-procedures.js";
import { Brain } from "../src/brain.js";
import { Traces } from "../src/traces.js";
import { startCora } from "../src/main.js";
import { Store } from "../src/store.js";
import { GUILD, MAIN_TOKEN, OWNER, fakeDiscord, fakeDocker, fakeOllama, tempHome, waitFor } from "./helpers.js";

// The 28/11 09:01 case: Dobi's cost routine, stopped by the expired `refracto` gcloud profile.
const GCLOUD = "CLOUDSDK_CONFIG=$HOME/.config/gcloud-profiles/refracto gcloud projects describe google-mpf-m6jdy1ejytgi --account=sebastiano@dopamina.it";
const GCLOUD_ERROR = "ERROR: (gcloud.projects.describe) There was a problem refreshing your current auth tokens: Reauthentication failed. cannot prompt during non-interactive execution.\nPlease run:\n\n  $ gcloud auth login\n\nto obtain new credentials.";
const DOBI_RESULT = "**Costi Refracto e anomalie: UNVERIFIED.** L’accesso live con `sebastiano@dopamina.it` è fallito: Google ha rifiutato il rinnovo delle credenziali del profilo Refracto. Serve ripristinare l’autenticazione del profilo e ottenere un nuovo report.";
const PROCEDURE = "refracto-gcloud-riautenticazione-mac-pro";
const RULE = "regola-refracto-gcloud-riautenticazione-autonoma-17-11";

test("what counts as a failure worth a lookup, and what as a declared block", () => {
  assert.match(toolFailure("shell", { command: GCLOUD }, `[exit 1]\n${GCLOUD_ERROR}`).query, /refracto[\s\S]*Reauthentication failed/);
  assert.equal(toolFailure("shell", { command: GCLOUD }, "[exit 0]\nACTIVE"), null, "a command that worked");
  assert.equal(toolFailure("shell", { command: "npm test" }, "[exit 1]\n3 failing tests"), null, "a failure that is not about access");
  assert.ok(toolFailure("linear_get_issue", { issue: "NOT-1" }, "error: Linear refused: authentication token expired"), "a connector refusal");
  assert.equal(toolFailure("linear_get_issue", { issue: "NOT-1" }, "{\"id\":\"1\"}"), null);
  assert.ok(declaresBlock(DOBI_RESULT));
  assert.ok(declaresBlock("I am blocked: the deploy key was rejected."));
  assert.equal(declaresBlock("Costi del 26/11: 31,43 CHF, +7,6% sulla mediana."), false);
  assert.match(blockQuery(DOBI_RESULT), /Refracto[\s\S]*credenziali/);
  // 28/11 10:00, Dobi's health check: a missing directory is not an access problem.
  assert.equal(toolFailure("shell", { command: "ls -l ~/work/health-monitor && tailscale status" }, "[exit 2]\nls: cannot access '/home/agent/work/health-monitor': No such file or directory"), null);
  assert.ok(toolFailure("shell", { command: "ls /srv/keys" }, "[exit 2]\nls: cannot open directory '/srv/keys': Permission denied"), "a real refusal still counts");
  // A reply that quotes someone else's block does not declare one.
  assert.equal(declaresBlock("Dobi chiudeva con «UNVERIFIED» e Cora l'ha fatto tornare indietro; il rilascio di `blocked` è verificato."), false);
  assert.equal(declaresBlock("> Costi Refracto: UNVERIFIED\nIl rilascio è verificato."), false);
  assert.ok(declaresBlock("L'impatto dello spazio sulle attività resta **UNVERIFIED**."), "the agent's own words still count");
});

// 9/12 16:20 in #rb-aw: Dobi's report, held as a declared block for its counts and sent back with a closed REF-68 decision.
const RBAW_REPORT = "**RB/AW, 9/12.** Feed di Ragusa Buzz e Alien Watch in production, prismanews_app su staging allineato. Pipeline: 14 briefing pubblicati nelle nove lingue, 9 blocked sulle valutazioni (0 briefing bloccati). Login Google e feed rispondono 200.";
const REF68 = { slug: "regola-ref68-una-generazione-staging-11-11", kind: "decision", title: "REF-68: solo l’interfaccia in nove lingue; production Room 00009-24s, issue chiusa (11/11)",
  summary: "Sebastiano restringe REF-68 all’interfaccia di Room nelle nove lingue; production 00009-24s, REF-68 Done.", body: "Pipeline, Feed e login Google fuori dal criterio. Staging Room, scheduler, briefing." };
const FEED = { slug: "refracto-feed-accesso-mac-pro-24-11", kind: "procedure", title: "Refracto Feed: il repo SenzaRisposta/refracto-feed si usa dal Mac Pro con l'account di Seb (24/11)",
  summary: "Quando l'app GitHub non vede il repo del Feed, il lavoro sul codice del Feed si fa dal Mac Pro con l'account di Seb.", body: "Repository not found: si passa dal Mac Pro." };

test("counts, table cells, list values and negations of blocks are not a declared block", () => {
  assert.equal(declaresBlock(RBAW_REPORT), false, "9/12 #rb-aw");
  assert.equal(declaresBlock("Valutazioni: 5 blocked sulle valutazioni, 12 published."), false, "8/12 #rb-aw");
  for (const text of [
    "- blocked: 9",
    "Stato: blocked (9)",
    "| blocked | 9 |",
    "| Valutazioni blocked | 9 |",
    "| briefing bloccati | 0 |",
    "Nessun blocco: tutto pubblicato.",
    "Il deploy non è bloccato.",
    "Non ci sono blocchi.",
    "Conteggi e negazioni non sono più un blocco.",
    "Non è più un blocco.",
    "Non ci sono più blocchi.",
    "Senza alcun blocco.",
    "not blocked anymore",
    "no blockers today",
    "This is no longer a blocker.",
    "These counts are not a declared block.",
    "3 articoli bloccati dal filtro, 0 unverified.",
  ]) {
    assert.equal(declaresBlock(text), false, text);
  }
  for (const text of [
    "Sono bloccato: il pannello di Acme non mi fa accedere.",
    "Senza accesso sono bloccato.",
    "Ho 2 deploy bloccati e sono bloccato anche io.",
    "Lo stato resta UNVERIFIED.",
    "Non posso proseguire: sono bloccato.",
    "Non posso continuare sono bloccato.",
    "Non ho accesso bloccato.",
    "No permission blocked.",
  ]) {
    assert.ok(declaresBlock(text), text);
  }
});

// 10/12 08:11 in #rb-aw: Dobi reported an expired gcloud profile that it had already re-authenticated in the same turn.
const RBAW_RESOLVED_REPORT = "**RB/AW, 10/12.** Accesso: il profilo refracto era scaduto dalle 23:27Z di ieri; riautenticato con `devo auth repair` e la password da hush — progetto ACTIVE, token OK, DB production letto con proxy fresco e il secret come prismanews_app.";

test("past access issues already cleared in the same report are not a declared block, while unresolved or failed recoveries still are", () => {
  assert.equal(declaresBlock(RBAW_RESOLVED_REPORT), false, "10/12 08:11 #rb-aw resolved access");
  for (const text of [
    "Accesso: token scaduto, rinnovato subito.",
    "Accesso: il profilo refracto era scaduto; ora è attivo.",
    "Accesso: il login era scaduto, l'ho ripristinato con hush.",
    "Accesso: il profilo era scaduto, risolto.",
    "Accesso: il profilo refracto era scaduto, ma l'ho riattivato con hush.",
    "Accesso: il profilo refracto era scaduto; appena riattivato con hush, token OK.",
    "Accesso: il profilo refracto era scaduto; il token è stato rinnovato.",
    "Ho dovuto ripristinare l'autenticazione del profilo refracto (ora attivo).",
    "Initially unable to authenticate; re-authenticated via hush and token is now valid.",
    "Accesso: il profilo refracto era scaduto alle 23.27. Riautenticato con devo auth repair, token OK.",
    "Accesso: il profilo era scaduto. Ho poi ripristinato le credenziali con hush.",
    "Accesso: il profilo refracto era scaduto. Riautenticato il profilo refracto con hush.",
    "Accesso al DB production fallito. Ripristinato l'accesso al DB production con hush.",
    "Il login production è negato. Ho rinnovato il token production.",
    "Accesso al cliente Acme fallito. Ho rinnovato il token del cliente Acme.",
    "Accesso: il profilo refracto era scaduto. Riautenticato e ho completato il report.",
    "Accesso al DB production fallito; riautenticato il profilo staging; ripristinato l'accesso al DB production.",
    "Accesso al DB production fallito; riautenticato il profilo staging con hush, ripristinato l'accesso al DB production.",
    "Accesso al DB production fallito. Riautenticato il DB production e rinnovato il profilo staging.",
    "Accesso: il profilo refracto era scaduto; riautenticato via browser.",
    "Accesso: il profilo refracto era scaduto; riautenticato: progetto ACTIVE, token OK.",
    "Accesso: il profilo refracto era scaduto. Risolto: procedo con il report.",
    "Accesso: il profilo refracto era scaduto alle 08:11 di stamattina; riautenticato con hush.",
    "Accesso ad Acme fallito. Ho rinnovato il token dell'account Acme.",
    "Unable to access production DB. Re-authenticated production profile via hush.",
    "Non serve ripristinare l'autenticazione.",
    "Non serve più il tuo login.",
    "Non ho dovuto ripristinare il profilo.",
    "Senza dover riattivare l'accesso.",
  ]) {
    assert.equal(declaresBlock(text), false, text);
  }
  for (const text of [
    DOBI_RESULT,
    "Accesso: il profilo refracto era scaduto; ho provato a riautenticare ma è fallito.",
    "Accesso: il profilo refracto era scaduto; riautenticato con hush, ma il DB production risponde ancora 403.",
    "Accesso: il profilo refracto era scaduto; riautenticato con hush, ma il login è ancora scaduto.",
    "Accesso: il profilo refracto era scaduto; non ancora riattivato.",
    "Accesso: il profilo refracto era scaduto; senza aver riautenticato.",
    "Accesso: il profilo refracto era scaduto; il token va rinnovato.",
    "Accesso: il profilo refracto era scaduto; il profilo deve essere riattivato.",
    "Accesso: il profilo refracto era scaduto; una volta rinnovato il token potremo proseguire.",
    "Accesso: il profilo refracto era scaduto; serve che sia riattivato.",
    "Accesso al DB production fallito; lo staging invece ora è attivo.",
    "Accesso al DB production fallito. Lo staging invece ha il token OK.",
    "Accesso al DB production fallito. Riautenticato il profilo staging con hush.",
    "Il login production è negato. Ho rinnovato il token del cliente Acme.",
    "Accesso al DB production fallito; riautenticato il profilo staging con hush.",
    "Accesso al DB production fallito; riautenticato il profilo staging con hush, token OK.",
    "Accesso al DB production fallito; riautenticato il profilo staging con hush — progetto ACTIVE, token OK.",
    "Accesso al DB production fallito; il profilo staging è stato riattivato; ora è attivo.",
    "Il login production è negato; ho rinnovato il token del cliente Acme.",
    "Accesso al DB production fallito. Riautenticato il DB staging con hush.",
    "Accesso al DB production fallito. Riautenticato con hush il profilo staging.",
    "Accesso al DB production fallito. Riautenticato con il profilo staging.",
    "Accesso al DB production fallito. Ripristinato l'accesso al DB staging con hush.",
    "Accesso al DB production fallito. Risolto in staging.",
    "Accesso negato sul DB production. Riautenticato il profilo staging con hush.",
    "Staging OK; accesso al DB production fallito. Riautenticato il profilo staging con hush.",
    "Accesso al DB production fallito mentre staging funziona. Riautenticato il profilo staging con hush.",
    "Accesso al cliente Beta fallito. Ho rinnovato il token del cliente Acme.",
    "Accesso fallito. Ho rinnovato il token del cliente Acme.",
    "Accesso fallito su api.production.com. Riautenticato su api.staging.com con hush.",
    "Accesso al DB production fallito; accesso al profilo staging scaduto. Riautenticato il profilo staging con hush.",
    "Accesso al DB production fallito. Ho rinnovato il token e il profilo staging.",
    "Unable to access production DB. Re-authenticated staging profile via hush.",
    "Unable to access production DB. Renewed Acme client token.",
    "Accesso al DB production fallito. Riautenticato alle 08:11 il profilo staging con hush.",
    "Accesso al DB production fallito. Riautenticato: il profilo staging è ora attivo.",
    "Accesso al DB production fallito. Risolto: ho rinnovato il profilo staging.",
    "Accesso al DB production fallito. Risolto — il profilo staging è ora attivo.",
    "Accesso al DB production fallito. Risolto, profilo staging riattivato.",
    "Accesso al DB production fallito; riautenticato: profilo staging OK; ora è attivo.",
    "Accesso al DB production fallito; riautenticato con hush — profilo staging ACTIVE, token OK.",
    "Accesso al DB production fallito. Riautenticato e rinnovato il profilo staging.",
    "Accesso al DB production fallito. Riautenticato e ho rinnovato il profilo staging.",
    "Unable to access production DB. Re-authenticated via hush and staging token is now valid.",
    "Accesso al DB production fallito; staging funziona, token OK.",
    "Accesso al DB production fallito mentre staging funziona, token OK.",
    "Accesso al DB production fallito. Riautenticato un altro profilo.",
    "Accesso a Stripe fallito. Riautenticato con gcloud.",
    "Serve ripristinare l'autenticazione del profilo refracto.",
    "Accesso: il profilo refracto era scaduto; riautenticato, token OK. Il DB staging però è UNVERIFIED.",
    "Accesso: il profilo refracto era scaduto; riautenticato, token OK. Sono comunque bloccato sul deploy.",
    "Accesso al DB fallito: ho ripristinato la cache ma non il profilo.",
    "Unable to authenticate with gcloud.",
    "Ho dovuto ripristinare l'autenticazione ma il login è ancora scaduto.",
    "Ho provato a ripristinare l'autenticazione del profilo refracto.",
  ]) {
    assert.ok(declaresBlock(text), text);
  }
});

test("a page tied to an issue or to a project is offered only where that issue or project is named", async () => {
  const brain = (pages) => ({ enabled: true, search: async () => pages,
    pages: async ({ kind }) => [
      { slug: "refracto", kind: "project", title: "Refracto: la piattaforma di briefing e newsroom" },
      { slug: "prisma-news", kind: "project", title: "PrismaNews (tenant Refracto)" },
      { slug: "cora", kind: "project", title: "Cora (usecora.space)" },
      { slug: "acme", kind: "client", title: "Acme: gestione clienti" },
    ].filter((page) => page.kind === kind) });
  const offered = async (query, scope = "", pages = [REF68, FEED]) => (await findProcedures(brain(pages), query, { scope })).map((page) => page.slug).sort();
  const block = "Sono bloccato: production e staging delle nove lingue non rispondono, il Feed è fermo e il repo non si apre dal Mac Pro.";
  assert.deepEqual(issueKeys(REF68), ["ref68"]);
  assert.deepEqual(issueKeys({ slug: "17tons-17t886-enjoy", title: "17T-886: ENJOY Bitonto" }), ["17t886"]);
  for (const tech of [
    { slug: "google-oauth2-rinnovo", title: "Google OAuth2: rinnovo token" },
    { slug: "cora-wsl2-setup", title: "Cora su WSL2" },
    { slug: "node22-docker-image", title: "Docker Node22" },
    { slug: "sha256-hash-check", title: "Verifica SHA256" },
  ]) assert.deepEqual(issueKeys(tech), [], tech.slug);
  assert.deepEqual(await offered(block, "rb-aw"), [], "neither the closed REF-68 decision nor Refracto's procedure, in #rb-aw");
  assert.deepEqual(await offered(`${block} Riguarda REF-68.`, "rb-aw"), [REF68.slug], "the issue named in the problem");
  assert.deepEqual(await offered(block, "REF-68 · Tradurre newsroom"), [REF68.slug], "the issue named by the thread");
  assert.deepEqual(await offered(block, "refracto"), [FEED.slug], "the project named by the channel");
  assert.deepEqual(await offered(`${block} Repo refracto-feed.`, "rb-aw"), [FEED.slug], "the project named in the problem");
  const general = { slug: "github-app-repo-non-trovato", kind: "procedure", title: "GitHub: repo non trovato dall'app dell'agente", summary: "Se l'app non vede il repo, si usa il Mac Pro.", body: "Feed, repo, Mac Pro." };
  assert.deepEqual(await offered(block, "rb-aw", [REF68, FEED, general]), [general.slug], "a page of no project or issue still counts");
  const acmeRule = { slug: "regola-acme-login-pannello", kind: "decision", title: "Acme: il login del pannello si rinnova da soli", summary: "Login del pannello Acme rinnovato dagli agenti.", body: "Pannello, login." };
  assert.deepEqual(await offered("Sono bloccato: il login del pannello è scaduto.", "rb-aw", [acmeRule]), [], "a client's rule, elsewhere");
  assert.deepEqual(await offered("Sono bloccato: il login del pannello Acme è scaduto.", "rb-aw", [acmeRule]), [acmeRule.slug], "a client's rule, where the client is named");
  const prismaRule = { slug: "regola-prismanews-identita-testata-13-11", kind: "decision", title: "PrismaNews: identità testata e feed ANSA (13/11)", summary: "Identità testata su feed ANSA per PrismaNews.", body: "Feed testata ANSA." };
  assert.deepEqual(await offered("Sono bloccato sul feed e identità testata ANSA.", "rb-aw", [prismaRule]), [], "compact slug of a hyphenated project with subtitled title stays out of other channels");
  assert.deepEqual(await offered("Sono bloccato sul feed PrismaNews e identità testata ANSA.", "rb-aw", [prismaRule]), [prismaRule.slug], "compact slug matches when the project is named");
  const coraRelease = { slug: "cora-rilasci-versioning-github-release-not166", kind: "procedure", title: "Cora: procedura rilasci e versioning da GitHub Release (NOT-166, 02/12)", summary: "Rilasci Cora da GitHub Release con versioning semver.", body: "Release versioning tag." };
  assert.deepEqual(await offered("Sono bloccato sul rilascio e versioning GitHub Release.", "cora Release versioni", [coraRelease]), [coraRelease.slug], "a project procedure citing its origin issue stays available inside its project");
  assert.deepEqual(await offered("Sono bloccato sul rilascio e versioning GitHub Release.", "rb-aw", [coraRelease]), [], "a project procedure still stays out of other projects");
  const oauthProc = { slug: "google-oauth2-rinnovo", kind: "procedure", title: "Google OAuth2: rinnovo token scaduto", summary: "Come rinnovare un token OAuth2 scaduto.", body: "OAuth2 token refresh." };
  assert.deepEqual(await offered("Sono bloccato: token Google OAuth scaduto.", "rb-aw", [oauthProc]), [oauthProc.slug], "technical tokens like oauth2 are not mistaken for issue keys");
});

test("a blocked agent is shown the owner's Brain procedures before it gives up, once, and only when they match", async (t) => {
  const discord = await fakeDiscord();
  const docker = fakeDocker();
  const turns = [];
  let script = () => ({ content: "PASS" });
  const ollama = await fakeOllama(async (body) => {
    const system = String(body.messages[0]?.content || "");
    if (/^Scrivi la condizione di completamento/.test(system)) return { content: "NESSUNO" };
    if (/^Giudichi se un compito è finito/.test(system)) return { content: JSON.stringify({ met: true, reason: "" }) };
    if (/^Valuti l'intenzione/.test(system)) return { content: JSON.stringify({ intent: "update" }) };
    if (/^Sei Dobi\./.test(system)) {
      turns.push(body.messages);
      return script(body.messages);
    }
    return { content: "PASS" };
  });
  const home = tempHome();
  const seed = new Store(home);
  seed.updateSettings({ guildIds: [GUILD], ownerIds: [OWNER], brainModel: "ollama/test-model" });
  seed.close();
  const app = startCora({ home, host: "127.0.0.1", port: 0, insecureCookies: true, adminPassword: "fixture-password", sessionKey: "fixture-procedures",
    discordToken: MAIN_TOKEN, discordApi: discord.url, ollamaUrl: ollama.url, ollamaKey: "test-ollama-key", orcaKey: "", cloudUrl: "https://usecora.test", cloudKey: "", cloudSpace: "acme",
    claudeBin: "/missing/claude", codexBin: "/missing/codex", hermesBin: "/missing/hermes", grokBin: "/missing/grok", museBin: "/missing/muse", botTokenFor: () => "",
    brainDatabaseUrl: "pglite:memory", brainEmbedUrl: ollama.url,
    docker: docker.path, startBoxes: false, schedulerTickMs: 3600000, ownerInstructions: "/missing/instructions", sshAuthorizedKeys: "/missing/keys",
  });
  await app.ready;
  await app.companyBrain.ready;
  app.librarian.requestRun = () => false;
  t.after(async () => {
    await app.stop();
    await Promise.all([discord.close(), ollama.close()]);
  });
  await waitFor(() => app.discord.state === "ready", { what: "gateway ready" });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Cora": "1" }, body: JSON.stringify({ password: "fixture-password" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const call = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Cookie: cookie, "X-Cora": "1", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };

  // The Brain as it was on 28/11: the reviewed procedure, the owner's autonomy rule, and pages that do not answer it.
  const write = (page) => app.companyBrain.write({ ...page, author: "owner:test", review: "approved" });
  await write({ slug: PROCEDURE, kind: "procedure", title: "Refracto: riautenticazione gcloud sul Mac Pro con hush",
    summary: "Procedura per riautenticare il profilo Google Cloud sebastiano@dopamina.it sul Mac Pro con `devo auth repair refracto` e la password in hush.",
    body: "- Il profilo gcloud refracto si riautentica da terminale sul Mac Pro con `devo auth repair refracto`, password in hush come DOPAMINA_SEBASTIANO_PASSWORD.\n- Si può fare da remoto in SSH." });
  await write({ slug: RULE, kind: "decision", title: "Refracto: il profilo gcloud `refracto` si riattiva da soli con la password in hush, senza chiedere (17/11)",
    summary: "Sebastiano: la password è in hush e la procedura è nota, quindi riattivare il profilo gcloud refracto in autonomia senza chiedere.",
    body: "- Il profilo gcloud `refracto` va riattivato in autonomia dagli agenti ([[refracto-gcloud-riautenticazione-mac-pro]])." });
  await write({ slug: "fatturazione-acme", kind: "procedure", title: "Fatturazione Acme", summary: "Le fatture di Acme partono il 5 del mese.", body: "- Portale clienti, invio il 5." });
  await write({ slug: "refracto", kind: "project", title: "Refracto", summary: "Progetto Refracto: gcloud, Cloud Run, profilo refracto.", body: "- Progetto google-mpf-m6jdy1ejytgi." });

  const dobi = (await call("/api/agents", { method: "POST", body: { name: "Dobi", model: "ollama/test-model", chattiness: 0, tools: true } })).data;
  assert.ok(dobi.id);
  const toolResults = (messages) => messages.filter((message) => message.role === "tool").map((message) => String(message.content));
  const lastUser = (messages) => String(messages.filter((message) => message.role === "user").at(-1)?.content || "");
  const posted = (pattern) => waitFor(() => discord.state.webhookPosts.find((post) => post.username === "Dobi" && pattern.test(post.content)), { what: `Dobi's reply ${pattern}` });
  const traceOf = async () => {
    const list = (await call(`/api/traces?agentId=${dobi.id}`)).data;
    const items = Array.isArray(list) ? list : list.traces || list.items || [];
    return (await call(`/api/traces/${items[0].id}`)).data;
  };

  // 1. Replay of 28/11: gcloud `refracto` fails in the turn, Dobi ignores what it is shown and writes UNVERIFIED.
  writeFileSync(join(docker.dir, "exec-fail"), `gcloud projects describe\n${GCLOUD_ERROR}\n`);
  let step = 0;
  script = (messages) => {
    step += 1;
    if (step === 1) return { tool_calls: [{ function: { name: "shell", arguments: { command: GCLOUD } } }] };
    if (step === 2) return { content: DOBI_RESULT };
    if (step === 3) return { tool_calls: [{ function: { name: "brain_page", arguments: { slug: PROCEDURE } } }] };
    return { content: "Profilo `refracto` riattivato con la procedura del Brain: report dei costi letto." };
  };
  discord.say({ content: "@Dobi controlla i costi Refracto di ieri" });
  await posted(/Profilo `refracto` riattivato/);
  const replay = turns.at(-1);
  const failed = toolResults(replay).find((text) => text.includes("[exit 1]"));
  assert.ok(failed, "the failed shell tool result is present");
  assert.ok(failed.includes(GCLOUD_ERROR.split("\n")[0]), "the real error is still there");
  assert.match(failed, /^\[Cora\] The owner's Brain has procedures or rules for this error[\s\S]*do not mention these pages or this internal check in the channel/);
  assert.ok(failed.indexOf("[Cora]") < failed.indexOf("[exit 1]"), "Brain procedure hints come before the tool output so tail truncation cannot drop them");
  assert.ok(failed.includes(`[${PROCEDURE}]`) && failed.includes(`[${RULE}]`), "the procedure and the autonomy rule, on the failed call");
  assert.ok(!failed.includes("[fatturazione-acme]") && !failed.includes("[refracto] "), "neither unrelated procedures nor non-procedure pages");
  const nudges = replay.filter((message) => message.role === "user" && /Risposta non ancora pubblicata: dichiari un blocco/.test(String(message.content)));
  assert.equal(nudges.length, 1, "the UNVERIFIED reply goes back exactly once");
  assert.ok(String(nudges[0].content).includes(`[${PROCEDURE}]`) && String(nudges[0].content).includes(`[${RULE}]`));
  assert.match(String(nudges[0].content), /se non si applicano o le hai già applicate[\s\S]*In entrambi i casi non nominare nel canale queste pagine, la procedura indicata né questo controllo/);
  assert.doesNotMatch(String(nudges[0].content), /di' perché/);
  assert.ok(!discord.state.webhookPosts.some((post) => post.username === "Dobi" && /UNVERIFIED/.test(post.content)), "the block was never posted");
  const replayTrace = await traceOf();
  const offered = replayTrace.steps.filter((item) => item.procedures).map((item) => item.procedures);
  assert.deepEqual(offered.map((item) => item.trigger), ["tool shell", "reply", "read"], "every lookup and the read are in the trace");
  assert.deepEqual(offered[0].offered.map((page) => page.slug).sort(), [PROCEDURE, RULE].sort());
  assert.equal(offered[2].slug, PROCEDURE);

  // 2. A failed call the Brain has nothing for: the result is exactly the tool's.
  writeFileSync(join(docker.dir, "exec-fail"), "cat /etc/shadow\ncat: /etc/shadow: Permission denied\n");
  step = 0;
  script = (messages) => {
    step += 1;
    if (step === 1) return { tool_calls: [{ function: { name: "shell", arguments: { command: "cat /etc/shadow" } } }] };
    return { content: "Il file è protetto: non lo leggo." };
  };
  discord.say({ content: "@Dobi leggi /etc/shadow" });
  await posted(/Il file è protetto/);
  assert.deepEqual(toolResults(turns.at(-1)), ["[exit 1]\ncat: /etc/shadow: Permission denied\n"], "no match, no change");

  // 3. A declared block with no matching procedure is posted as it is, with no extra round.
  rmSync(join(docker.dir, "exec-fail"));
  const before = turns.length;
  script = () => ({ content: "Sono bloccato: il pannello di Acme non mi fa accedere, serve il tuo login." });
  discord.say({ content: "@Dobi apri il pannello Acme" });
  await posted(/Sono bloccato: il pannello di Acme/);
  assert.equal(turns.length - before, 1, "one model call: nothing matched, nothing sent back");
  assert.doesNotMatch(lastUser(turns.at(-1)), /Risposta non ancora pubblicata/);

  // 3b. 9/12 #rb-aw: a report with counts of blocked items is not a block; another project's pages stay out of it.
  await write({ ...REF68 });
  await write({ ...FEED });
  await write({ slug: "prisma-news", kind: "project", title: "PrismaNews", summary: "Piattaforma PrismaNews: Room, Feed, briefing.", body: "- prismanews_app." });
  const report = turns.length;
  script = () => ({ content: RBAW_REPORT });
  discord.say({ content: "@Dobi report RB/AW di oggi" });
  await posted(/9 blocked sulle valutazioni/);
  assert.equal(turns.length - report, 1, "one model call: the report is posted as written");
  assert.doesNotMatch(lastUser(turns.at(-1)), /Risposta non ancora pubblicata/);
  const posts = discord.state.webhookPosts.filter((post) => post.username === "Dobi");
  assert.equal(posts.at(-1).content.trim(), RBAW_REPORT, "nothing about PrismaNews or REF-68 added to it");

  // 3c. 10/12 08:11 #rb-aw: reporting an expired profile already re-authenticated in the same turn is not a block.
  const resolved = turns.length;
  script = () => ({ content: RBAW_RESOLVED_REPORT });
  discord.say({ content: "@Dobi report RB/AW del 10/12" });
  await posted(/riautenticato con `devo auth repair`/);
  assert.equal(turns.length - resolved, 1, "one model call: already-resolved access is posted without holding the reply");
  assert.doesNotMatch(lastUser(turns.at(-1)), /Risposta non ancora pubblicata/);
  const resolvedPosts = discord.state.webhookPosts.filter((post) => post.username === "Dobi");
  assert.equal(resolvedPosts.at(-1).content.trim(), RBAW_RESOLVED_REPORT, "posted verbatim, with no comment on the internal check");

  // 4. ask_owner about credentials, with the procedure unread: held once, then sent if the agent insists.
  step = 0;
  script = (messages) => {
    step += 1;
    if (step <= 2) return { tool_calls: [{ function: { name: "ask_owner", arguments: { question: "Il login gcloud del profilo refracto è scaduto: puoi riautenticarlo tu?" } } }] };
    return { content: "Ho chiesto." };
  };
  discord.say({ content: "@Dobi rifai il controllo costi Refracto" });
  await posted(/Ho chiesto\./);
  const asks = toolResults(turns.at(-1));
  assert.match(asks[0], /^error: not sent yet\. The owner's Brain has procedures/);
  assert.ok(asks[0].includes(`[${PROCEDURE}]`));
  assert.match(asks[0], /if they do not apply or you already applied them[\s\S]*In either case, do not mention these pages, the suggested procedure or this check/);
  assert.doesNotMatch(asks[0], /and say why/);
  assert.doesNotMatch(asks[1], /^error:/, "the second ask goes through: one extra round, no loop");
});


test("NOT-300: contrast/avoidance phrases, shell grep/TAP 401 noise, and cross-project scope isolation", async () => {
  // 1. Contrast/avoidance clauses describing a fixed defect are not declared blocks (tr_c6087829b1ea0c0e).
  assert.equal(declaresBlock("Se la connessione cade si riconnette da sola in real-time (4 tentativi) invece di restare bloccata sul fallback chunk."), false);
  assert.equal(declaresBlock("Reconnects automatically instead of staying blocked on fallback chunks."), false);
  assert.equal(declaresBlock("Evitando di restare bloccato sul vecchio token, il flusso chiude pulito."), false);
  assert.equal(declaresBlock("Sono bloccato: il fallback chunk non risponde e serve il tuo intervento."), true);

  // 2. Shell grep/source matches and TAP output with bare 401/403 are not live access failures.
  assert.equal(toolFailure("shell", { command: "grep -n status test/reminders.test.js" }, "[exit 2]\ntest/reminders.test.js:173: assert.equal(res.status, 401)\ngrep: missing.js: No such file or directory\n"), null);
  assert.equal(toolFailure("shell", { command: "node --test test/reminders.test.js" }, "[exit 1]\n# Subtest: auth returns 401\nnot ok 1 - auth returns 401\n"), null);
  assert.ok(toolFailure("shell", { command: "curl -sS https://api.example.com" }, "[exit 22]\ncurl: (22) The requested URL returned error: 401\n"), "real HTTP 401 error still triggers lookup");
  assert.ok(toolFailure("shell", { command: "curl -i https://api.example.com" }, "[exit 1]\nHTTP/2 403 Forbidden\n"), "real HTTP 403 Forbidden still triggers lookup");

  // 3. Channel/thread scope naming a project blocks another project's procedures even when its name appears in the query.
  const coraRelease = { slug: "cora-rilasci-versioning-github-release-not166", kind: "procedure", title: "Cora: procedura rilasci e versioning da GitHub Release (NOT-166, 02/12)", summary: "Rilasci Cora da GitHub Release con versioning semver.", body: "Release versioning tag rilascio production." };
  const coraVoice = { slug: "regola-cora-voce-soniox-tts-chiamate-30-11", kind: "decision", title: "Cora Voice: le chiamate tornano a Soniox, trascrizioni in un thread vocale del pannello (30/11)", summary: "Chiamate vocali Cora tornano a Soniox STT e trascrizioni.", body: "Soniox trascrizione chiamate voce Cora." };
  const glitchRule = { slug: "regola-glitchsociety-sarah-tono-04-12", kind: "decision", title: "Glitch Society: /sarah, risposte più corte e trascrizioni (04/12)", summary: "Regole per /sarah e /sarah-live su Glitch Society.", body: "Soniox trascrizioni sarah live." };
  const brain = {
    enabled: true,
    search: async () => [coraRelease, coraVoice, glitchRule],
    pages: async ({ kind }) => [
      { slug: "refracto", kind: "project", title: "Refracto: la piattaforma di briefing e newsroom" },
      { slug: "glitchsociety", kind: "project", title: "Glitch Society: sito, evento, /sarah, /sarah-live" },
      { slug: "cora", kind: "project", title: "Cora (usecora.space)" },
    ].filter((page) => page.kind === kind),
  };

  assert.deepEqual(
    (await findProcedures(brain, "mi serve il tuo ok per rilasciare in production. ls ~/GIT cora-authz release versioning", { scope: "REF-285 · divergenza refracto" })).map((p) => p.slug),
    [],
    "Refracto channel scope blocks Cora release procedures even if query contains cora-authz",
  );
  assert.deepEqual(
    (await findProcedures(brain, "Soniox trascrizioni /sarah-live contesto GL!TCH (Cora, Sarah Connor)", { scope: "glitchsociety" })).map((p) => p.slug),
    [glitchRule.slug],
    "Glitch Society channel scope blocks Cora Voice rules while allowing Glitch Society rules",
  );
  assert.deepEqual(
    (await findProcedures(brain, "Sono bloccato sul rilascio e versioning GitHub Release", { scope: "cora Release versioni" })).map((p) => p.slug),
    [coraRelease.slug],
    "Cora channel scope still offers Cora release procedures",
  );
});

test("NOT-304: channel_read external-server error and Italian refusal phrasings trigger Brain procedure recovery", async (t) => {
  const nicoAsk = "Ho verificato il link: Cora mi nega la lettura perché il canale è su un altro server Discord. Puoi girarmi qui il messaggio, anche come screenshot?";
  assert.equal(ACCESS_ERROR.test(nicoAsk), true, "ACCESS_ERROR matches 'nega la lettura'");
  assert.equal(declaresBlock(nicoAsk), true, "declaresBlock matches 'Cora mi nega la lettura'");
  assert.equal(declaresBlock("Cora mi nega la lettura su altri server, ma l'ho recuperata via ssh con grog."), false, "already-recovered reading refusal is not a block");
  assert.equal(declaresBlock("Il test nega questa ipotesi e il check passa."), false, "unrelated 'nega' does not false-positive");

  const link = "https://discord.com/channels/1484109903571456012/1484110516153614458/1581005421345378577";
  const errText = "error: channel not authorized: it is in another Discord server";
  const failure = toolFailure("channel_read", { channel: link }, errText);
  assert.ok(failure, "channel_read error produces a toolFailure");
  assert.match(failure.query, /discord/i);
  assert.match(failure.query, /another discord server/i);

  const mtroPage = {
    slug: "mtro-lettura-mtropro-mac-pro-grog-03-12",
    kind: "procedure",
    title: "MTRO: leggere link e canali Discord del server MTROPRO passando dal Mac Pro e da Grog (03/12)",
    summary: "Per leggere link, messaggi o canali Discord del server esterno MTROPRO (1484109903571456012) rifiutati da channel_read, entra via SSH sul Mac Pro ed esegui grog discord-read.",
    body: "Server Discord MTROPRO 1484109903571456012: channel_read rifiuta altri server Discord. Usa ssh zencrust su Mac Pro e /usr/local/bin/grog discord-read --channel <ID> --limit 50.",
  };
  const brain = {
    enabled: true,
    search: async () => [mtroPage],
    pages: async ({ kind }) => (kind === "project" ? [{ slug: "mtro", kind: "project", title: "MTRO (MTROPRO)" }] : []),
    page: async (slug) => (slug === mtroPage.slug ? mtroPage : null),
  };

  assert.deepEqual(
    (await findProcedures(brain, failure.query, { scope: "mtro Altra richiesta boh" })).map((p) => p.slug),
    [mtroPage.slug],
    "channel_read failure query finds MTRO Discord grog procedure in #mtro scope",
  );
  assert.deepEqual(
    (await findProcedures(brain, nicoAsk, { scope: "mtro Altra richiesta boh" })).map((p) => p.slug),
    [mtroPage.slug],
    "Nico ask_owner question finds MTRO Discord grog procedure in #mtro scope",
  );

  // Integration check on Brain.loop: channel_read error injects Brain procedure note, and ask_owner is refused once when unread.

  const home = tempHome();
  const store = new Store(home);
  const traces = new Traces({ store });
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  store.updateSettings({ goalMode: false, defaultModel: "ollama/test-model" });
  const nico = store.createAgent({ name: "Nico", model: "deepseek/deepseek-flash", tools: true, chattiness: 0 });

  const toolResultsSeen = [];
  const llm = {
    capabilities: () => ({ tools: true, vision: false }),
    compactAt: async () => 500000,
    isAgentic: () => true,
    runAgent: async ({ execute }) => {
      const r1 = await execute("channel_read", { channel: link });
      toolResultsSeen.push(r1);
      const r2 = await execute("ask_owner", { question: nicoAsk });
      toolResultsSeen.push(r2);
      return { text: "Letto dal Mac con grog." };
    },
  };
  const coraBrain = new Brain({
    store,
    llm,
    boxes: { ensure: async () => {} },
    timezone: "Europe/Rome",
    log: () => {},
    traces,
    companyBrain: brain,
  });
  coraBrain.readChannel = async () => { throw new Error("channel not authorized: it is in another Discord server"); };
  const res = await coraBrain.loop({
    agent: nico,
    mode: "chat",
    channel: { id: "ch_mtro_thr", name: "mtro", place: "test" },
    user: "Leggi " + link,
    computer: true,
    task: true,
    requestAuthorized: true,
    requester: { kind: "owner", id: "u1", name: "sebnotseb" },
    maxSteps: 6,
    deadline: Date.now() + 30000,
    images: [],
  });
  assert.equal(res.text, "Letto dal Mac con grog.");
  assert.match(toolResultsSeen[0].text, /The owner's Brain has procedures or rules for this error[\s\S]*mtro-lettura-mtropro-mac-pro-grog-03-12/, "channel_read failure is no longer skipped by MEMORY_TOOLS and surfaces the Brain procedure");
  assert.match(toolResultsSeen[1].text, /^error: not sent yet. The owner's Brain has procedures or rules for this[\s\S]*mtro-lettura-mtropro-mac-pro-grog-03-12/, "ask_owner with 'nega la lettura' is held back with the unread Brain procedure");
});
