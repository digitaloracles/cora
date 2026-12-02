import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { knowledgeWorld } from "./knowledge-fixtures.js";
import { mailWorld } from "./mail-fixtures.js";
import { googleConnectorFixture } from "./google-connector-fixtures.js";
import { fakeSoniox } from "./helpers.js";
import { Voice } from "../src/voice.js";
import { captionTurns } from "../src/meet.js";
import { privateRoom } from "../src/rooms.js";

test("Meet OAuth saves one shared identity without giving agents a Gmail connection", async (t) => {
  const instance = await mailWorld(t);
  const google = await googleConnectorFixture(t, instance);
  const path = "/api/settings/google-meet";
  assert.equal((await instance.call(path, { method: "POST", asMember: true })).status, 403);
  const { response, authorize } = await google.connect(path);
  assert.equal(response.status, 200);
  assert.deepEqual(authorize.searchParams.get("scope").split(" ").sort(), ["email", "https://www.googleapis.com/auth/calendar.readonly", "openid", "profile"]);
  assert.equal(authorize.searchParams.get("access_type"), "offline");
  const connected = (await instance.call(path)).data;
  assert.deepEqual(connected.account, { email: "robin+google@ambox.dev", name: "Shared Meet QA" });
  assert.equal(connected.calendar.on, true);
  assert.equal(instance.app.googleConnector.records().length, 0);
  // The calendar is read with the broker's refreshed token, never the Gmail connections' one.
  const owner = instance.app.store.panelUsers()[0].id;
  google.events.push({ id: "ev1", summary: "Weekly", hangoutLink: "https://meet.google.com/abc-defg-hij", start: { dateTime: new Date().toISOString() }, end: { dateTime: new Date(Date.now() + 3600000).toISOString() }, attendees: [{ email: "robin+fab@ambox.dev" }] });
  const events = await instance.app.googleConnector.meetEvents(owner, { from: Date.now() - 60000, to: Date.now() + 3600000 });
  assert.deepEqual(events.map((event) => event.id), ["ev1"]);
  const read = google.requests.find((item) => item.path.startsWith("/calendar/"));
  const query = new URL(read.path, "http://x").searchParams;
  assert.equal(query.get("singleEvents"), "true");
  assert.equal(read.authorization, "Bearer fixture-google-access");
  assert.equal((await instance.call(path, { method: "DELETE" })).data.account, null);
  assert.equal(await instance.app.googleConnector.meetEvents(owner, { from: Date.now(), to: Date.now() + 60000 }), null);
});

test("an event that invites an agent's alias sends it into the call when it starts, once, and the settings show the invitations", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);
  const { meet, boxes, store, artifacts, orchestrator, googleConnector } = f.app;
  meet.stopCalendar();
  const agent = (name, extra = {}) => store.createAgent({ name, brainOwnerId: f.alice.user.id, tools: true, enabled: true, model: "ollama/test-model", ...extra });
  const fab = agent("Fab"), ada = agent("Ada"), radix = agent("Radix");
  for (const item of [fab, ada]) meet.save(item.id, { enabled: true });
  const first = artifacts.createFolder({ path: "meetings/clienti", createdBy: { kind: "user", id: f.alice.user.id } });
  const chosen = artifacts.createFolder({ path: "meetings/team", createdBy: { kind: "user", id: f.alice.user.id } });
  artifacts.createFolder({ path: "meetings/foreign", createdBy: { kind: "user", id: f.bob.user.id } });
  store.setValue(googleConnector.meetIdentityKey(f.alice.user.id), { email: "team@gmail.com", name: "Cora Team", subject: "team", connectedBy: f.alice.user.id, calendar: true });
  const now = Date.parse("2026-11-30T14:00:20Z");
  const at = (minutes) => new Date(now + minutes * 60000).toISOString();
  const event = (id, minutes, attendees, extra = {}) => ({ id, summary: `Call ${id}`, status: "confirmed", organizer: { email: "seb@example.test", displayName: "Seb" },
    start: { dateTime: at(minutes) }, end: { dateTime: at(minutes + 30) }, attendees, conferenceData: { entryPoints: [{ entryPointType: "video", uri: `https://meet.google.com/${id}-defg-hij` }] }, ...extra });
  let events = [];
  const reads = [];
  googleConnector.meetEvents = async (ownerId, window) => { reads.push({ ownerId, ...window }); return events; };
  const commands = [];
  boxes.ensure = async () => {};
  boxes.meet = async (_id, [command, , settings]) => {
    commands.push(command === "start" ? { command, settings: JSON.parse(Buffer.from(settings, "base64")) } : { command });
    return command === "account" ? { email: "team@gmail.com", name: "Cora Team" } : {};
  };
  const settings = (await f.request(f.alice, "/api/settings/google-meet")).data.calendar;
  assert.equal(settings.on, true);
  assert.deepEqual(settings.folders.map((item) => item.path), ["meetings/clienti", "meetings/team"]);
  assert.equal(settings.folder, first.path);
  assert.equal((await f.request(f.alice, "/api/settings/google-meet", { method: "PUT", body: { folder: "meetings/foreign" } })).status, 404);
  assert.equal((await f.request(f.alice, "/api/settings/google-meet", { method: "PUT", body: { folder: chosen.path } })).data.calendar.folder, chosen.path);
  assert.equal((await f.request(f.bob, "/api/settings/google-meet")).data.calendar, null);

  events = [
    event("abc", 0, [{ email: "seb@example.test", responseStatus: "accepted" }, { email: "Team+Fab@gmail.com", responseStatus: "needsAction" }]),
    event("bcd", 0, [{ email: "team+ada@gmail.com", responseStatus: "declined" }]),
    event("cde", 90, [{ email: "team+ada@gmail.com" }]),
    event("def", 0, [{ email: "team+radix@gmail.com" }]),
    event("efg", -40, [{ email: "team+ada@gmail.com" }]),
    event("fgh", 0, [{ email: "team+fab@gmail.com" }], { status: "cancelled" }),
  ];
  await meet.checkCalendars(now);
  assert.equal(reads[0].ownerId, f.alice.user.id);
  assert.ok(reads[0].from < now && reads[0].to >= now + 23 * 3600000);
  const starts = commands.filter((item) => item.command === "start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].settings.url, "https://meet.google.com/abc-defg-hij");
  const session = meet.session(fab.id);
  assert.equal(session.folder, chosen.path);
  assert.equal(session.by.kind, "calendar");
  assert.equal(session.channelId, privateRoom(fab.id));
  assert.equal(session.memberUserId, f.alice.user.id);
  const fabNotices = orchestrator.state(privateRoom(fab.id)).history.filter((item) => item.kind === "bot");
  assert.equal(fabNotices.length, 1);
  assert.match(fabNotices[0].content, /Fab entra nella riunione «Call abc»[\s\S]*Seb[\s\S]*meetings\/team/);
  const radixNotices = orchestrator.state(privateRoom(radix.id)).history.filter((item) => item.kind === "bot");
  assert.equal(radixNotices.length, 1);
  assert.match(radixNotices[0].content, /non è entrato: Google Meet è spento/);
  assert.equal(orchestrator.state(privateRoom(ada.id)).history.filter((item) => item.kind === "bot").length, 0);
  const view = (await f.request(f.alice, "/api/settings/google-meet")).data.calendar;
  assert.equal(view.checkedAt, now);
  assert.equal(view.error, "");
  assert.deepEqual(new Set(view.invitations.map((item) => item.title)), new Set(["Call abc", "Call def", "Call cde"]));

  // The next minute nothing starts again, and a second invitation waits while the shared browser is busy.
  events.push(event("ghi", 0, [{ email: "team+ada@gmail.com" }]));
  await meet.checkCalendars(now + 60000);
  assert.equal(commands.filter((item) => item.command === "start").length, 1);
  assert.equal(meet.session(ada.id), null);
  assert.deepEqual(store.value(`meetInvites:${ada.id}`, []), []);

  googleConnector.meetEvents = async () => { throw new Error("Google Calendar ha rifiutato la lettura"); };
  await meet.checkCalendars(now + 120000);
  assert.match((await f.request(f.alice, "/api/settings/google-meet")).data.calendar.error, /rifiutato/);
});

test("Meet actions enforce agent and folder access and deliver a reviewed transcript to private chat", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);
  const { meet, boxes, store, artifacts, orchestrator } = f.app;
  const agent = store.createAgent({ name: "Meeting assistant", brainOwnerId: f.alice.user.id, tools: true, enabled: true, model: "ollama/test-model" });
  const path = "/api/agents/" + agent.id + "/meet";
  const call = (action, body = {}, actor = f.alice, method = "POST") => f.request(actor, path + action, { method, body });
  const target = artifacts.createFolder({ path: "meetings/qa", createdBy: { kind: "user", id: f.alice.user.id } });
  artifacts.createFolder({ path: "meetings/foreign", createdBy: { kind: "user", id: f.bob.user.id } });
  assert.equal((await f.request(f.bob, path)).status, 403);
  const settings = await call("", { enabled: true }, f.alice, "PUT");
  assert.equal(settings.status, 200);
  assert.deepEqual(settings.data.folders.map((item) => item.id), [target.id]);
  const commands = [];
  let email = "", state, transcript, now = Date.now();
  boxes.ensure = async () => {};
  boxes.meet = async (id, [command]) => {
    assert.match(id, /^meet_[a-f0-9]{32}$/);
    commands.push(command);
    if (command === "account") return { email };
    if (command === "state") return state;
    if (command === "captions") return { captions: [{ at: 0, speaker: "QA host", text: "First sentence.", block: 1 }, { at: 25, speaker: "QA host", text: "Second sentence.", block: 2 }] };
    return {};
  };
  boxes.writeFile = async (_agent, _path, bytes) => { transcript = bytes; };
  boxes.artifactManifest = async () => ({ root: "call", files: [{ path: "transcript.md", size: transcript.length, sha256: createHash("sha256").update(transcript).digest("hex") }], refused: [], skipped: [] });
  boxes.artifactSend = async (_agent, _root, _files, open) => { const writer = open(0); writer.write(transcript); writer.end(); };
  const input = { link: "https://meet.google.com/abc-defg-hij", folder: target.path, channelId: "attacker", memberUserId: f.bob.user.id };
  assert.equal((await f.request(f.alice, "/api/settings/google-meet")).data.account, null);
  assert.equal((await call("/join", input)).status, 409);
  const key = f.app.googleConnector.meetIdentityKey(f.alice.user.id);
  store.setValue(key, { email: "shared@gmail.com", name: "Shared QA", subject: "qa" });
  email = "former-agent@example.test";
  assert.equal((await call("/join", input)).status, 409);
  email = "shared@gmail.com";
  const view = (await f.request(f.alice, path)).data;
  assert.equal(view.alias, "shared+meetingassistant@gmail.com");
  assert.equal(view.account.name, "Shared QA");
  const roster = (await f.request(f.alice, "/api/settings/google-meet")).data.agents;
  assert.deepEqual(roster.find((item) => item.id === agent.id), { id: agent.id, name: "Meeting assistant", enabled: true, alias: "shared+meetingassistant@gmail.com" });
  assert.ok(roster.every((item) => store.agent(item.id).brainOwnerId === f.alice.user.id));
  const bobView = (await f.request(f.bob, "/api/settings/google-meet")).data;
  assert.equal(bobView.account, null);
  assert.equal(bobView.agents.some((item) => item.id === agent.id), false);
  assert.equal((await call("/join", { ...input, folder: "meetings/foreign" })).status, 404);
  const responses = await Promise.all([call("/join", input), call("/join", input)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  assert.equal(commands.filter((cmd) => cmd === "start").length, 1);
  assert.equal((await f.request(f.alice, "/api/settings/google-meet/browser", {method: "POST"})).status, 409);
  state = { phase: "joined", alive: true, joinedAt: now, recordingAt: now, people: 2, names: ["QA host"] };
  await meet.poll();
  assert.equal((await call("/leave")).status, 200);
  state = { ...state, phase: "ended", endedAt: now + 30000, reason: "stopped", audioBytes: 30000 };
  await meet.poll();
  const recent = (await f.request(f.alice, path)).data.recent[0];
  assert.equal(recent.error, "");
  assert.equal(recent.transcript.status, "proposed");
  assert.ok(recent.transcript.url.startsWith(f.base + "/#/artefatti/"));
  const file = artifacts.treeOf(recent.transcript.commit).get(recent.transcript.path);
  assert.match((await artifacts.readFile(file)).toString(), /QA host[\s\S]*First sentence\.[\s\S]*0:25[\s\S]*Second sentence\./);
  const notices = orchestrator.state(privateRoom(agent.id)).history.filter((item) => item.kind === "bot");
  assert.equal(notices.length, 1);
  assert.ok(notices[0].content.includes(recent.transcript.url));
  assert.equal((await f.request(f.alice, "/api/settings/google-meet", {method: "DELETE"})).data.account, null);
});

test("all agents of one owner share the same browser and keep separate invitation addresses", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);
  const { meet, store, googleConnector } = f.app;
  const agent = (name, owner) => store.createAgent({ name, brainOwnerId: owner.user.id, tools: true, enabled: true, model: "ollama/test-model" });
  const fab = agent("Fab", f.alice), ada = agent("Ada", f.alice), other = agent("Other", f.bob);
  for (const actor of [f.alice, f.bob]) store.setValue(googleConnector.meetIdentityKey(actor.user.id), { email: "team@gmail.com", name: "Common team name", subject: "team" });
  assert.equal(meet.sharedSeat(fab.brainOwnerId).id, meet.sharedSeat(ada.brainOwnerId).id);
  assert.notEqual(meet.sharedSeat(fab.brainOwnerId).id, meet.sharedSeat(other.brainOwnerId).id);
  assert.equal(meet.view(fab).alias, "team+fab@gmail.com");
  assert.equal(meet.view(ada).alias, "team+ada@gmail.com");
  assert.equal(meet.view(fab).account.name, meet.view(ada).account.name);
});

test("an agent with Meet knows how people invite it: the shared address and its own, and why the calendar may miss them", async (t) => {
  const f = await knowledgeWorld();
  t.after(f.close);
  const { meet, store, brain, googleConnector } = f.app;
  meet.stopCalendar();
  const fab = store.createAgent({ name: "Fab", brainOwnerId: f.alice.user.id, tools: true, enabled: true, model: "ollama/test-model" });
  const ada = store.createAgent({ name: "Ada", brainOwnerId: f.alice.user.id, tools: true, enabled: true, model: "ollama/test-model" });
  const section = (agent) => brain.systemPrompt(store.agent(agent.id), { place: "" }).split("\n## ").find((part) => part.startsWith("Google Meet"));
  meet.save(fab.id, { enabled: true });
  assert.equal(section(fab), undefined);
  store.setValue(googleConnector.meetIdentityKey(f.alice.user.id), { email: "team@gmail.com", name: "Cora Team", subject: "team" });
  assert.match(section(fab), /team@gmail\.com quando ti mandano il link: usa meet_join/);
  assert.match(section(fab), /Ricollega con il calendario/);
  store.setValue(googleConnector.meetIdentityKey(f.alice.user.id), { email: "team@gmail.com", name: "Cora Team", subject: "team", calendar: true });
  const text = section(fab);
  assert.match(text, /il tuo indirizzo per gli inviti è team\+fab@gmail\.com/);
  assert.match(text, /sia team@gmail\.com sia team\+fab@gmail\.com/);
  assert.match(text, /«Da tutti»/);
  assert.equal(section(ada), undefined);
});

test("updated Meet captions produce one timed turn per block", () => {
  const partial = { at: 2, block: 4, speaker: "Host", text: "Hello" };
  assert.deepEqual(captionTurns([partial, { ...partial, at: 30, text: "Hello. Goodbye." }]), [{ name: "Host", start: 2, text: "Hello" }, { name: "Host", start: 30, text: "Goodbye." }]);
  assert.deepEqual(captionTurns([partial, { ...partial, at: 3, text: "Hello there" }]), [{ name: "Host", start: 2, text: "Hello there" }]);
});

test("Soniox call transcription requests diarization and retains the timed tokens", async (t) => {
  const f = await fakeSoniox();
  t.after(f.close);
  const voice = new Voice({ key: f.key, api: f.url });
  const transcript = await voice.transcribeCall(Buffer.from("audio"), { pollMs: 1 });
  assert.equal(f.state.transcriptions[0].enable_speaker_diarization, true);
  assert.equal(transcript.tokens[0].text, f.state.text);
});
