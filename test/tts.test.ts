import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  APIError,
  APITimeoutError,
  GnaniTTSClient,
  GnaniTTSStreamClient,
  StreamError,
  type SynthesizeOptions,
  ValidationError,
} from "../src/index.js";
import { API_KEY, collect, fakeApi, json } from "./server.js";

const b64 = (data: string | Uint8Array) => Buffer.from(data).toString("base64");
const wavOf = (pcm: string) =>
  Buffer.concat([Buffer.from("RIFF0000WAVE"), Buffer.alloc(32), Buffer.from(pcm)]);
const event = (name: string, data: object) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

test("synthesizes with the defaults and saves the file", async () => {
  const api = await fakeApi({ http: (_, res) => void res.end("audio") });
  const outputFile = join(await mkdtemp(join(tmpdir(), "gnani-")), "new", "out.wav");
  const audio = await new GnaniTTSClient(api.options).synthesize("नमस्ते", { outputFile });
  expect(Buffer.from(audio).toString()).toBe("audio");
  expect(await readFile(outputFile, "utf8")).toBe("audio");
  expect(api.requests[0]?.path).toBe("/api/v1/tts/inference");
  expect(api.requests[0]?.json()).toEqual({
    text: "नमस्ते",
    model: "timbre-v2.5",
    voice: "Pranav",
    speed: 1,
    audio_config: {
      sample_rate: 48000,
      encoding: "linear_pcm",
      num_channels: 1,
      sample_width: 2,
      container: "wav",
    },
  });
});

test("builds bodies for timbre-v3.0, ogg and cloned voices", async () => {
  const api = await fakeApi({ http: (_, res) => void res.end() });
  const client = new GnaniTTSClient(api.options);
  await client.synthesize("a", {
    model: "timbre-v3.0",
    language: "hi-IN",
    audioConfig: { container: "ogg" },
  });
  const speakerEmbedding = { embedding: "e", shape: [1, 768], dtype: "torch.bfloat16" };
  await client.synthesize("a", { speakerEmbedding });
  const [v3, clone] = api.requests.map((request) => request.json());
  expect(v3).toMatchObject({
    model: "timbre-v3.0",
    voice: "Avinash",
    language: "hi-IN",
    audio_config: { container: "ogg", encoding: "oggopus" },
  });
  expect(v3).not.toHaveProperty("speed");
  expect(clone).toMatchObject({ model: "vachana-vc-v1", speaker_embedding: speakerEmbedding });
  expect(clone).not.toHaveProperty("voice");
});

test.each<[string, string, SynthesizeOptions]>([
  ["empty text", " ", {}],
  ["a voice of the other model", "a", { voice: "Avinash" }],
  ["a speed out of range", "a", { speed: 1.2 }],
  ["an unknown model", "a", { model: "timbre-v2.0" as never }],
  ["an unknown sample rate", "a", { audioConfig: { sampleRate: 11025 as never } }],
])("refuses %s", async (_, text, options) => {
  const client = new GnaniTTSClient({ apiKey: API_KEY, baseUrl: "http://127.0.0.1:1" });
  await expect(client.synthesize(text, options)).rejects.toThrow(ValidationError);
});

test("clones a voice", async () => {
  const embedding = { embedding: "e", shape: [1], dtype: "d" };
  const api = await fakeApi({
    http: (_, res) => json(res, { data: { voice_clone_embedding: embedding } }),
  });
  const client = new GnaniTTSClient(api.options);
  expect(await client.createSpeakerEmbedding(new Uint8Array(1))).toEqual(embedding);
  expect(api.requests[0]?.path).toBe("/api/v1/tts/voice-clone/embeddings");
});

test("streams chunks as bare PCM and joins them into one WAV file", async () => {
  const api = await fakeApi({
    http: (_, res) => {
      const text =
        event("start", { status: "streaming_started" }) +
        event("chunk", { chunk_index: 1, audio: b64(wavOf("")) }) +
        event("chunk", { chunk_index: 2, audio: b64(wavOf("abcd")) }) +
        event("chunk", { chunk_index: 3, audio: b64("ef") }) +
        event("complete", { audio: "", is_final: true });
      // Cut in the middle of an event, as a network does.
      res.write(text.slice(0, 90));
      setTimeout(() => res.end(text.slice(90)), 10);
    },
  });
  const client = new GnaniTTSStreamClient(api.options);
  const chunks = await collect(client.synthesizeStream("a"));
  expect(Buffer.concat(chunks).toString()).toBe("abcdef");

  const wav = Buffer.from(await client.synthesize("a", { audioConfig: { sampleRate: 8000 } }));
  expect(wav.toString("latin1", 0, 4) + wav.toString("latin1", 8, 16)).toBe("RIFFWAVEfmt ");
  expect(wav.readUInt32LE(4)).toBe(36 + 6);
  expect(wav.readUInt32LE(24)).toBe(8000);
  expect(wav.readUInt32LE(40)).toBe(6);
  expect(wav.toString("latin1", 44)).toBe("abcdef");

  const mp3 = await client.synthesize("a", { audioConfig: { container: "mp3" } });
  expect(Buffer.from(mp3).toString()).toBe("abcdef");
});

test("reports stream failures", async () => {
  let body = event("error", { error: "synthesis_error", message: "boom" });
  let status = 200;
  const api = await fakeApi({
    http: (_, res) => {
      res.statusCode = status;
      res.end(body);
    },
  });
  const client = new GnaniTTSStreamClient(api.options);
  await expect(client.synthesize("a")).rejects.toThrow(new StreamError("boom"));
  body = event("chunk", { audio: b64("ab") });
  await expect(client.synthesize("a")).rejects.toThrow(/before the audio was complete/);
  status = 429;
  await expect(client.synthesize("a")).rejects.toThrow(APIError);
});

test("times the wait for each chunk, not the whole stream", async () => {
  const api = await fakeApi({
    http: (request, res) => {
      const stall = request.json().text === "stall";
      let sent = 0;
      const timer = setInterval(() => {
        if (++sent < 6) return void res.write(event("chunk", { audio: b64("a") }));
        clearInterval(timer);
        if (!stall) res.end(event("complete", { is_final: true }));
      }, 60);
    },
  });
  const client = new GnaniTTSStreamClient({ ...api.options, timeoutMs: 250 });
  expect(await collect(client.synthesizeStream("fine"))).toHaveLength(5);
  await expect(collect(client.synthesizeStream("stall"))).rejects.toThrow(APITimeoutError);
});
