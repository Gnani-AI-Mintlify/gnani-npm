import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { APIConnectionError, APIError, APITimeoutError, AuthenticationError } from "./errors.js";

export const DEFAULT_BASE_URL = "https://api.vachana.ai";
export const DEFAULT_TIMEOUT_MS = 60_000;

/** Where the clients report progress. `console` fits. Silent by default. */
export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ClientOptions {
  /** Your Gnani API key. Falls back to the `GNANI_API_KEY` environment variable. */
  apiKey?: string | undefined;
  /** API base URL. Defaults to `https://api.vachana.ai`. */
  baseUrl?: string | undefined;
  /** Receives log lines. They never carry the API key, audio or transcripts. */
  logger?: Logger | undefined;
}

export interface HttpClientOptions extends ClientOptions {
  /** Request timeout in milliseconds. Defaults to 60,000. */
  timeoutMs?: number | undefined;
  /** Replaces the global `fetch`, e.g. to go through a proxy. */
  fetch?: typeof globalThis.fetch | undefined;
}

export interface RequestOptions {
  /** Your own ID for this request, sent as `X-API-Request-ID`. Generated if omitted. */
  requestId?: string | undefined;
  /** Cancels the request. */
  signal?: AbortSignal | undefined;
}

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** The given request ID, or a generated `req_<hex>` one. */
export function resolveRequestId(requestId?: string): string {
  return requestId || `req_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

/** Settings every client shares. */
export abstract class BaseClient {
  readonly baseUrl: string;
  protected readonly log: Logger;
  // Private, so logging or serialising a client does not print the key.
  readonly #apiKey: string;

  constructor(options: ClientOptions = {}) {
    const apiKey = options.apiKey || process.env.GNANI_API_KEY;
    if (!apiKey) {
      throw new AuthenticationError(
        "apiKey is required. Pass it directly or set the GNANI_API_KEY environment variable.",
      );
    }
    this.#apiKey = apiKey;
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.log = options.logger ?? silent;
  }

  protected headers(requestId: string): Record<string, string> {
    return { "X-API-Key-ID": this.#apiKey, "X-API-Request-ID": requestId };
  }
}

interface SendOptions {
  method?: "GET" | "POST";
  body?: FormData | string | undefined;
  query?: Record<string, string | number | undefined>;
  requestId: string;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  /** How many times to repeat a request that is safe to repeat. */
  retries?: number;
}

/** A response whose timeout is still running, so that it covers reading the body too. */
export interface PendingResponse {
  response: Response;
  /** Restart the timeout: something arrived. */
  touch(): void;
  /** Stop the timeout. Must be called once the body is read. */
  done(): void;
  /** Turn an error met while reading the body into this package's own. */
  wrap(error: unknown): unknown;
}

/** Base of the clients that speak HTTP. */
export abstract class HttpClient extends BaseClient {
  readonly timeoutMs: number;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: HttpClientOptions = {}) {
    super(options);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  /** Send a request and read the whole body with `read`. */
  protected async send<T>(
    path: string,
    options: SendOptions,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const pending = await this.open(path, options);
    try {
      return await read(pending.response);
    } catch (error) {
      throw pending.wrap(error);
    } finally {
      pending.done();
    }
  }

  /** Send a request, retrying where that is safe. Throws unless the status is 2xx. */
  protected async open(path: string, options: SendOptions): Promise<PendingResponse> {
    const { method = "POST", retries = 0, signal } = options;
    for (let attempt = 0; ; attempt++) {
      const pending = await this.#fetchOnce(path, options);
      const { response } = pending;
      if (response.ok) return pending;

      let body: string;
      try {
        body = await response.text();
      } catch (error) {
        throw pending.wrap(error);
      } finally {
        pending.done();
      }
      // The gateway refuses a 429 before any work is done, so it is safe to repeat for
      // every method. A 5xx is repeated for reads only.
      const retryable =
        response.status === 429 || (method === "GET" && [502, 503, 504].includes(response.status));
      if (!retryable || attempt >= retries) {
        this.log.error(
          `[HTTP] ${method} ${path} failed | request_id=${options.requestId} | status=${response.status}`,
        );
        throw new APIError(response.status, body, options.requestId);
      }
      const delay = retryDelayMs(response, attempt);
      this.log.warn(
        `[HTTP] ${method} ${path} -> ${response.status}; retrying in ${delay}ms (${attempt + 1}/${retries})`,
      );
      await sleepOrAbort(delay, signal);
    }
  }

  async #fetchOnce(path: string, options: SendOptions): Promise<PendingResponse> {
    // Also avoids a Node bug: fetch() of a FormData with an already aborted signal leaves an
    // unhandled rejection behind, which ends the process.
    options.signal?.throwIfAborted();
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers = this.headers(options.requestId);
    if (typeof options.body === "string") headers["Content-Type"] = "application/json";

    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timeout = new AbortController();
    const expire = () =>
      timeout.abort(new APITimeoutError(`No response from ${path} within ${timeoutMs}ms`));
    let timer = setTimeout(expire, timeoutMs);
    const { signal } = options;

    const pending = {
      touch: () => {
        clearTimeout(timer);
        timer = setTimeout(expire, timeoutMs);
      },
      done: () => clearTimeout(timer),
      wrap: (error: unknown) => {
        // The caller's own abort is passed on as it is.
        if (signal?.aborted) return signal.reason;
        if (timeout.signal.aborted) return timeout.signal.reason;
        // fetch reports network failures as TypeError, with the cause nested.
        if (!(error instanceof TypeError)) return error;
        const cause = error.cause instanceof Error ? error.cause.message : error.message;
        return new APIConnectionError(`Could not reach ${url.origin}: ${cause}`, { cause: error });
      },
    };
    try {
      const response = await this.#fetch(url, {
        method: options.method ?? "POST",
        headers,
        body: options.body ?? null,
        signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      });
      return { response, ...pending };
    } catch (error) {
      pending.done();
      throw pending.wrap(error);
    }
  }
}

/** `Retry-After` in seconds if given (at most 60 s), else 1, 2, 4, 8, 16 s. */
function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  const seconds = header === null || header.trim() === "" ? Number.NaN : Number(header);
  return seconds >= 0 ? Math.min(seconds, 60) * 1000 : 2 ** attempt * 1000;
}

/** Sleep, or reject with the signal's own reason as soon as it aborts. */
export async function sleepOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, signal ? { signal } : {});
  } catch (error) {
    throw signal?.aborted ? signal.reason : error;
  }
}
