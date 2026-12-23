import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import { type AudioFile, type AudioInput, extensionOf, readAudio } from "../core/audio.js";
import {
  HttpClient,
  type HttpClientOptions,
  type RequestOptions,
  resolveRequestId,
  sleepOrAbort,
} from "../core/client.js";
import {
  APIError,
  BatchJobFailedError,
  BatchTimeoutError,
  GnaniError,
  InvalidAudioError,
  ValidationError,
} from "../core/errors.js";
import {
  checkFormat,
  checkVocabulary,
  INDIC_AUTO_LANGUAGE_CODE,
  isLanguage,
  isPrismaV3,
  type LanguageCode,
  languageList,
  normalizeModel,
  PRISMA_V25_MODEL,
  type STTModel,
  type Suggest,
  type TranscriptFormat,
  type VocabularyOptions,
} from "./options.js";

const BATCH_ENDPOINT = "/stt/v3/batch/jobs";
const EXTENSIONS = [
  ".aac",
  ".amr",
  ".flac",
  ".m4a",
  ".mp3",
  ".mp4",
  ".ogg",
  ".opus",
  ".wav",
  ".webm",
  ".zip",
];
const MB = 1024 * 1024;
const MAX_FILES = 100;
const MAX_FILE_BYTES = 10 * MB;
const MAX_ZIP_BYTES = 50 * MB;
const MAX_SPEAKERS = 8;
/** The documented minimum time between two status checks. */
const MIN_POLL_MS = 10_000;
const MAX_RETRIES = 5;

export type BatchJobStatus =
  | "CREATED"
  | "STARTING"
  | "QUEUED"
  | "IN_PROGRESS"
  | "CANCELLING"
  | "COMPLETED"
  | "PARTIAL_FAILURE"
  | "FAILED"
  | "START_FAILED"
  | "CANCELLED";
const SUCCESS: readonly string[] = ["COMPLETED", "PARTIAL_FAILURE"];
const TERMINAL: readonly string[] = [...SUCCESS, "FAILED", "START_FAILED", "CANCELLED"];

/** A path, a directory, a public `https://` URL, bytes, or bytes with a name. */
export type BatchInput = AudioInput | { name: string; data: Exclude<AudioInput, string> };

export interface BatchJobOptions extends VocabularyOptions, RequestOptions {
  /**
   * One code (default `en-IN`), several separated by commas (`"hi-IN,en-IN"`: identified per
   * speaker turn, the first being the fallback), or `auto`.
   */
  languageCode?: Suggest<LanguageCode | "auto"> | undefined;
  /** Defaults to `prisma-v2.5`. */
  model?: STTModel | undefined;
  /**
   * `verbatim`, `transcribe` (numbers in written form) or, on `prisma-v3.0`, `codemix`.
   * Omitted, the service decides: written form for Hindi and English.
   */
  format?: Exclude<TranscriptFormat, "transliterate"> | undefined;
  /** Tell speakers apart. */
  diarization?: boolean | undefined;
  /** The most speakers to tell apart, 1-8. Turns `diarization` on. */
  speakers?: number | undefined;
  /** Transcribe each channel on its own. */
  multiChannel?: boolean | undefined;
  /** Reduce background noise first. */
  denoise?: boolean | undefined;
  /** Called with the result when the job ends. */
  callbackUrl?: string | undefined;
  /** Start the job at once (default). */
  start?: boolean | undefined;
}

export interface WaitOptions {
  /** Give up after this long, with a `BatchTimeoutError`. The job keeps running. */
  timeoutMs?: number | undefined;
  /** Time between checks: at least, and by default, 10 s. Grows to 30 s on long jobs. */
  pollIntervalMs?: number | undefined;
  onProgress?: ((job: BatchJob) => void) | undefined;
  /** `false`: return a failed or cancelled job instead of throwing `BatchJobFailedError`. */
  throwOnFailure?: boolean | undefined;
  /** Stop waiting. The job keeps running. */
  signal?: AbortSignal | undefined;
}

export interface BatchClientOptions extends HttpClientOptions {
  /** Timeout of the call that uploads the audio, in milliseconds. Defaults to 600,000. */
  uploadTimeoutMs?: number | undefined;
}

/** One transcribed span of a file. Times are in seconds. */
export interface BatchSegment {
  start: number;
  end: number;
  text: string;
  speaker: number | undefined;
  /** Language of this span, when the job identified it. */
  language: string | undefined;
}

type Json = Record<string, unknown>;

/** Requests the job and file objects make, without exposing them on the client. */
interface Api {
  json(method: "GET" | "POST", path: string, options?: Partial<ApiOptions>): Promise<Json>;
  download(url: string, signal?: AbortSignal): Promise<Response>;
}
interface ApiOptions {
  body: FormData | string;
  query: Record<string, string | number | undefined>;
  requestId: string | undefined;
  signal: AbortSignal | undefined;
  timeoutMs: number;
}

/**
 * Transcribes long recordings, or many at once, as asynchronous jobs.
 *
 * @example
 * const client = new GnaniSTTBatchClient();
 * const files = await client.transcribe(["call1.wav", "call2.wav"], { languageCode: "hi-IN" });
 * for (const file of files) console.log(file.name, await file.text());
 */
export class GnaniSTTBatchClient extends HttpClient {
  readonly uploadTimeoutMs: number;
  readonly #api: Api;

  constructor(options: BatchClientOptions = {}) {
    super(options);
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? 600_000;
    const doFetch = options.fetch ?? globalThis.fetch;
    this.#api = {
      json: (method, path, { requestId, ...rest } = {}) =>
        this.send(
          BATCH_ENDPOINT + path,
          { ...rest, method, requestId: resolveRequestId(requestId), retries: MAX_RETRIES },
          async (response) => (await response.json()) as Json,
        ),
      // A presigned storage URL: it must not be sent our API key.
      download: (url, signal) => {
        const timeout = AbortSignal.timeout(this.timeoutMs);
        return doFetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      },
    };
  }

  /** Create a job, wait for it, and return its files. Check `file.ok` on each. */
  async transcribe(
    files: BatchInput | BatchInput[],
    options: Omit<BatchJobOptions, "start"> & Omit<WaitOptions, "signal"> = {},
  ): Promise<BatchFile[]> {
    const job = await this.createJob(files, { ...options, start: true });
    await job.wait(options);
    return job.files({ signal: options.signal });
  }

  /**
   * Upload audio and create a job. Local files are limited to 10 MB each (a ZIP: 50 MB); for
   * larger recordings pass public `https://` URLs. The two cannot be mixed in one job.
   */
  async createJob(
    files: BatchInput | BatchInput[],
    options: BatchJobOptions = {},
  ): Promise<BatchJob> {
    const { signal, callbackUrl } = options;
    const config = buildConfig(options);
    const { uploads, urls } = await resolveInputs(Array.isArray(files) ? files : [files]);
    const requestId = resolveRequestId(options.requestId);
    const count = uploads.length + urls.length;
    this.log.info(`[STT Batch] create start | request_id=${requestId} | files=${count}`);

    let body: FormData | string;
    if (urls.length > 0) {
      body = JSON.stringify({
        config,
        source: { type: "cloud_storage", auth: { mode: "public" }, paths: urls },
        callback_url: callbackUrl,
      });
    } else {
      body = new FormData();
      body.append("config", JSON.stringify(config));
      if (callbackUrl) body.append("callback_url", callbackUrl);
      for (const file of uploads) body.append("files", file.data, file.name);
    }
    const timeoutMs = urls.length > 0 ? this.timeoutMs : this.uploadTimeoutMs;
    const data = await this.#api.json("POST", "", { body, requestId, signal, timeoutMs });
    const job = new BatchJob(this.#api, data);
    this.log.info(`[STT Batch] job created | job_id=${job.id}`);
    if (options.start ?? true) await job.start({ signal });
    return job;
  }

  /** An existing job, e.g. to go on waiting after a restart. */
  async getJob(jobId: string, options: { signal?: AbortSignal } = {}): Promise<BatchJob> {
    const data = await this.#api.json("GET", `/${encodeURIComponent(jobId)}`, options);
    return new BatchJob(this.#api, { ...data, job_id: jobId });
  }

  /** Your jobs, newest first. Fetches further pages as you iterate. */
  async *listJobs(
    options: { status?: BatchJobStatus; signal?: AbortSignal } = {},
  ): AsyncGenerator<BatchJob, void, undefined> {
    for await (const item of paginate(this.#api, "", options)) yield new BatchJob(this.#api, item);
  }
}

/** A batch job. Call {@link wait}, then {@link files}. */
export class BatchJob {
  readonly id: string;
  status: Suggest<BatchJobStatus> = "CREATED";
  /** Progress, 0-100. */
  percent = 0;
  totalFiles: number | undefined;
  completedFiles: number | undefined;
  failedFiles: number | undefined;
  cancelReason: string | undefined;
  readonly #api: Api;

  /** @internal */
  constructor(api: Api, data: Json) {
    if (typeof data.job_id !== "string") throw new GnaniError("The API returned a job with no ID");
    this.#api = api;
    this.id = data.job_id;
    this.#apply(data);
  }

  /** Whether the job has ended, successfully or not. */
  get isDone(): boolean {
    return TERMINAL.includes(this.status);
  }

  /** Read the job's current status. */
  async refresh(options: { signal?: AbortSignal | undefined } = {}): Promise<this> {
    return this.#apply(await this.#api.json("GET", this.#path(), options));
  }

  /** Start a job created with `start: false`. */
  async start(options: { signal?: AbortSignal | undefined } = {}): Promise<this> {
    return this.#apply(await this.#api.json("POST", this.#path("/start"), options));
  }

  async cancel(reason?: string): Promise<this> {
    const body = JSON.stringify(reason ? { reason } : {});
    return this.#apply(await this.#api.json("POST", this.#path("/cancel"), { body }));
  }

  /** Wait until the job ends. After `PARTIAL_FAILURE`, check `file.ok` on each file. */
  async wait(options: WaitOptions = {}): Promise<this> {
    const { timeoutMs, signal, onProgress, throwOnFailure = true } = options;
    const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
    let interval = Math.max(options.pollIntervalMs ?? MIN_POLL_MS, MIN_POLL_MS);
    while (true) {
      await this.refresh({ signal });
      onProgress?.(this);
      if (this.isDone) break;
      if (Date.now() + interval > deadline) throw new BatchTimeoutError(this.id, timeoutMs ?? 0);
      await sleepOrAbort(interval, signal);
      interval = Math.max(interval, Math.min(interval * 1.25, 30_000));
    }
    if (throwOnFailure && !SUCCESS.includes(this.status)) {
      throw new BatchJobFailedError(this.id, this.status, this.cancelReason);
    }
    return this;
  }

  /** Every file of the job. */
  async files(options: { signal?: AbortSignal | undefined } = {}): Promise<BatchFile[]> {
    const files: BatchFile[] = [];
    for await (const item of paginate(this.#api, this.#path("/files"), options)) {
      files.push(new BatchFile(this.#api, this, item));
    }
    return files;
  }

  #path(suffix = ""): string {
    return `/${encodeURIComponent(this.id)}${suffix}`;
  }

  #apply(data: Json): this {
    if (typeof data.status === "string") this.status = data.status;
    // The status endpoint nests the counts under `progress`; the job list does not.
    const progress = { ...data, ...(data.progress as Json | undefined) };
    this.percent = SUCCESS.includes(this.status) ? 100 : (num(progress.percent) ?? this.percent);
    this.totalFiles = num(progress.total_files) ?? this.totalFiles;
    this.completedFiles = num(progress.completed_files) ?? this.completedFiles;
    this.failedFiles = num(progress.failed_files) ?? this.failedFiles;
    this.cancelReason = str(data.cancel_reason) ?? this.cancelReason;
    return this;
  }
}

/** One file of a job. The transcript is downloaded on first use. */
export class BatchFile {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  /** Length of the audio, in seconds. */
  readonly durationSeconds: number | undefined;
  /** Why the file failed, or is being retried. */
  readonly error: string | undefined;
  #url: string | undefined;
  #document: Promise<Json> | undefined;
  readonly #api: Api;
  readonly #job: BatchJob;

  /** @internal */
  constructor(api: Api, job: BatchJob, data: Json) {
    this.#api = api;
    this.#job = job;
    this.id = str(data.file_id) ?? "";
    this.name = parse(str(data.original_path) ?? this.id).base;
    this.status = str(data.status) ?? "";
    this.durationSeconds = num(data.duration_seconds);
    this.error = str(data.error_message);
    this.#url = str(data.transcript_url);
  }

  /** Whether the file has a transcript. */
  get ok(): boolean {
    return this.status === "COMPLETED";
  }

  /** The whole transcript document, as the API wrote it. */
  transcript(): Promise<Json> {
    this.#document ??= this.#download().catch((error) => {
      this.#document = undefined; // let the next call try again
      throw error;
    });
    return this.#document;
  }

  async text(): Promise<string> {
    const full = str((await this.transcript()).full_transcript);
    return full ?? (await this.segments()).map((segment) => segment.text).join(" ");
  }

  async segments(): Promise<BatchSegment[]> {
    const { segments = [] } = (await this.transcript()) as { segments?: Json[] };
    return segments.map((segment) => ({
      start: num(segment.start_time) ?? 0,
      end: num(segment.end_time) ?? 0,
      text: str(segment.text) ?? "",
      speaker: num(segment.speaker_id),
      language: str(segment.language_detected),
    }));
  }

  /** The language given, or the one most of the file is in. */
  async language(): Promise<string | undefined> {
    return str((await this.transcript()).language_code);
  }

  async #download(): Promise<Json> {
    if (!this.ok) {
      const why = this.error ? ` (${this.error})` : "";
      throw new GnaniError(`No transcript for "${this.name}": its status is ${this.status}${why}`);
    }
    if (this.#url) {
      const response = await this.#api.download(this.#url);
      if (response.ok) return (await response.json()) as Json;
      // Storage answers an expired link with one of these: get a fresh link below.
      if (![400, 403, 404].includes(response.status)) {
        throw new APIError(response.status, await response.text());
      }
      await response.body?.cancel();
    }
    const fresh = (await this.#job.files()).find((file) => file.id === this.id);
    this.#url = fresh ? fresh.#url : undefined;
    if (!this.#url) throw new GnaniError(`The API gave no transcript link for "${this.name}"`);
    const response = await this.#api.download(this.#url);
    if (!response.ok) throw new APIError(response.status, await response.text());
    return (await response.json()) as Json;
  }
}

/**
 * Write each completed file's transcript to `directory` as JSON, and as text too with
 * `textFiles`. Returns the paths written. Failed files are skipped.
 */
export async function saveTranscripts(
  files: BatchFile[],
  directory: string,
  options: { textFiles?: boolean } = {},
): Promise<string[]> {
  await mkdir(directory, { recursive: true });
  const written: string[] = [];
  const used = new Set<string>();
  for (const file of files) {
    if (!file.ok) continue;
    const stem = parse(file.name).name || file.id;
    let name = stem;
    for (let i = 2; used.has(name); i++) name = `${stem}_${i}`;
    used.add(name);
    const path = join(directory, name);
    await writeFile(`${path}.json`, JSON.stringify(await file.transcript(), null, 2));
    written.push(`${path}.json`);
    if (options.textFiles) {
      await writeFile(`${path}.txt`, await file.text());
      written.push(`${path}.txt`);
    }
  }
  return written;
}

async function* paginate(
  api: Api,
  path: string,
  { status, signal }: { status?: string; signal?: AbortSignal | undefined },
): AsyncGenerator<Json> {
  let cursor: string | undefined;
  do {
    const query = { limit: 100, status, cursor };
    const page = await api.json("GET", path, { query, signal });
    yield* (page.data as Json[] | undefined) ?? [];
    const pagination = (page.pagination ?? {}) as Json;
    cursor = pagination.has_more ? str(pagination.next_cursor) : undefined;
  } while (cursor);
}

function buildConfig(options: BatchJobOptions): Json {
  const model = normalizeModel(options.model) ?? PRISMA_V25_MODEL;
  const { format, speakers } = options;
  if (format !== undefined) checkFormat(format, model, ["codemix"]);
  const words = checkVocabulary(options, model);
  if (
    speakers !== undefined &&
    !(Number.isInteger(speakers) && speakers >= 1 && speakers <= MAX_SPEAKERS)
  ) {
    throw new ValidationError(
      `speakers must be an integer from 1 to ${MAX_SPEAKERS}, got ${speakers}`,
    );
  }

  const config: Json = {
    model,
    mode: "transcribe",
    language_code: batchLanguage(options.languageCode ?? "en-IN", model),
  };
  if (format) config.format = format;
  if (options.diarization || speakers !== undefined) config.with_diarization = true;
  if (speakers !== undefined) config.num_speakers = speakers;
  if (options.multiChannel) config.is_multi_channel = true;
  if (options.denoise) config.with_denoise = true;
  if (words.substitutions.length > 0) {
    config.enable_substitution = true;
    config.substitution_map = words.substitutions;
  }
  let { keyterms } = words;
  if (isPrismaV3(model)) {
    // This model has no boosting; the words are still worth telling it about.
    if (keyterms.length === 0) keyterms = words.biasWords;
  } else {
    if (words.biasWords.length > 0) config.bias_list = words.biasWords;
    if (words.biasScore !== undefined) config.bias_score = words.biasScore;
  }
  // The batch API's older name for keyterms: every deployed version accepts it, while
  // versions before December 2026 silently drop `keyterms`.
  if (keyterms.length > 0) config.keywords = keyterms;
  if (words.topic) config.topic = words.topic;
  if (words.speakerNames.length > 0) config.speaker_names = words.speakerNames;
  return config;
}

function batchLanguage(languageCode: string, model: string): string {
  const v3 = isPrismaV3(model);
  const codes = [...new Set(languageCode.split(",").map((code) => code.trim()))].filter(Boolean);
  if (codes.length === 0) throw new ValidationError("languageCode is required");
  if (codes.some((code) => code === "auto" || (v3 && code === INDIC_AUTO_LANGUAGE_CODE))) {
    if (codes.length > 1)
      throw new ValidationError(`"auto" cannot be combined with other languages`);
    return "auto";
  }
  const bad = codes.filter((code) => !isLanguage(code));
  if (bad.length > 0) {
    throw new ValidationError(
      `Unsupported languageCode ${bad.join(", ")}. Choose from: ${languageList()}, auto`,
    );
  }
  if (v3 && codes.length > 4) {
    throw new ValidationError(
      `${model} takes at most 4 languages, got ${codes.length}; use "auto" to choose among all`,
    );
  }
  return codes.join(",");
}

async function resolveInputs(
  inputs: BatchInput[],
): Promise<{ uploads: AudioFile[]; urls: string[] }> {
  const urls: string[] = [];
  const sources: { input: AudioInput; name?: string }[] = [];
  for (const [index, input] of inputs.entries()) {
    if (typeof input === "string") {
      if (/^https?:\/\//i.test(input)) urls.push(input);
      else for (const path of await expandPath(input)) sources.push({ input: path });
    } else if (isNamed(input)) {
      sources.push({ input: input.data, name: input.name });
    } else {
      const unnamed = input instanceof Uint8Array || input instanceof ArrayBuffer;
      sources.push(unnamed ? { input, name: `audio_${index}.wav` } : { input });
    }
  }
  const count = urls.length + sources.length;
  if (urls.length > 0 && sources.length > 0) {
    throw new ValidationError("Pass either local files or public URLs in one job, not both");
  }
  if (count === 0) throw new InvalidAudioError("No audio files given");
  if (count > MAX_FILES) {
    throw new InvalidAudioError(`${count} files given; a job takes at most ${MAX_FILES}`);
  }

  const uploads: AudioFile[] = [];
  for (const { input, name } of sources) {
    // Sizes on disk are checked first, so that a huge file is refused before it is read.
    if (typeof input === "string") checkFile(input, (await stat(input)).size);
    const file = await readAudio(input, name);
    checkFile(file.name, file.data.size);
    uploads.push(file);
  }
  return { uploads, urls };
}

function isNamed(input: BatchInput): input is { name: string; data: Exclude<AudioInput, string> } {
  return typeof input === "object" && input !== null && "data" in input && "name" in input;
}

function checkFile(name: string, bytes: number): void {
  const extension = extensionOf(name);
  if (!EXTENSIONS.includes(extension)) {
    throw new InvalidAudioError(
      `Unsupported audio format "${extension}" for "${name}". Supported: ${EXTENSIONS.join(", ")}`,
    );
  }
  const limit = extension === ".zip" ? MAX_ZIP_BYTES : MAX_FILE_BYTES;
  if (bytes > limit) {
    throw new InvalidAudioError(
      `"${name}" is ${(bytes / MB).toFixed(1)} MB; the limit is ${limit / MB} MB. ` +
        "For larger recordings, pass a public https:// URL.",
    );
  }
}

/** The path itself or, for a directory, the audio files anywhere in it. */
async function expandPath(path: string): Promise<string[]> {
  const info = await stat(path).catch((cause) => {
    throw new InvalidAudioError(`Audio file not found: ${path}`, { cause });
  });
  if (!info.isDirectory()) return [path];
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  const found = entries
    .filter((entry) => entry.isFile() && EXTENSIONS.includes(extensionOf(entry.name)))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  if (found.length === 0) throw new InvalidAudioError(`No audio files in directory: ${path}`);
  return found;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The API sends some numbers as strings. */
function num(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}
