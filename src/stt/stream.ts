import { setTimeout as sleep } from "node:timers/promises";
import type WebSocket from "ws";
import { BaseClient, type ClientOptions, resolveRequestId } from "../core/client.js";
import {
  StreamClosedError,
  StreamConnectionError,
  StreamError,
  ValidationError,
} from "../core/errors.js";
import { AsyncQueue } from "../core/queue.js";
import { asciiJson, closeSocket, headerText, openSocket, sendMessage } from "../core/socket.js";
import {
  type BiasScore,
  checkCandidates,
  checkFormat,
  checkLanguage,
  checkSubstitutions,
  checkVocabulary,
  cleanList,
  type INDIC_AUTO_LANGUAGE_CODE,
  type LanguageCode,
  normalizeModel,
  type STTModel,
  type Substitution,
  type Suggest,
  type TranscriptFormat,
  type VocabularyOptions,
} from "./options.js";

const STREAM_ENDPOINT = "/stt/v3/stream";
/** Sample rates a realtime session accepts, in Hz. */
export const STREAM_SAMPLE_RATES = [8000, 16000, 44100, 48000] as const;
export type StreamSampleRate = (typeof STREAM_SAMPLE_RATES)[number];
/** Size of one audio frame: 512 samples of 16-bit PCM. */
export const STREAM_CHUNK_BYTES = 1024;

const CONNECTED_TIMEOUT_MS = 30_000;
/** The service allows itself 15 s to transcribe the last speech; wait a little longer. */
const FINISH_TIMEOUT_MS = 20_000;

/** Voice-activity settings. Fixed for the life of the connection; omit to keep the default. */
export interface VadOptions {
  /** Speech probability needed, 0-1 (default 0.7). Higher rejects more noise. */
  vadThreshold?: number | undefined;
  /** Silence that ends a segment, 100-2000 ms (default 500). Lower answers sooner. */
  minSilenceMs?: number | undefined;
  /** Speech needed to open a segment, 50-2000 ms. */
  minSpeechMs?: number | undefined;
  /** Shorter segments are dropped, 100-1000 ms. */
  minSegmentMs?: number | undefined;
  /** Longest segment before it is cut, 5-120 s (default: no limit). */
  maxSpeechS?: number | undefined;
  /** Time without speech before the server ends the session, 5-900 s (default 60). */
  idleTimeoutS?: number | undefined;
}

const VAD_SETTINGS: Record<
  keyof VadOptions,
  { header: string; min: number; max: number; integer: boolean }
> = {
  vadThreshold: { header: "x-vad-threshold", min: 0, max: 1, integer: false },
  minSilenceMs: { header: "x-min-silence-ms", min: 100, max: 2000, integer: true },
  minSpeechMs: { header: "x-min-speech-ms", min: 50, max: 2000, integer: true },
  minSegmentMs: { header: "x-min-segment-ms", min: 100, max: 1000, integer: true },
  maxSpeechS: { header: "x-max-speech-s", min: 5, max: 120, integer: false },
  idleTimeoutS: { header: "x-idle-timeout-sec", min: 5, max: 900, integer: true },
};

export interface STTStreamOptions extends ClientOptions, VocabularyOptions, VadOptions {
  /** Language of the audio. Defaults to `en-IN`. `indic-auto` needs `prisma-v3.0`. */
  languageCode?: Suggest<LanguageCode | typeof INDIC_AUTO_LANGUAGE_CODE> | undefined;
  /** Omit for the service's default model, `prisma-v2.5`. */
  model?: STTModel | undefined;
  /** Sample rate of the audio you send. Defaults to 16000. */
  sampleRate?: StreamSampleRate | undefined;
  /**
   * `verbatim` or `transcribe` (numbers in written form). Omitted, the service decides:
   * written form for Hindi and English. `codemix`/`transliterate` need `prisma-v3.0`.
   */
  format?: TranscriptFormat | undefined;
  /** Write numbers in written form when `format` is omitted, for any language. */
  enableItn?: boolean | undefined;
  /** Write those digits in the language's own script. */
  itnNativeNumerals?: boolean | undefined;
  /** `prisma-v3.0` with `indic-auto`: 2-4 likely languages. A hint, not a limit. */
  languageCandidates?: LanguageCode[] | undefined;
  /** `prisma-v3.0` only. Text that came just before this session. */
  previousText?: string | undefined;
}

interface StreamEventBase {
  /** ISO-8601 time of the event, or "". */
  timestamp: string;
  /** The whole message from the server. */
  raw: Record<string, unknown>;
}
/** The session is ready for audio. */
export interface StreamConnectedEvent extends StreamEventBase {
  type: "connected";
  message: string;
  requestId: string;
  sampleRate: number;
}
/** Speech was detected. */
export interface StreamSpeechStartEvent extends StreamEventBase {
  type: "speech_start";
}
/** The transcript of one finished speech segment. */
export interface StreamTranscriptEvent extends StreamEventBase {
  type: "transcript";
  text: string;
  segmentId: string;
  segmentIndex: number;
  audioDurationMs: number;
  /** Time the service took, in milliseconds. */
  latencyMs: number;
  /** `prisma-v3.0` only. */
  detectedLanguageCode: string | undefined;
}
/** The server ended the session. */
export interface StreamSessionEndEvent extends StreamEventBase {
  type: "session_end";
  reason: string;
}
/** The server reported a problem, or dropped the connection. */
export interface StreamErrorEvent extends StreamEventBase {
  type: "error";
  message: string;
}
/** Any other message, e.g. `processing` or `settings_updated`: see `raw`. */
export interface StreamInfoEvent extends StreamEventBase {
  type: "info";
  name: string;
}
export type StreamEvent =
  | StreamConnectedEvent
  | StreamSpeechStartEvent
  | StreamTranscriptEvent
  | StreamSessionEndEvent
  | StreamErrorEvent
  | StreamInfoEvent;

/** Settings that can change during a session. Those left out stay as they are. */
export interface StreamSettings {
  languageCode?: LanguageCode | typeof INDIC_AUTO_LANGUAGE_CODE;
  format?: TranscriptFormat;
  itnNativeNumerals?: boolean;
  /** `[]` turns find-and-replace off. */
  substitutions?: Substitution[];
  /** `[]` turns boosting off. */
  biasWords?: string[];
  biasScore?: BiasScore;
}

export interface StreamAudioOptions {
  onTranscript?: (event: StreamTranscriptEvent) => void;
  /** Without it, an error from the server makes `streamAudio` throw a `StreamError`. */
  onError?: (event: StreamErrorEvent) => void;
  /** Send at the speed of speech (default). The service expects live audio. */
  realtimePace?: boolean;
}

/**
 * Transcribes live audio (mono 16-bit little-endian PCM) over a WebSocket.
 * One client is one session; sessions last up to 15 minutes.
 *
 * @example
 * const stream = new GnaniSTTStreamClient({ languageCode: "hi-IN" });
 * await stream.connect();
 * microphone.on("data", (pcm) => stream.sendAudio(pcm));
 * for await (const event of stream) {
 *   if (event.type === "transcript") console.log(event.text);
 * }
 */
export class GnaniSTTStreamClient extends BaseClient {
  readonly sampleRate: StreamSampleRate;
  readonly #model: string | undefined;
  readonly #params: Record<string, string>;
  #ws: WebSocket | undefined;
  #events = new AsyncQueue<StreamEvent>();
  #transcripts: StreamTranscriptEvent[] = [];
  #closing = false;

  constructor(options: STTStreamOptions = {}) {
    super(options);
    this.sampleRate = options.sampleRate ?? 16000;
    if (!STREAM_SAMPLE_RATES.includes(this.sampleRate)) {
      throw new ValidationError(
        `sampleRate must be one of ${STREAM_SAMPLE_RATES.join(", ")}, got ${this.sampleRate}`,
      );
    }
    this.#model = normalizeModel(options.model);
    this.#params = buildParams(options, this.#model, this.sampleRate);
  }

  get isConnected(): boolean {
    return this.#ws?.readyState === 1;
  }

  /** Every transcript received so far in this session. */
  get transcripts(): StreamTranscriptEvent[] {
    return [...this.#transcripts];
  }

  /** Open the session and wait until the server is ready for audio. */
  async connect(
    options: { requestId?: string; signal?: AbortSignal } = {},
  ): Promise<StreamConnectedEvent> {
    if (this.#ws && this.#ws.readyState !== 3) {
      throw new StreamConnectionError("This stream is already connected");
    }
    const requestId = resolveRequestId(options.requestId);
    this.log.info(`[STT WS] connect start | request_id=${requestId}`);
    const events = new AsyncQueue<StreamEvent>();
    this.#events = events;
    this.#transcripts = [];
    this.#closing = false;

    const headers = { ...this.headers(requestId), ...this.#params };
    const handlers = {
      onMessage: (text: string) => this.#receive(text, events),
      onClose: (code: number, reason: string) => {
        // 1000 is a normal end; anything else the caller did not ask for lost audio.
        if (!this.#closing && code !== 1000) {
          const message = `Connection closed by the server (${code}${reason && `: ${reason}`})`;
          events.push({ type: "error", message, timestamp: "", raw: { code } });
        }
        events.end();
      },
    };
    const ws = await openSocket(this.baseUrl, STREAM_ENDPOINT, headers, handlers, options.signal);
    this.#ws = ws;

    const timer = setTimeout(() => ws.terminate(), CONNECTED_TIMEOUT_MS);
    const abort = () => ws.terminate();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const first = await events.next();
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);

    if (first?.type === "connected") {
      this.log.info(`[STT WS] connect complete | request_id=${requestId}`);
      return first;
    }
    await this.close();
    options.signal?.throwIfAborted();
    const why = first?.type === "error" ? first.message : "the server sent no `connected` message";
    this.log.error(`[STT WS] connect failed | request_id=${requestId} | error=${why}`);
    throw new StreamConnectionError(`Could not start the stream: ${why}`);
  }

  /** Send mono 16-bit little-endian PCM, at about the speed it was spoken. */
  async sendAudio(pcm: Uint8Array): Promise<void> {
    await this.#send(pcm);
  }

  /** Transcribe what has been said so far now, without waiting for silence. */
  async commit(): Promise<void> {
    await this.#send(JSON.stringify({ type: "commit" }));
  }

  /** Change settings during the session. */
  async updateSettings(settings: StreamSettings): Promise<void> {
    const message: Record<string, unknown> = { type: "update_settings" };
    if (settings.languageCode !== undefined) {
      checkLanguage(settings.languageCode, this.#model);
      message.language_code = settings.languageCode;
    }
    if (settings.format !== undefined) {
      checkFormat(settings.format, this.#model);
      message.format = settings.format;
    }
    if (settings.itnNativeNumerals !== undefined) {
      message.itn_native_numerals = settings.itnNativeNumerals;
    }
    if (settings.substitutions !== undefined) {
      const map = checkSubstitutions(settings.substitutions);
      message.substitution = map.length > 0 ? { enabled: true, map } : { enabled: false };
    }
    if (settings.biasWords !== undefined || settings.biasScore !== undefined) {
      const { biasWords, biasScore } = settings;
      message.bias = {
        ...(biasWords && { list: cleanList("biasWords", biasWords) }),
        ...(biasScore !== undefined && { score: biasScore }),
      };
    }
    await this.#send(JSON.stringify(message));
  }

  /**
   * End the session cleanly: the server transcribes the speech still in progress, then
   * closes. Resolves with every transcript of the session. {@link close} does not wait.
   */
  async finish(): Promise<StreamTranscriptEvent[]> {
    const ws = this.#ws;
    await this.#send(JSON.stringify({ type: "end_of_speech" }));
    if (ws && ws.readyState !== 3) {
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        timer = setTimeout(resolve, FINISH_TIMEOUT_MS);
      });
      clearTimeout(timer);
    }
    return this.close();
  }

  /** Close at once. Speech not yet transcribed is lost; use {@link finish} to keep it. */
  async close(): Promise<StreamTranscriptEvent[]> {
    this.#closing = true;
    if (this.#ws) await closeSocket(this.#ws);
    return this.transcripts;
  }

  /**
   * Send a whole source of PCM, then {@link finish}. Chunks may be of any size.
   * Reads the events itself, so do not iterate the client at the same time.
   */
  async streamAudio(
    source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    options: StreamAudioOptions = {},
  ): Promise<StreamTranscriptEvent[]> {
    const { onTranscript, onError, realtimePace = true } = options;
    if (!this.isConnected) throw notOpen();
    let failed = false;
    let cutShort = false;

    const receive = async () => {
      for await (const event of this) {
        if (event.type === "transcript") onTranscript?.(event);
        else if (event.type === "error") {
          if (!onError) throw new StreamError(event.message, event.timestamp || undefined);
          onError(event);
        }
      }
    };
    const send = async () => {
      const frameMs = (STREAM_CHUNK_BYTES / 2 / this.sampleRate) * 1000;
      const start = performance.now();
      let sent = 0;
      for await (const frame of frames(source)) {
        if (failed) return;
        if (!this.isConnected) {
          cutShort = true;
          return;
        }
        await this.sendAudio(frame);
        sent++;
        // Paced against the clock, so that timer delays do not add up.
        const wait = realtimePace ? start + sent * frameMs - performance.now() : 0;
        if (wait > 0) await sleep(wait);
      }
      if (this.isConnected) await this.finish();
    };

    try {
      await Promise.all([receive(), send()]);
      if (cutShort) {
        throw new StreamClosedError(
          "The server ended the session before all the audio was sent. " +
            "What was transcribed is in `transcripts`.",
        );
      }
      return this.transcripts;
    } finally {
      failed = true;
      await this.close();
    }
  }

  /** Every event of the session, until it closes. */
  async *[Symbol.asyncIterator](): AsyncGenerator<StreamEvent, void, undefined> {
    const events = this.#events;
    for (let event = await events.next(); event; event = await events.next()) yield event;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  async #send(data: string | Uint8Array): Promise<void> {
    if (!this.#ws || !this.isConnected) throw notOpen();
    try {
      await sendMessage(this.#ws, data);
    } catch (cause) {
      throw new StreamClosedError("The stream closed while sending", { cause });
    }
  }

  #receive(text: string, events: AsyncQueue<StreamEvent>): void {
    let event: StreamEvent;
    try {
      event = parseEvent(JSON.parse(text));
    } catch {
      this.log.warn("[STT WS] ignored a message that is not JSON");
      return;
    }
    if (event.type === "transcript") this.#transcripts.push(event);
    events.push(event);
  }
}

function notOpen(): StreamClosedError {
  return new StreamClosedError("The stream is not connected. Call connect() first.");
}

function buildParams(
  options: STTStreamOptions,
  model: string | undefined,
  sampleRate: number,
): Record<string, string> {
  const { languageCode = "en-IN", format } = options;
  checkLanguage(languageCode, model);
  if (format !== undefined) checkFormat(format, model);
  const candidates = checkCandidates(options.languageCandidates, languageCode, model);
  const words = checkVocabulary(options, model);

  const params: Record<string, string> = {
    language_code: languageCode,
    "x-sample-rate": String(sampleRate),
  };
  if (model) params.model = model;
  // Left out, the service turns written-form numbers on for Hindi and English, so an
  // explicit "verbatim" has to be sent.
  if (format !== undefined) params.format = format;
  if (options.enableItn) params.enable_itn = "true";
  if (options.itnNativeNumerals) params.itn_native_numerals = "true";
  if (candidates.length > 0) params["x-language-candidates"] = candidates.join(",");
  if (words.keyterms.length > 0) params.keyterms = asciiJson(words.keyterms);
  if (words.topic) params.topic = headerText(words.topic);
  if (words.previousText) params.previous_text = headerText(words.previousText);
  if (words.speakerNames.length > 0) params.speaker_names = asciiJson(words.speakerNames);
  if (words.substitutions.length > 0) {
    params.enable_substitution = "true";
    params.substitution_map = asciiJson(words.substitutions);
  }
  if (words.biasWords.length > 0) params.bias_list = asciiJson(words.biasWords);
  if (words.biasScore !== undefined) params.bias_score = String(words.biasScore);

  for (const [name, { header, min, max, integer }] of Object.entries(VAD_SETTINGS)) {
    const value = options[name as keyof VadOptions];
    if (value === undefined) continue;
    if (!(value >= min && value <= max) || (integer && !Number.isInteger(value))) {
      const kind = integer ? "an integer" : "a number";
      throw new ValidationError(`${name} must be ${kind} from ${min} to ${max}, got ${value}`);
    }
    params[header] = String(value);
  }
  return params;
}

function parseEvent(raw: Record<string, unknown>): StreamEvent {
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const num = (value: unknown) => Number(value ?? 0);
  const name = str(raw.type);
  const base = { timestamp: str(raw.timestamp), raw };
  switch (name) {
    case "connected": {
      const config = (raw.config ?? {}) as Record<string, unknown>;
      return {
        ...base,
        type: "connected",
        message: str(raw.message),
        requestId: str(raw.request_id),
        sampleRate: num(config.sample_rate),
      };
    }
    case "speech_start":
      return { ...base, type: "speech_start" };
    case "transcript":
    case "final_transcript":
      return {
        ...base,
        type: "transcript",
        text: str(raw.text),
        segmentId: str(raw.segment_id),
        segmentIndex: num(raw.segment_index),
        audioDurationMs: num(raw.audio_duration_ms),
        latencyMs: num(raw.latency),
        detectedLanguageCode: str(raw.detected_language_code) || undefined,
      };
    case "session_end":
      return { ...base, type: "session_end", reason: str(raw.reason) };
    case "error":
      return { ...base, type: "error", message: str(raw.message) };
    default:
      // The service adds message types over time; an unknown one is not an error.
      return { ...base, type: "info", name };
  }
}

/** Re-cut a source into whole frames. The last one may be shorter. */
async function* frames(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  let rest: Uint8Array = new Uint8Array(0);
  for await (const chunk of source) {
    const data = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
    let offset = 0;
    for (; offset + STREAM_CHUNK_BYTES <= data.length; offset += STREAM_CHUNK_BYTES) {
      yield data.subarray(offset, offset + STREAM_CHUNK_BYTES);
    }
    rest = data.subarray(offset);
  }
  if (rest.length > 0) yield rest;
}
