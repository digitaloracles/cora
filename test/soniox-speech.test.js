import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { Voice } from "../src/voice.js";

async function fakeSonioxTts(handler) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const seen = { headers: null, messages: [] };
  wss.on("connection", (socket, request) => {
    seen.headers = request.headers;
    socket.on("message", (bytes) => {
      const message = JSON.parse(String(bytes));
      seen.messages.push(message);
      handler(socket, message, seen);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `ws://127.0.0.1:${server.address().port}/tts-websocket`;
  return { url, seen, close: () => new Promise((resolve) => { wss.close(); server.close(resolve); }) };
}

test("soniox speech: config, text chunks with text_end on the last, PCM audio until terminated", async (t) => {
  const fake = await fakeSonioxTts((socket, message) => {
    if (message.text_end) {
      socket.send(JSON.stringify({ stream_id: message.stream_id, audio: Buffer.alloc(960, 1).toString("base64"), audio_end: false }));
      socket.send(JSON.stringify({ stream_id: message.stream_id, audio: Buffer.alloc(480, 2).toString("base64"), audio_end: true }));
      socket.send(JSON.stringify({ stream_id: message.stream_id, terminated: true }));
    }
  });
  t.after(() => fake.close());
  const voice = new Voice({ key: "snx-test", ttsWsUrl: fake.url });
  const tts = voice.openTts({ voice: "Riccardo", language: "it", speed: 1.7 });
  const chunks = [];
  tts.on("audio", (pcm) => chunks.push(pcm));
  await tts.ready;
  tts.sendText("Ciao Seb. ");
  tts.sendText("Sono Radix.");
  tts.flush();
  await tts.end();
  assert.equal(fake.seen.headers.authorization, "Bearer snx-test", "the key travels in the header, never in the config");
  const [config, first, last] = fake.seen.messages;
  assert.equal(config.api_key, undefined);
  assert.deepEqual({ ...config, stream_id: "" }, { stream_id: "", model: "tts-rt-v2", language: "it", voice: "Riccardo", audio_format: "pcm_s16le", sample_rate: 24000, speed: 1.3 }, "speed is kept inside Soniox's range");
  assert.deepEqual([first.text, first.text_end, last.text, last.text_end], ["Ciao Seb. ", false, "Sono Radix.", true]);
  assert.equal(first.stream_id, config.stream_id);
  assert.equal(Buffer.concat(chunks).length, 1440);
});

test("soniox speech: a provider error fails the stream, a cut sends cancel", async (t) => {
  const fake = await fakeSonioxTts((socket, message) => {
    if (message.voice === "Nessuno") {
      socket.send(JSON.stringify({ stream_id: message.stream_id, error_code: 400, error_type: "invalid_request", error_message: "unknown voice" }));
      socket.send(JSON.stringify({ stream_id: message.stream_id, terminated: true }));
    }
  });
  t.after(() => fake.close());
  const voice = new Voice({ key: "snx-test", ttsWsUrl: fake.url });
  const bad = voice.openTts({ voice: "Nessuno" });
  await bad.ready;
  await assert.rejects(bad.done, (error) => error.code === "invalid_request" && error.status === 400);
  const cut = voice.openTts({ voice: "Riccardo" });
  await cut.ready;
  cut.sendText("Una frase lunga.");
  const sent = fake.seen.messages.length;
  cut.abort();
  await assert.rejects(cut.done, (error) => error.code === "aborted");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(fake.seen.messages.slice(sent).some((message) => message.cancel === true), "the server is told to stop");
  assert.throws(() => new Voice({}).openTts({ voice: "Riccardo" }), /non è configurato/);
});

test("soniox persistent pool: reuses one WebSocket across turns, streams chunks immediately, keeps alive, and survives abort", async (t) => {
  let connections = 0;
  const messages = [];
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    connections += 1;
    socket.on("message", (bytes) => {
      const msg = JSON.parse(String(bytes));
      messages.push(msg);
      if (msg.keep_alive) return;
      if (msg.cancel) {
        socket.send(JSON.stringify({ stream_id: msg.stream_id, terminated: true }));
        return;
      }
      if (typeof msg.text === "string" && msg.text.length > 0 && msg.text_end === false) {
        socket.send(JSON.stringify({ stream_id: msg.stream_id, audio: Buffer.alloc(480, 7).toString("base64"), audio_end: false }));
      }
      if (msg.text_end === true) {
        socket.send(JSON.stringify({ stream_id: msg.stream_id, audio: Buffer.alloc(240, 9).toString("base64"), audio_end: true }));
        socket.send(JSON.stringify({ stream_id: msg.stream_id, terminated: true }));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `ws://127.0.0.1:${server.address().port}/tts-websocket`;
  const voice = new Voice({ key: "snx-pool", ttsWsUrl: url });
  const pool = voice.openTtsPool({ keepaliveMs: 40 });
  t.after(async () => { pool.close(); for (const c of wss.clients) c.terminate(); await new Promise((resolve) => { wss.close(); server.close(resolve); }); });

  // Turn 1: incremental streaming before end()
  const s1 = pool.openStream({ voice: "Riccardo", language: "it", speed: 1.15 });
  const audio1 = [];
  s1.on("audio", (pcm) => audio1.push(pcm));
  await s1.ready;
  s1.sendText("Prima frase. ");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(audio1.length, 1, "first audio chunk arrives before text_end");
  s1.sendText("Seconda frase.");
  await s1.end();
  assert.equal(Buffer.concat(audio1).length, 480 + 480 + 240);

  // Wait for keepalive between turns
  await new Promise((r) => setTimeout(r, 70));
  assert.ok(messages.some((m) => m.keep_alive === true), "keep_alive sent while idle");

  // Turn 2: aborted mid-stream sends cancel without closing shared socket
  const s2 = pool.openStream({ voice: "Riccardo", language: "it", speed: 1.15 });
  await s2.ready;
  s2.sendText("Frase interrotta.");
  s2.abort();
  await assert.rejects(s2.done, (err) => err.code === "aborted");
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(messages.some((m) => m.stream_id === s2.streamId && m.cancel === true), "cancel sent for aborted stream");

  // Turn 3: still reuses the exact same WebSocket connection
  const s3 = pool.openStream({ voice: "Riccardo", language: "it", speed: 1.15 });
  const audio3 = [];
  s3.on("audio", (pcm) => audio3.push(pcm));
  await s3.ready;
  s3.sendText("Terzo turno caldo.");
  await s3.end();
  assert.equal(Buffer.concat(audio3).length, 480 + 240);
  assert.equal(connections, 1, "all 3 turns shared a single persistent WebSocket");
  assert.notEqual(s1.streamId, s3.streamId);
});
