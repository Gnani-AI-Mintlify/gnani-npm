import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  AuthenticationError,
  GnaniSTTClient,
  InvalidAudioError,
  type TranscribeOptions,
  ValidationError,
} from "../src/index.js";
import { API_KEY, fakeApi, json } from "./server.js";

const audio = new Uint8Array([1, 2, 3]);
afterEach(() => vi.unstubAllEnvs());

test("sends the audio with the defaults and returns the transcript", async () => {
  const api = await fakeApi({
    http: (_, res) => json(res, { success: true, request_id: "r1", transcript: "नमस्ते" }),
  });
  const dir = await mkdtemp(join(tmpdir(), "gnani-"));
  await writeFile(join(dir, "call.mp3"), audio);

  const result = await new GnaniSTTClient(api.options).transcribe(join(dir, "call.mp3"));

  expect(result).toMatchObject({ transcript: "नमस्ते", requestId: "r1", truncated: false });
  const [request] = api.requests;
  expect(request?.path).toBe("/stt/v3");
  expect(request?.headers["x-api-key-id"]).toBe(API_KEY);
  expect(request?.headers["x-api-request-id"]).toMatch(/^req_[0-9a-f]{12}$/);
  const form = await request!.form();
  const file = form.get("audio_file") as File;
  expect([file.name, file.type]).toEqual(["call.mp3", "audio/mpeg"]);
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio);
  form.delete("audio_file");
  expect(Object.fromEntries(form)).toEqual({ language_code: "en-IN", format: "verbatim" });
});

test("sends every option under its API name", async () => {
  const api = await fakeApi({ http: (_, res) => json(res, { transcript: "" }) });
  const client = new GnaniSTTClient(api.options);
  await client.transcribe(audio, {
    model: "Prisma-V3.0",
    languageCode: "indic-auto",
    languageCandidates: ["hi-IN", "en-IN"],
    format: "codemix",
    keyterms: ["Gnani, Inc", "Vachana", "Vachana"],
    topic: "loans",
    previousText: "x".repeat(700),
    speakerNames: ["Asha"],
    substitutions: [{ patterns: "h d f c", replacement: "HDFC" }],
    requestId: "mine",
  });
  await client.transcribe(audio, {
    languageCode: "hi-IN, ta-IN",
    format: "transcribe",
    itnNativeNumerals: true,
    biasWords: ["EMI"],
    biasScore: 1.5,
  });

  const [first, second] = await Promise.all(api.requests.map((request) => request.form()));
  first?.delete("audio_file");
  second?.delete("audio_file");
  expect(api.requests[0]?.headers["x-api-request-id"]).toBe("mine");
  expect(Object.fromEntries(first!)).toEqual({
    model: "prisma-v3.0",
    language_code: "indic-auto",
    multi_lang_codes: "hi-IN,en-IN",
    format: "codemix",
    keyterms: '["Gnani, Inc","Vachana"]',
    topic: "loans",
    previous_text: "x".repeat(600),
    speaker_names: '["Asha"]',
    enable_substitution: "true",
    substitution_map: '[{"patterns":["h d f c"],"replacement":"HDFC"}]',
  });
  expect(Object.fromEntries(second!)).toEqual({
    language_code: "hi-IN,ta-IN",
    multi_lang_codes: "hi-IN,ta-IN",
    format: "transcribe",
    itn_native_numerals: "true",
    bias_list: '["EMI"]',
    bias_score: "1.5",
  });
});

test.each<[string, TranscribeOptions]>([
  ["an unknown language", { languageCode: "fr-FR" }],
  ["indic-auto without v3", { languageCode: "indic-auto" }],
  ["codemix without v3", { format: "codemix" }],
  ["keyterms without v3", { keyterms: ["a"] }],
  ["a repeated language", { languageCode: "hi-IN,hi-IN" }],
  [
    "candidates without indic-auto",
    {
      model: "prisma-v3.0",
      languageCode: "hi-IN",
      languageCandidates: ["hi-IN", "en-IN"],
    },
  ],
  [
    "one candidate",
    {
      model: "prisma-v3.0",
      languageCode: "indic-auto",
      languageCandidates: ["hi-IN"],
    },
  ],
  ["a control tag", { model: "prisma-v3.0", topic: "<|x|>" }],
  ["a bias score alone", { biasScore: 1 }],
  [
    "conflicting substitutions",
    {
      substitutions: [
        { patterns: "a", replacement: "b" },
        { patterns: "A", replacement: "c" },
      ],
    },
  ],
])("refuses %s before sending", async (_, options) => {
  const api = await fakeApi({ http: (_req, res) => json(res, {}) });
  await expect(new GnaniSTTClient(api.options).transcribe(audio, options)).rejects.toThrow(
    ValidationError,
  );
  expect(api.requests).toHaveLength(0);
});

test("refuses missing and unsupported files", async () => {
  const client = new GnaniSTTClient({ apiKey: API_KEY });
  await expect(client.transcribe("/no/such.wav")).rejects.toThrow(InvalidAudioError);
  await expect(client.transcribe(audio, { filename: "a.txt" })).rejects.toThrow(InvalidAudioError);
});

test.each([
  [401, { detail: { error_code: "INVALID_API_KEY", message: "bad" } }, "INVALID_API_KEY"],
  [504, { error: "Gateway Timeout", code: "UPSTREAM_TIMEOUT" }, "UPSTREAM_TIMEOUT"],
  [400, { success: false, error: { type: "INVALID_MODEL" } }, "INVALID_MODEL"],
])("reports a %i with its error code", async (status, body, code) => {
  const api = await fakeApi({ http: (_, res) => json(res, body, status) });
  const error = await new GnaniSTTClient(api.options)
    .transcribe(audio, { requestId: "r" })
    .catch((e) => e);
  expect(error).toBeInstanceOf(APIError);
  expect(error).toMatchObject({ statusCode: status, errorCode: code, requestId: "r" });
});

test("tells timeouts, aborts and connection failures apart", async () => {
  const api = await fakeApi({ http: () => {} });
  const slow = new GnaniSTTClient({ ...api.options, timeoutMs: 50 });
  await expect(slow.transcribe(audio)).rejects.toThrow(APITimeoutError);

  const client = new GnaniSTTClient(api.options);
  const signal = AbortSignal.abort(new Error("stop"));
  await expect(client.transcribe(audio, { signal })).rejects.toThrow("stop");

  const down = new GnaniSTTClient({ apiKey: API_KEY, baseUrl: "http://127.0.0.1:1" });
  await expect(down.transcribe(audio)).rejects.toThrow(APIConnectionError);
});

test("finds the key in the environment and keeps it out of printed clients", () => {
  vi.stubEnv("GNANI_API_KEY", "");
  expect(() => new GnaniSTTClient()).toThrow(AuthenticationError);
  vi.stubEnv("GNANI_API_KEY", "vach_secret");
  const client = new GnaniSTTClient();
  expect(inspect(client) + JSON.stringify(client)).not.toContain("vach_secret");
});

test.each([
  [
    { detail: { error_code: "INVALID_API_KEY", message: "Unauthorized" } },
    "INVALID_API_KEY: Unauthorized",
  ],
  [
    { error: { type: "BAD_AUDIO", message: "Decoding failed.\nffmpeg version 8" } },
    "BAD_AUDIO: Decoding failed.",
  ],
  [{ error: "JOB_NOT_FOUND", message: "No such job" }, "JOB_NOT_FOUND: No such job"],
])("error messages are one readable line; the body is kept", async (body, expected) => {
  const api = await fakeApi({ http: (_, res) => json(res, body, 400) });
  const error = await new GnaniSTTClient(api.options).transcribe(audio).catch((e) => e);
  expect(error.message).toBe(`HTTP 400 ${expected}`);
  expect(JSON.parse(error.body)).toEqual(body);
});
