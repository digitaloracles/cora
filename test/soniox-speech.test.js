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
