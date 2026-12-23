import { type AudioInput, readAudio, saveAudio } from "../core/audio.js";
import {
  HttpClient,
  type PendingResponse,
  type RequestOptions,
  resolveRequestId,
} from "../core/client.js";
import { GnaniError, StreamError } from "../core/errors.js";
import {
  buildBody,
  type CollectOptions,
  type SpeakerEmbedding,
  type SynthesizeOptions,
  type TTSModel,
  type TTSRequestBody,
  type Voice,
  voicesFor,
} from "./options.js";
import { decodeChunk, joinChunks } from "./wav.js";

const TTS_ENDPOINT = "/api/v1/tts/inference";
const TTS_SSE_ENDPOINT = "/api/v1/tts/sse";
const EMBEDDINGS_ENDPOINT = "/api/v1/tts/voice-clone/embeddings";

/**
 * Turns text into speech in one response.
 *
 * @example
 * const client = new GnaniTTSClient();
 * await client.synthesize("नमस्ते", { voice: "Nalini", outputFile: "hello.wav" });
 */
export class GnaniTTSClient extends HttpClient {
  /** The whole audio, in the format of `audioConfig` (default: 48 kHz WAV). */
  async synthesize(text: string, options: CollectOptions = {}): Promise<Uint8Array> {
    const body = buildBody(text, options);
    const requestId = resolveRequestId(options.requestId);
    this.log.info(`[TTS REST] synthesize start | request_id=${requestId} | model=${body.model}`);
    const audio = await this.send(
      TTS_ENDPOINT,
      { body: JSON.stringify(body), requestId, signal: options.signal },
      async (response) => new Uint8Array(await response.arrayBuffer()),
    );
    if (options.outputFile) await saveAudio(options.outputFile, audio);
    this.log.info(`[TTS REST] synthesize complete | request_id=${requestId}`);
    return audio;
  }

  /**
   * Clone the voice in a recording. Pass the result as `speakerEmbedding` to any TTS client.
   * Use only recordings of people who agreed to it.
   */
  async createSpeakerEmbedding(
    audio: AudioInput,
    options: RequestOptions & { filename?: string } = {},
  ): Promise<SpeakerEmbedding> {
    const file = await readAudio(audio, options.filename);
    const body = new FormData();
    body.append("audio_file", file.data, file.name);
    const requestId = resolveRequestId(options.requestId);
    const result = await this.send(
      EMBEDDINGS_ENDPOINT,
      { body, requestId, signal: options.signal },
      async (response) =>
        (await response.json()) as { data?: { voice_clone_embedding?: SpeakerEmbedding } },
    );
    const embedding = result.data?.voice_clone_embedding;
    if (!embedding?.embedding) throw new GnaniError("The API returned no speaker embedding");
    return embedding;
  }

  /** The voices of a model (default `timbre-v2.5`). */
  static supportedVoices(model?: TTSModel): Voice[] {
    return voicesFor(model);
  }
}

/**
 * Turns text into speech, handing over audio as it is generated (server-sent events).
 *
 * @example
 * const client = new GnaniTTSStreamClient();
 * for await (const chunk of client.synthesizeStream("Hello!")) speaker.write(chunk);
 */
export class GnaniTTSStreamClient extends HttpClient {
  /**
   * Audio chunks as they arrive. With the default `wav` container they are bare PCM samples,
   * without a WAV header; {@link synthesize} gives a complete file.
   * `timeoutMs` limits the wait for each chunk, not the whole stream.
   */
  async *synthesizeStream(
    text: string,
    options: SynthesizeOptions = {},
  ): AsyncGenerator<Uint8Array, void, undefined> {
    yield* this.#stream(buildBody(text, options), options);
  }

  /** The whole audio as one file. */
  async synthesize(text: string, options: CollectOptions = {}): Promise<Uint8Array> {
    const body = buildBody(text, options);
    const chunks: Uint8Array[] = [];
    for await (const chunk of this.#stream(body, options)) chunks.push(chunk);
    const audio = joinChunks(chunks, body.audio_config);
    if (options.outputFile) await saveAudio(options.outputFile, audio);
    return audio;
  }

  /** The voices of a model (default `timbre-v2.5`). */
  static supportedVoices(model?: TTSModel): Voice[] {
    return voicesFor(model);
  }

  async *#stream(body: TTSRequestBody, options: RequestOptions): AsyncGenerator<Uint8Array> {
    const requestId = resolveRequestId(options.requestId);
    this.log.info(`[TTS SSE] synthesize start | request_id=${requestId} | model=${body.model}`);
    const pending = await this.open(TTS_SSE_ENDPOINT, {
      body: JSON.stringify(body),
      requestId,
      signal: options.signal,
    });
    for await (const event of readEvents(pending)) {
      if (event.error !== undefined || event.status === "error") {
        this.log.error(`[TTS SSE] synthesize failed | request_id=${requestId}`);
        throw new StreamError(String(event.message ?? event.error));
      }
      if (typeof event.audio === "string" && event.audio) yield decodeChunk(event.audio);
      if (event.is_final) {
        this.log.info(`[TTS SSE] synthesize complete | request_id=${requestId}`);
        return;
      }
    }
    throw new StreamError("The stream ended before the audio was complete");
  }
}

/** The JSON payload of each server-sent event. */
async function* readEvents(pending: PendingResponse): AsyncGenerator<Record<string, unknown>> {
  const { response, touch, done, wrap } = pending;
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  let data = "";
  let buffer = "";
  try {
    while (reader) {
      touch();
      const { value, done: ended } = await reader.read().catch((error) => {
        throw wrap(error);
      });
      // Not while the caller is busy with a chunk: only waiting for the server is timed.
      done();
      if (ended) return;
      const lines = (buffer + value).split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) data += line.slice(5).trim();
        else if (line === "" && data) {
          const payload = JSON.parse(data);
          data = "";
          yield payload;
        }
      }
    }
  } finally {
    done();
    // Stops the synthesis when the caller leaves early.
    await reader?.cancel().catch(() => {});
  }
}
