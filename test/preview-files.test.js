import assert from "node:assert/strict";
import { test } from "node:test";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { storeGroups } from "../src/preview-demo.js";
import { runOnce } from "../src/preview-pipeline.js";
import { PREVIEW_TOOLS } from "../src/preview.js";
import { executeTool, OWN_TOOLS, TOOL_DEFS } from "../src/tools.js";
import { requestedLanguage, stripQuoted, textLanguage } from "../src/prompt-lang.js";

const BRIEF = JSON.stringify({ summary: "Makes things.", products: ["Things"], audience: "People", tone: "Plain", focus: "posts" });

test("create_file writes the agent's text as a real file and posts it in the chat; only text formats, never empty", async (t) => {
  const f = await knowledgeWorld({ previewMinutes: 60 }); t.after(f.close);
  const posted = [];
  const ctx = { store: f.app.store, agent: { id: "ag_x", name: "Mara" }, channelId: "web-ag_x", postFile: async (file, caption) => { posted.push({ ...file, caption }); } };
  const ok = await executeTool({ name: "create_file", args: { name: "posts week 48.md", content: "# Two posts\n\nFirst.", caption: "This week's posts" } }, ctx);
  assert.match(ok.text, /^posted posts week 48\.md/);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, "text/markdown");
  assert.equal(posted[0].data.toString("utf8"), "# Two posts\n\nFirst.");
  assert.equal(posted[0].caption, "This week's posts");
  assert.equal((await executeTool({ name: "create_file", args: { name: "../../etc/leads.csv", content: "a,b" } }, ctx)).text.startsWith("posted leads.csv"), true, "a path never leaves the name");
  assert.match((await executeTool({ name: "create_file", args: { name: "run.sh", content: "rm -rf /" } }, ctx)).text, /^error: use one of these extensions/);
  assert.match((await executeTool({ name: "create_file", args: { name: "empty.md", content: "  " } }, ctx)).text, /^error: content is empty/);
  assert.match((await executeTool({ name: "create_file", args: { name: "a.md", content: "x" } }, { ...ctx, postFile: null })).text, /^error: there is no chat/);
  assert.equal(posted.length, 2);
  assert.ok(OWN_TOOLS.has("create_file") && PREVIEW_TOOLS.has("create_file"));
});

test("the demo space: a file a preview agent makes downloads for its company only", async (t) => {
  const f = await knowledgeWorld({ previewMinutes: 60 }); t.after(f.close);
  const previews = new Map(); const mails = [];
  const request = (id, email, company, site) => previews.set(id, { id, email, company, site, archetype: "marketer", lang: "en", status: "requested", space: "" });
  const deps = {
    now: () => Date.now(), log: () => {}, space: "demo", base: f.base, chat: async () => BRIEF,
    site: async (url) => [{ url, title: "Home", description: "A company", headings: [], text: "" }],
    mail: async (message) => { mails.push(message); },
    groups: storeGroups(f.app, { model: "ollama/gpt-oss:120b", minutes: 60 }),
    cloud: { list: async (status) => [...previews.values()].filter((item) => item.status === status), update: async (id, body) => { Object.assign(previews.get(id), body); }, firstMessage: async () => {} },
  };
  const linkOf = (to) => new URL(/https?:\/\/\S+\/auth\/preview\?token=[\w-]+/.exec(mails.find((mail) => mail.to === to).text)[0]);
  const signIn = async (to) => {
    const link = linkOf(to);
    const res = await fetch(`${f.base}${link.pathname}${link.search}`, { redirect: "manual", headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
    return (res.headers.get("set-cookie") || "").split(";")[0];
  };
  request("pv_a", "anna@acme.com", "Acme", "https://acme.com");
  request("pv_g", "gina@globex.com", "Globex", "https://globex.com");
  await runOnce(deps);
  const anna = await signIn("anna@acme.com");
  const gina = await signIn("gina@globex.com");
  const state = await (await fetch(`${f.base}/api/state`, { headers: { cookie: anna, "x-cora": "1" } })).json();
  const agent = f.app.store.agent(state.preview.agents[0].id);
  const room = `web-${agent.id}`;
  const [item] = f.app.orchestrator.postWeb(agent, f.app.orchestrator.state(room), "This week's posts", { name: "posts.md", data: Buffer.from("# Posts\n"), type: "text/markdown" });
  assert.ok(item.file?.id);
  const messages = await (await fetch(`${f.base}/api/rooms/${room}/messages?limit=10`, { headers: { cookie: anna, "x-cora": "1" } })).json();
  assert.equal(messages.messages.at(-1).file.name, "posts.md");
  const download = await fetch(`${f.base}/api/files/${item.file.id}`, { headers: { cookie: anna, "x-cora": "1" } });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), "# Posts\n");
  assert.match(download.headers.get("content-disposition"), /attachment; filename="posts\.md"/);
  assert.equal((await fetch(`${f.base}/api/files/${item.file.id}`, { headers: { cookie: gina, "x-cora": "1" } })).status, 404, "another company never gets it");
});

test("a file's caption in another language than the agent's is left out, so the chat never switches language under a file", async (t) => {
  const f = await knowledgeWorld({ previewMinutes: 60 }); t.after(f.close);
  const posted = [];
  const ctx = (language) => ({ store: f.app.store, agent: { id: "ag_x", name: "Maya", ...(language ? { language } : {}) }, channelId: "web-ag_x", postFile: async (file, caption) => { posted.push(caption); } });
  const make = (caption, language) => executeTool({ name: "create_file", args: { name: "noto.html", content: "<p>Noto</p>", caption } }, ctx(language));
  await make("One-pager Noto aggiornata: prezzo 9 € e acquisto su letzgo.guide/noto.", "en");
  await make("Updated one-pager: 9 € and letzgo.guide/noto on every CTA.", "en");
  await make("Web de una página, con el precio y el enlace de compra.", "es");
  await make("Sito aggiornato: prezzo 9 € e acquisto su letzgo.guide/noto", "");
  await make("Noto", "en");
  assert.deepEqual(posted, ["", "Updated one-pager: 9 € and letzgo.guide/noto on every CTA.", "Web de una página, con el precio y el enlace de compra.", "Sito aggiornato: prezzo 9 € e acquisto su letzgo.guide/noto", "Noto"]);
  const schema = TOOL_DEFS.find((tool) => tool.name === "create_file").parameters.properties;
  assert.equal(Object.keys(schema)[0], "caption", "the caption is written before the file, while the message's language is in front of the model");
});

test("textLanguage tells Cora's four languages apart in a short line and stays silent when unsure", () => {
  assert.equal(textLanguage("Aggiornato: prezzo 9 € e link letzgo.guide/noto su tutti i pulsanti."), "it");
  assert.equal(textLanguage("Updated: the price and the buy link are now on every button."), "en");
  assert.equal(textLanguage("Actualizado: el precio y el enlace de compra en todos los botones."), "es");
  assert.equal(textLanguage("Aktualisiert: der Preis und der Link sind jetzt auf der Seite."), "de");
  assert.equal(textLanguage("noto.html"), "");
  assert.equal(textLanguage(""), "");
});

test("textLanguage counts only words: the letters inside ids, hashes and links do not make a reply another language", () => {
  assert.equal(textLanguage("Me lo segno. [saved [mem_a24cd96a9385]]"), "");
  assert.equal(textLanguage("Fatto, è nella memoria mem_a24cd96a9385."), "it");
  assert.equal(textLanguage("È su main con a1ba2a9 e a3f2a8c."), "it");
  assert.equal(textLanguage("Il link è https://usecora.space/de/docs/de/"), "it");
  assert.equal(textLanguage("The new version is on the site: https://usecora.space/it/docs"), "en");
});

test("textLanguage does not take «a» and «in» for English: they are Italian, Spanish and German words too", () => {
  assert.equal(textLanguage("metti in Done a mano"), "");
  assert.equal(textLanguage("Ho messo in Done NOT-192 a mano."), "");
  assert.equal(textLanguage("Fatto in 7e70e16 e v0.9.1: a posto."), "");
  assert.equal(textLanguage("I put it in a new file."), "en");
  assert.equal(textLanguage("Can you talk to me in English?"), "en");
  assert.equal(textLanguage("Kannst du mir die Datei schicken?"), "de");
  assert.equal(textLanguage("Voy a la página del precio."), "es");
  assert.equal(textLanguage("Der Link ist jetzt in der Datei."), "de");
});

test("NOT-318: stripQuoted and textLanguage ignore blockquotes, code blocks, inline code, quoted strings and Discord/Telegram wrappers", () => {
  const nicoDraft = [
    "Ecco la bozza in inglese per Dre:",
    "",
    "> Hey Dre, thanks for flagging this. We checked the booking and updated the reservation dates so the checkout matches what Airbnb shows on the portal. Please let us know if you need anything else.",
  ].join("\n");
  assert.equal(textLanguage(nicoDraft), "it", "longer English blockquote does not flip an Italian reply to English");

  const shortIntroDraft = [
    "Bozza:",
    "> Hey Dre, thanks for flagging this. We checked the booking and updated the reservation dates so the checkout matches.",
  ].join("\n");
  assert.equal(textLanguage(shortIntroDraft), "", "short unclassifiable intro + English blockquote stays silent");

  const discordMultiQuote = "Ecco la risposta per Dre:\n>>> Hey Dre, thanks for flagging this.\nWe checked the booking and updated every reservation date for you.";
  assert.equal(textLanguage(discordMultiQuote), "it", "Discord >>> multi-line blockquote is excluded");

  const fencedQuote = [
    "@Radix, ho letto il messaggio dal Mac Pro con `grog`. L’autore è **Dre**.",
    "",
    "```text",
    "<@115875309248577543> (reminder for me) - did we downgrade Mehana Ho'opii, so she's not getting charged going forward. I'd like to get her on the web page plan.",
    "```",
  ].join("\n");
  assert.equal(textLanguage(fencedQuote), "it", "fenced English code block does not override Italian prose");

  const fourTickFence = "Ecco il risultato:\n````xml\n```\nThe new version is on the site and every button is updated for your page.\n```\n````\nTutto confermato qui.";
  assert.equal(textLanguage(fourTickFence), "it", "4-backtick fenced block is stripped cleanly without eating trailing prose");

  const singleLineFence = "```the updated version of the page is on the site``` — Ecco il riepilogo aggiornato con tutti i pulsanti.";
  assert.equal(textLanguage(singleLineFence), "it", "single-line backtick span does not swallow the rest of the message");

  const quotedError = 'Ho controllato il log: il server ha risposto "The requested entity was not found on the server and your request could not be completed" e `error: your page is not updated yet`.';
  assert.equal(textLanguage(quotedError), "it", "inline code and double-quoted English text are ignored");
  assert.match(stripQuoted('Schermo 12" e monitor 15" con il nuovo cavo.'), /12" e monitor 15"/, "inch marks are not stripped as quotes");
  assert.equal(textLanguage('L\x27errore c\x27è ancora e non abbiamo il file nuovo.'), "it", "apostrophes do not break Italian detection");

  const discordReplyHeader = '(in risposta a Dre: "Hey guys, did we downgrade Mehana so she is not getting charged going forward? I would like to get her on the web page plan.") @Nico controlla';
  assert.equal(textLanguage(discordReplyHeader), "", "Discord reply header quoting an English message does not make an Italian call English");

  const discordEmbed = "@Radix controlla questo link [embed: Fix turn glitches — This PR updates the language check and adds tests for your page and buttons]";
  assert.equal(textLanguage(discordEmbed), "it", "Discord embed wrapper in English does not override Italian prose");

  const pastedEmail = [
    "Controlla questa email di Stripe:",
    "",
    "Hi Sebastiano,",
    "Your payout is currently on hold because we need additional verification documents for your business account. Please submit the requested files on the portal.",
  ].join("\n");
  assert.equal(textLanguage(pastedEmail, { preferOpening: true }), "it", "Italian opening before an unquoted pasted English email stays Italian");

  const colonSingleNewline = "Controlla questa risposta:\nYour payout is on hold because we need additional verification documents for your business account. Please submit the requested files.";
  assert.equal(textLanguage(colonSingleNewline, { preferOpening: true }), "it", "colon-terminated Italian intro line before pasted English body stays Italian");

  const mixedBilingual = "Per Dre:\n\nHi Dre, we checked your booking and updated the checkout dates on our side.\n\nDimmi se questa risposta va bene oppure se vuoi cambiare qualcosa.";
  assert.equal(textLanguage(mixedBilingual), "", "balanced bilingual prose is too uncertain to force a rewrite");
  assert.equal(textLanguage("Ecco la pagina aggiornata: il prezzo è ora su tutti i pulsanti."), "it");
  const brief = "Il resto è a posto.";
  const english = "The new price is on the page and we have updated every button for you.";
  assert.equal(textLanguage(brief + "\n\n" + english), "en");
  assert.equal(textLanguage(english + "\n\n" + brief), "en");
  assert.equal(textLanguage(brief + "\n\n> " + english), "it");
});

test("NOT-318: requestedLanguage understands sending and composing a message", () => {
  for (const verb of ["manda", "invia", "metti", "fai", "spedisci", "consegna", "componi", "stendi", "gira", "passa"]) {
    assert.equal(requestedLanguage("@Nico " + verb + " la mail in inglese a Phil"), "en", verb);
  }
  assert.equal(requestedLanguage("Mandala in tedesco"), "de");
  assert.equal(requestedLanguage("Fammi una risposta in spagnolo"), "es");
  assert.equal(requestedLanguage("Non inviare la mail in inglese"), "");
  assert.equal(requestedLanguage("Perché la manda in inglese?"), "");
  assert.equal(requestedLanguage("Controlla se manda la mail in inglese"), "");
  assert.equal(requestedLanguage("Come si manda la mail in inglese?"), "");
  assert.equal(requestedLanguage("Sai se la manda in inglese?"), "");
  assert.equal(requestedLanguage("Controlla la mail e manda la risposta in inglese"), "en");
  assert.equal(requestedLanguage("Controlla la mail in inglese e invia il codice"), "");
  assert.equal(requestedLanguage("Ti ha inviato la mail in inglese?"), "");
  assert.equal(requestedLanguage("Metti il testo in inglese, non in italiano"), "en");
  assert.equal(requestedLanguage("Fai un controllo sulla mail in inglese"), "");
  assert.equal(requestedLanguage("Guarda il testo:\n> manda la mail in inglese"), "");
});

test("NOT-318: requestedLanguage detects explicit target-language requests and ignores complaints, negations and read-only mentions", () => {
  assert.equal(requestedLanguage("@Nico prepara una risposta in inglese per Dre"), "en");
  assert.equal(requestedLanguage("@Nico traducilo in inglese"), "en");
  assert.equal(requestedLanguage("@Nico bozza in inglese per Dre"), "en");
  assert.equal(requestedLanguage("@Nico scrivi in italiano, non in inglese"), "it");
  assert.equal(requestedLanguage("@Nico translate this into German"), "de");
  assert.equal(requestedLanguage("@Nico scrivi la mail in spagnolo"), "es");
  assert.equal(requestedLanguage("@Nico perché hai risposto in inglese?"), "");
  assert.equal(requestedLanguage("@Nico hai risposto in inglese a un messaggio italiano"), "");
  assert.equal(requestedLanguage("@Nico non rispondere in inglese"), "");
  assert.equal(requestedLanguage("@Nico guarda questo testo in inglese e dimmi cosa dice"), "");
  assert.equal(requestedLanguage("@Nico controlla questa bozza in inglese"), "");
});
