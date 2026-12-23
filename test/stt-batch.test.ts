import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  APIError,
  BatchJobFailedError,
  type BatchJobOptions,
  BatchTimeoutError,
  GnaniSTTBatchClient,
  InvalidAudioError,
  saveTranscripts,
  ValidationError,
} from "../src/index.js";
import { fakeApi, json, type Received } from "./server.js";

const delays = vi.hoisted(() => [] as number[]);
// The waits between polls and retries take seconds; record them instead.
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => {
    delays.push(ms);
  },
}));
beforeEach(() => {
  delays.length = 0;
});
afterEach(() => vi.useRealTimers());

const JOBS = "/stt/v3/batch/jobs";
const wav = { name: "../calls/a.wav", data: new Uint8Array([1]) };

/** Runs a job through `statuses`, one per status check. */
async function batchApi(statuses: string[] = ["COMPLETED"], extra: Record<string, unknown> = {}) {
  const state = { linkUses: 0, fileLists: 0 };
  const api = await fakeApi({
    http: (request, res) => {
      const { method, path } = request;
      if (path === "/storage/t.json") {
        state.linkUses++;
        if (request.query.get("link") === "old") return json(res, "expired", 403);
        return json(res, {
          full_transcript: "hello there",
          language_code: "hi-IN",
          segments: [
            {
              start_time: 0,
              end_time: 1.5,
              text: "hello",
              speaker_id: 0,
              language_detected: "hi-IN",
            },
          ],
        });
      }
      if (method === "POST" && path === JOBS) return json(res, { job_id: "j1", status: "CREATED" });
      if (path === `${JOBS}/j1/start`) return json(res, { job_id: "j1", status: "QUEUED" });
      if (path === `${JOBS}/j1/cancel`) return json(res, { job_id: "j1", status: "CANCELLED" });
      if (path === `${JOBS}/j1`) {
        const status = statuses.length > 1 ? statuses.shift() : statuses[0];
        return json(res, { status, progress: { total_files: 2, percent: "50.0" }, ...extra });
      }
      if (path === `${JOBS}/j1/files`) {
        const link = state.fileLists++ < 2 ? "old" : "new";
        if (!request.query.get("cursor")) {
          return json(res, {
            data: [
              {
                file_id: "f1",
                original_path: "a.wav",
                status: "COMPLETED",
                duration_seconds: "1.5",
                transcript_url: `${api.baseUrl}/storage/t.json?link=${link}`,
              },
            ],
            pagination: { has_more: true, next_cursor: "c2" },
          });
        }
        return json(res, {
          data: [{ file_id: "f2", original_path: "b.wav", status: "FAILED", error_message: "bad" }],
          pagination: { has_more: false },
        });
      }
      json(res, {}, 404);
    },
  });
  return { ...api, client: new GnaniSTTBatchClient(api.options), state };
}

const configOf = async (request?: Received) =>
  JSON.parse(String((await request!.form()).get("config")));

test("runs a job from upload to transcripts", async () => {
  const { client, requests, state } = await batchApi(["QUEUED", "IN_PROGRESS", "PARTIAL_FAILURE"]);
  const progress: number[] = [];
  const files = await client.transcribe([wav, new Uint8Array([2])], {
    languageCode: "hi-IN,en-IN",
    speakers: 2,
    callbackUrl: "https://example.com/hook",
    onProgress: (job) => progress.push(job.percent),
  });

  const form = await requests[0]!.form();
  expect(form.getAll("files").map((file) => (file as File).name)).toEqual(["a.wav", "audio_1.wav"]);
  expect(form.get("callback_url")).toBe("https://example.com/hook");
  expect(await configOf(requests[0])).toEqual({
    model: "prisma-v2.5",
    mode: "transcribe",
    language_code: "hi-IN,en-IN",
    with_diarization: true,
    num_speakers: 2,
  });
  expect(progress).toEqual([50, 50, 100]);
  expect(delays).toEqual([10_000, 12_500]);

  expect(files.map((file) => [file.name, file.ok, file.error])).toEqual([
    ["a.wav", true, undefined],
    ["b.wav", false, "bad"],
  ]);
  // The first link has expired: a fresh one is fetched, once, without the API key.
  expect(await files[0]?.text()).toBe("hello there");
  expect(await files[0]?.language()).toBe("hi-IN");
  expect(await files[0]?.segments()).toEqual([
    { start: 0, end: 1.5, text: "hello", speaker: 0, language: "hi-IN" },
  ]);
  expect(state.linkUses).toBe(2);
  const downloads = requests.filter((request) => request.path.startsWith("/storage"));
  expect(downloads.every((request) => !request.headers["x-api-key-id"])).toBe(true);
  await expect(files[1]?.text()).rejects.toThrow("FAILED (bad)");

  const dir = await mkdtemp(join(tmpdir(), "gnani-"));
  await saveTranscripts([files[0]!, files[0]!, files[1]!], dir, { textFiles: true });
  expect((await readdir(dir)).sort()).toEqual(["a.json", "a.txt", "a_2.json", "a_2.txt"]);
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("hello there");
});

test("sends public URLs as a cloud storage source", async () => {
  const { client, requests } = await batchApi();
  const job = await client.createJob("https://example.com/a.mp3", { start: false });
  expect(job.status).toBe("CREATED");
  expect(requests).toHaveLength(1);
  expect(requests[0]?.json()).toMatchObject({
    config: { language_code: "en-IN" },
    source: {
      type: "cloud_storage",
      auth: { mode: "public" },
      paths: ["https://example.com/a.mp3"],
    },
  });
  expect((await job.cancel("mistake")).isDone).toBe(true);
  expect(requests[1]?.json()).toEqual({ reason: "mistake" });
});

test("maps the prisma-v3.0 options", async () => {
  const { client, requests } = await batchApi();
  await client.createJob(wav, {
    model: "prisma-v3.0",
    languageCode: "indic-auto",
    format: "codemix",
    biasWords: ["EMI"],
    biasScore: 1,
    topic: "loans",
    speakerNames: ["Asha"],
    denoise: true,
    multiChannel: true,
  });
  expect(await configOf(requests[0])).toEqual({
    model: "prisma-v3.0",
    mode: "transcribe",
    language_code: "auto",
    format: "codemix",
    keywords: ["EMI"],
    topic: "loans",
    speaker_names: ["Asha"],
    with_denoise: true,
    is_multi_channel: true,
  });
});

test("uploads the audio files of a directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gnani-"));
  await mkdir(join(dir, "sub"));
  for (const name of ["b.wav", "sub/a.mp3", "notes.txt"]) await writeFile(join(dir, name), "x");
  const { client, requests } = await batchApi();
  await client.createJob(dir);
  const form = await requests[0]!.form();
  expect(form.getAll("files").map((file) => (file as File).name)).toEqual(["b.wav", "a.mp3"]);
});

test("throws when a job fails, unless told not to", async () => {
  const { client } = await batchApi(["CANCELLED"], { cancel_reason: "by user" });
  const job = await client.getJob("j1");
  await expect(job.wait()).rejects.toThrow(BatchJobFailedError);
  expect(await job.wait({ throwOnFailure: false })).toMatchObject({ status: "CANCELLED" });
});

test("gives up waiting after timeoutMs", async () => {
  const { client } = await batchApi(["IN_PROGRESS"]);
  const job = await client.getJob("j1");
  await expect(job.wait({ timeoutMs: 5000 })).rejects.toThrow(BatchTimeoutError);
});

test("retries a 429 on any call, but a 503 only on reads", async () => {
  let calls = 0;
  const api = await fakeApi({
    http: (request, res) => {
      calls++;
      if (request.path.endsWith("/start")) return json(res, {}, 503);
      if (calls === 1) return json(res, {}, 429, { "retry-after": "3" });
      if (calls === 3) return json(res, {}, 503);
      json(res, { job_id: "j1", status: "CREATED" });
    },
  });
  const client = new GnaniSTTBatchClient(api.options);
  const job = await client.createJob(wav, { start: false });
  await job.refresh();
  expect(delays).toEqual([3000, 1000]);
  await expect(job.start()).rejects.toThrow(APIError);
  expect(calls).toBe(5);
});

test.each<[string, BatchJobOptions]>([
  ["transliterate", { model: "prisma-v3.0", format: "transliterate" as never }],
  ["nine speakers", { speakers: 9 }],
  ["auto with others", { languageCode: "auto,hi-IN" }],
  ["indic-auto on v2.5", { languageCode: "indic-auto" }],
  [
    "five languages on v3",
    {
      model: "prisma-v3.0",
      languageCode: "hi-IN,en-IN,ta-IN,te-IN,kn-IN",
    },
  ],
])("refuses %s", async (_, options) => {
  const { client, requests } = await batchApi();
  await expect(client.createJob(wav, options)).rejects.toThrow(ValidationError);
  expect(requests).toHaveLength(0);
});

test("refuses bad inputs before uploading", async () => {
  const { client, requests } = await batchApi();
  const big = { name: "big.wav", data: new Uint8Array(10 * 1024 * 1024 + 1) };
  await expect(client.createJob(big)).rejects.toThrow(/limit is 10 MB/);
  await expect(client.createJob([])).rejects.toThrow(InvalidAudioError);
  await expect(client.createJob("/no/such.wav")).rejects.toThrow(InvalidAudioError);
  await expect(client.createJob({ name: "a.txt", data: wav.data })).rejects.toThrow(/Unsupported/);
  await expect(client.createJob([wav, "https://example.com/a.wav"])).rejects.toThrow(/not both/);
  expect(requests).toHaveLength(0);
});
