import type WebSocket from "ws";
import { saveAudio } from "../core/audio.js";
import {
  BaseClient,
  type ClientOptions,
  DEFAULT_TIMEOUT_MS,
  resolveRequestId,
} from "../core/client.js";
import { StreamError } from "../core/errors.js";
import { AsyncQueue } from "../core/queue.js";
import { closeSocket, openSocket, sendMessage } from "../core/socket.js";
import {
  buildBody,
  type CollectOptions,
  type SynthesizeOptions,
  type TTSModel,
  type TTSRequestBody,
  type Voice,
  voicesFor,
} from "./options.js";
import { decodeChunk, joinChunks } from "./wav.js";

const TTS_WS_ENDPOINT = "/api/v1/tts";

export interface TTSRealtimeOptions extends ClientOptions {
  /** Longest wait for the next piece of audio, in milliseconds. Defaults to 60,000. */
  timeoutMs?: number | undefined;
}

/** `requestId` belongs to the connection here: see {@link GnaniTTSRealtimeClient.connect}. */
export type RealtimeSynthesizeOptions = Omit<SynthesizeOptions, "requestId">;

interface Connection {
  ws: WebSocket;
  messages: AsyncQueue<Record<string, unknown>>;
  /** Close code and reason for error messages; "" while open. */
  closeReason(): string;
  /** Model of the first request: the service may tie a connection to it. */
  model: string | undefined;
}

/**
 * Turns text into speech over one WebSocket that is kept open between requests, which saves
 * the connection set-up on every sentence. Best for voice agents.
 *
 * Requests on one client run one after another; use several clients to run them in parallel.
 * The connection reopens by itself when needed (the service closes it after 2 idle minutes).
 * Call {@link close} when done.
 *
 * @example
 * const client = new GnaniTTSRealtimeClient();
 * await client.connect(); // optional: saves the set-up time on the first request
 * for await (const chunk of client.synthesize("Hello!")) speaker.write(chunk);
 * await client.close();
 */
export class GnaniTTSRealtimeClient extends BaseClient {
  readonly timeoutMs: number;
  #connection: Connection | undefined;
  /** Settles when the last request in line is done. */
  #turn: Promise<void> = Promise.resolve();

  constructor(options: TTSRealtimeOptions = {}) {
    super(options);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get isConnected(): boolean {
    return this.#connection?.ws.readyState === 1;
  }

  /** Open the connection ahead of the first request. `requestId` identifies the connection. */
  async connect(options: { requestId?: string; signal?: AbortSignal } = {}): Promise<void> {
    const release = await this.#takeTurn();
    try {
      if (!this.isConnected) await this.#open(options.signal, options.requestId);
    } finally {
      release();
    }
  }

  /**
   * Audio chunks as they arrive. With the default `wav` container they are bare PCM samples,
   * without a WAV header. Leaving the loop early drops the connection, which stops the
   * synthesis; the next request opens a new one.
   */
  async *synthesize(
    text: string,
    options: RealtimeSynthesizeOptions = {},
  ): AsyncGenerator<Uint8Array, void, undefined> {
    yield* this.#run(buildBody(text, options), options.signal);
  }

  /** The whole audio as one file. */
  async synthesizeAndCollect(
    text: string,
    options: Omit<CollectOptions, "requestId"> = {},
  ): Promise<Uint8Array> {
    const body = buildBody(text, options);
    const chunks: Uint8Array[] = [];
    for await (const chunk of this.#run(body, options.signal)) chunks.push(chunk);
    const audio = joinChunks(chunks, body.audio_config);
    if (options.outputFile) await saveAudio(options.outputFile, audio);
    return audio;
  }

  /** Close the connection. A request in progress fails. */
  async close(): Promise<void> {
    const connection = this.#connection;
    this.#connection = undefined;
    if (connection) await closeSocket(connection.ws);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /** The voices of a model (default `timbre-v2.5`). */
  static supportedVoices(model?: TTSModel): Voice[] {
    return voicesFor(model);
  }

  async *#run(body: TTSRequestBody, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    const release = await this.#takeTurn();
    let connection: Connection | undefined;
    let finished = false;
    const abort = () => connection?.ws.terminate();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const current = this.#connection;
      const reused = this.isConnected && (current?.model ?? body.model) === body.model;
      connection = reused && current ? current : await this.#open(signal);
      let started = await this.#request(connection, body);
      if (!started && reused) {
        // The kept connection turned out to be closed. Nothing was synthesised: ask again.
        signal?.throwIfAborted();
        this.log.debug("[TTS WS] kept connection was closed; reconnecting");
        connection = await this.#open(signal);
        started = await this.#request(connection, body);
      }
      while (started) {
        const message = await this.#next(connection);
        if (!message) break;
        if (message.type === "audio") {
          const { audio } = message.data as { audio?: string };
          if (audio) yield decodeChunk(audio);
        } else if (message.type === "complete") {
          finished = true;
          return;
        }
      }
      signal?.throwIfAborted();
      throw new StreamError(
        `Connection closed before the audio was complete${connection.closeReason()}`,
      );
    } finally {
      signal?.removeEventListener("abort", abort);
      // Audio of an unfinished request would run into the next one.
      if (!finished && connection) {
        connection.ws.terminate();
        if (this.#connection === connection) this.#connection = undefined;
      }
      release();
    }
  }

  /** Send a request and wait for its `start`. `false`: the connection closed instead. */
  async #request(connection: Connection, body: TTSRequestBody): Promise<boolean> {
    connection.model = body.model;
    try {
      await sendMessage(connection.ws, JSON.stringify(body));
    } catch {
      return false;
    }
    // Skips what is left of the previous request: the service ends each with two `complete`s.
    let message = await this.#next(connection);
    while (message && message.type !== "start") message = await this.#next(connection);
    return message !== undefined;
  }

  /** The next message, or `undefined` once the connection has closed. */
  async #next(connection: Connection): Promise<Record<string, unknown> | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      const expire = () => reject(new StreamError(`No audio within ${this.timeoutMs}ms`));
      timer = setTimeout(expire, this.timeoutMs);
    });
    try {
      const message = await Promise.race([connection.messages.next(), timeout]);
      if (message?.type === "error") {
        this.log.error("[TTS WS] synthesize failed");
        throw new StreamError(String(message.message ?? "The server reported an error"));
      }
      return message;
    } finally {
      clearTimeout(timer);
    }
  }

  async #open(signal?: AbortSignal, requestId?: string): Promise<Connection> {
    await this.close();
    const id = resolveRequestId(requestId);
    const messages: Connection["messages"] = new AsyncQueue();
    let closed = "";
    const handlers = {
      onMessage: (text: string) => {
        try {
          messages.push(JSON.parse(text));
        } catch {
          this.log.warn("[TTS WS] ignored a message that is not JSON");
        }
      },
      onClose: (code: number, reason: string) => {
        closed = ` (${code}${reason && `: ${reason}`})`;
        messages.end();
      },
    };
    const headers = this.headers(id);
    const ws = await openSocket(this.baseUrl, TTS_WS_ENDPOINT, headers, handlers, signal);
    this.log.info(`[TTS WS] connected | request_id=${id}`);
    const connection = { ws, messages, closeReason: () => closed, model: undefined };
    this.#connection = connection;
    return connection;
  }

  /** Wait for the requests before this one. Call the result to let the next one run. */
  async #takeTurn(): Promise<() => void> {
    const previous = this.#turn;
    let release = () => {};
    this.#turn = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }
}
