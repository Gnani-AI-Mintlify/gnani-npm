import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";
import type { WebSocket } from "ws";
import {
  GnaniSTTStreamClient,
  StreamClosedError,
  StreamConnectionError,
  StreamError,
  ValidationError,
} from "../src/index.js";
import { API_KEY, collect, fakeApi } from "./server.js";

const send = (socket: WebSocket, message: object) => socket.send(JSON.stringify(message));
const connected = { type: "connected", request_id: "r1", config: { sample_rate: 16000 } };

/** Transcribes "speech <bytes>" when told that the speech has ended. */
function server(log: { audio: number[]; control: any[] } = { audio: [], control: [] }) {
  const socket = (ws: WebSocket) => {
    send(ws, connected);
    ws.on("message", (data: Buffer, binary) => {
      if (binary) {
        log.audio.push(data.length);
        return;
      }
      const message = JSON.parse(String(data));
      log.control.push(message);
      if (message.type !== "end_of_speech") return;
      const bytes = log.audio.reduce((a, b) => a + b, 0);
      send(ws, { type: "speech_start", timestamp: "t" });
      send(ws, { type: "processing" });
      send(ws, { type: "transcript", text: `speech ${bytes}`, segment_id: "s", latency: 12 });
      send(ws, { type: "session_end", reason: "end_of_speech" });
      ws.close(1000);
    });
  };
  return { log, socket };
}

test("streams audio in frames and keeps the last speech", async () => {
  const { log, socket } = server();
  const api = await fakeApi({ socket });
  const client = new GnaniSTTStreamClient(api.options);
  await client.connect();
  const seen: string[] = [];
  const transcripts = await client.streamAudio([new Uint8Array(1500), new Uint8Array(1000)], {
    onTranscript: (event) => seen.push(event.text),
  });
  expect(log.audio).toEqual([1024, 1024, 452]);
  expect(seen).toEqual(["speech 2500"]);
  expect(transcripts).toMatchObject([{ text: "speech 2500", latencyMs: 12 }]);
  expect(client.isConnected).toBe(false);
});

test("iterates every event, and unknown ones are not errors", async () => {
  const api = await fakeApi({ socket: server().socket });
  const client = new GnaniSTTStreamClient(api.options);
  expect(await client.connect()).toMatchObject({ requestId: "r1", sampleRate: 16000 });
  await client.sendAudio(new Uint8Array(10));
  await client.finish();
  const events = await collect(client);
  expect(events.map((event) => event.type)).toEqual([
    "speech_start",
    "info",
    "transcript",
    "session_end",
  ]);
});

test("sends options as handshake headers", async () => {
  const api = await fakeApi({ socket: server().socket });
  const client = new GnaniSTTStreamClient({
    ...api.options,
    model: "prisma-v3.0",
    languageCode: "indic-auto",
    languageCandidates: ["hi-IN", "ta-IN"],
    sampleRate: 8000,
    format: "verbatim",
    keyterms: ["ज्ञानी"],
    topic: "ऋण\nloans",
    vadThreshold: 0.5,
    maxSpeechS: 20,
    idleTimeoutS: 10,
  });
  await client.connect({ requestId: "mine" });
  await client.close();
  const [headers] = api.connections;
  expect(headers).toMatchObject({
    "x-api-key-id": API_KEY,
    "x-api-request-id": "mine",
    language_code: "indic-auto",
    "x-language-candidates": "hi-IN,ta-IN",
    model: "prisma-v3.0",
    format: "verbatim",
    "x-sample-rate": "8000",
    "x-vad-threshold": "0.5",
    "x-max-speech-s": "20",
    "x-idle-timeout-sec": "10",
  });
  expect(headers?.keyterms).toMatch(/^[\x20-\x7e]+$/);
  expect(JSON.parse(String(headers?.keyterms))).toEqual(["ज्ञानी"]);
  expect(Buffer.from(String(headers?.topic), "latin1").toString("utf8")).toBe("ऋण loans");
});

test("sends control messages", async () => {
  const { log, socket } = server();
  const api = await fakeApi({ socket });
  const client = new GnaniSTTStreamClient(api.options);
  await client.connect();
  await client.commit();
  await client.updateSettings({
    languageCode: "hi-IN",
    format: "transcribe",
    substitutions: [],
    biasWords: ["EMI"],
    biasScore: 2,
  });
  await expect(client.updateSettings({ format: "codemix" })).rejects.toThrow(ValidationError);
  await client.finish();
  expect(log.control).toEqual([
    { type: "commit" },
    {
      type: "update_settings",
      language_code: "hi-IN",
      format: "transcribe",
      substitution: { enabled: false },
      bias: { list: ["EMI"], score: 2 },
    },
    { type: "end_of_speech" },
  ]);
});

test("throws a server error out of streamAudio, unless onError takes it", async () => {
  const api = await fakeApi({
    socket: (ws) => {
      send(ws, connected);
      ws.once("message", () => send(ws, { type: "error", message: "boom" }));
      ws.on("message", (data) => String(data).includes("end_of_speech") && ws.close(1000));
    },
  });
  const pcm = [new Uint8Array(4096)];
  const strict = new GnaniSTTStreamClient(api.options);
  await strict.connect();
  await expect(strict.streamAudio(pcm)).rejects.toThrow(StreamError);

  const lenient = new GnaniSTTStreamClient(api.options);
  await lenient.connect();
  const errors: string[] = [];
  await lenient.streamAudio(pcm, { onError: (event) => errors.push(event.message) });
  expect(errors).toEqual(["boom"]);
});

test("does not hide that the session ended before the audio did", async () => {
  const api = await fakeApi({
    socket: (ws) => {
      send(ws, connected);
      ws.once("message", () => ws.close(1000));
    },
  });
  const client = new GnaniSTTStreamClient(api.options);
  await client.connect();
  await expect(client.streamAudio([new Uint8Array(20_000)])).rejects.toThrow(StreamClosedError);
});

test("reports a dropped connection as an error event", async () => {
  const api = await fakeApi({
    socket: (ws) => {
      send(ws, connected);
      setTimeout(() => ws.terminate(), 20);
    },
  });
  const client = new GnaniSTTStreamClient(api.options);
  await client.connect();
  expect(await collect(client)).toMatchObject([{ type: "error" }]);
  await expect(client.sendAudio(new Uint8Array(2))).rejects.toThrow(StreamClosedError);
});

test("explains a refused connection and lets go of it", async () => {
  const gateway = createServer();
  const disconnected = new Promise<void>((resolve) => {
    gateway.on("upgrade", (_, socket) => {
      const body = '{"detail":{"error_code":"INVALID_API_KEY","message":"bad"}}';
      // Kept open, as the real gateway does.
      socket.write(`HTTP/1.1 401 Unauthorized\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
      socket.on("error", () => {});
      socket.on("end", () => resolve());
      socket.resume();
    });
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const { port } = gateway.address() as AddressInfo;
  const blocked = new GnaniSTTStreamClient({
    apiKey: API_KEY,
    baseUrl: `http://127.0.0.1:${port}`,
  });
  const error = await blocked.connect().catch((e) => e);
  expect(error).toBeInstanceOf(StreamConnectionError);
  expect(error).toMatchObject({ statusCode: 401, errorCode: "INVALID_API_KEY" });
  await disconnected;
  gateway.close();
});

test("explains a session the server refuses", async () => {
  const limit = await fakeApi({
    socket: (ws) => {
      send(ws, { type: "error", message: "too many connections" });
      ws.close(1008);
    },
  });
  await expect(new GnaniSTTStreamClient(limit.options).connect()).rejects.toThrow(
    "too many connections",
  );
});

test.each([{ minSilenceMs: 50 }, { minSilenceMs: 100.5 }, { vadThreshold: 2 }])(
  "refuses %o",
  (options) => {
    expect(() => new GnaniSTTStreamClient({ apiKey: API_KEY, ...options })).toThrow(
      ValidationError,
    );
  },
);
