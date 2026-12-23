import OpenAI, { type ClientOptions } from "openai";
import type { APIPromise } from "openai/api-promise";
import {
  Chat,
  type ChatCompletion,
  type ChatCompletionChunk,
  type ChatCompletionCreateParams,
  type ChatCompletionCreateParamsNonStreaming,
  type ChatCompletionCreateParamsStreaming,
  type ChatCompletionTool,
  Completions,
} from "openai/resources/chat";
import type { Stream } from "openai/streaming";
import { DEFAULT_BASE_URL } from "../core/client.js";
import { AuthenticationError } from "../core/errors.js";

export const DEFAULT_LLM_MODEL = "evon-v3.5";

/** Lets the model search the web. The service runs the searches itself. */
export interface WebSearchTool {
  type: "web_search";
}

/** What a searched answer was based on. */
export interface WebSearchResult {
  /** While streaming: `searching`, `completed`, `failed` or `limit_reached`. */
  status?: string;
  query?: string;
  queries?: string[];
  sources?: { id: number; title: string; url: string; snippet: string }[];
  remaining_today?: number;
}

/** Fields this API adds to, or relaxes from, OpenAI's request. */
export interface GnaniChatParams {
  /** Defaults to `evon-v3.5`. */
  model?: string;
  tools?: (ChatCompletionTool | WebSearchTool)[];
  /** Think before answering (default). */
  enable_thinking?: boolean;
  /** The most tokens to spend thinking, 0-65,536. */
  reasoning_budget?: number;
  top_k?: number;
  min_p?: number;
  typical_p?: number;
  repetition_penalty?: number;
  no_repeat_ngram_size?: number;
}

interface GnaniReplyFields {
  /** The model's thinking. */
  reasoning?: string | null;
  web_search?: WebSearchResult;
}
export interface GnaniChatCompletion extends ChatCompletion {
  choices: (ChatCompletion.Choice & { message: GnaniReplyFields })[];
}
export interface GnaniChatCompletionChunk extends ChatCompletionChunk {
  choices: (ChatCompletionChunk.Choice & { delta: GnaniReplyFields })[];
}

type Params<T> = Omit<T, "model" | "tools"> & GnaniChatParams;
type CreateOptions = Parameters<Completions["create"]>[1];

/** `client.chat.completions`, with this API's defaults and types. */
export class GnaniCompletions extends Completions {
  override create(
    body: Params<ChatCompletionCreateParamsNonStreaming>,
    options?: CreateOptions,
  ): APIPromise<GnaniChatCompletion>;
  override create(
    body: Params<ChatCompletionCreateParamsStreaming>,
    options?: CreateOptions,
  ): APIPromise<Stream<GnaniChatCompletionChunk>>;
  override create(
    body: Params<ChatCompletionCreateParams>,
    options?: CreateOptions,
  ): APIPromise<Stream<GnaniChatCompletionChunk> | GnaniChatCompletion>;
  override create(
    body: Params<ChatCompletionCreateParams>,
    options?: CreateOptions,
    // biome-ignore lint/suspicious/noExplicitAny: the overloads above are the real types
  ): any {
    // The API streams unless told not to, the opposite of OpenAI's, so `stream` is always sent.
    const params = {
      ...body,
      model: body.model ?? DEFAULT_LLM_MODEL,
      stream: body.stream ?? false,
    };
    return super.create(params as ChatCompletionCreateParams, options);
  }
}

export class GnaniChat extends Chat {
  override completions: GnaniCompletions = new GnaniCompletions(this._client);
}

export interface GnaniLLMClientOptions
  extends Omit<ClientOptions, "apiKey" | "baseURL" | "defaultHeaders"> {
  /** Your Gnani API key. Falls back to `GNANI_API_KEY`; `OPENAI_API_KEY` is never read. */
  apiKey?: string | undefined;
  /** API base URL. `/v1` is added when missing. Defaults to `https://api.vachana.ai`. */
  baseURL?: string | null | undefined;
  /** Sent with every request. */
  defaultHeaders?: Record<string, string | null | undefined> | undefined;
}

/**
 * Chat completions with Gnani's language model. It is the official `openai` client set up for
 * Gnani, so it is used the same way. Only `chat.completions` exists on this API.
 *
 * @example
 * const client = new GnaniLLMClient();
 * const reply = await client.chat.completions.create({
 *   messages: [{ role: "user", content: "Say hello in Hindi." }],
 * });
 * console.log(reply.choices[0]?.message.content);
 */
export class GnaniLLMClient extends OpenAI {
  override chat: GnaniChat = new GnaniChat(this);

  constructor(options: GnaniLLMClientOptions = {}) {
    const apiKey = options.apiKey || process.env.GNANI_API_KEY;
    if (!apiKey) {
      throw new AuthenticationError(
        "apiKey is required. Pass it directly or set the GNANI_API_KEY environment variable.",
      );
    }
    super({
      timeout: 120_000, // the model may think for long before its first token
      // Left out, these would be read from the OPENAI_* environment and sent to this API.
      organization: null,
      project: null,
      adminAPIKey: null,
      ...options,
      apiKey,
      baseURL: withVersion(options.baseURL || DEFAULT_BASE_URL),
      // `openai` sends the key as a bearer token; the gateway reads this header.
      defaultHeaders: { ...options.defaultHeaders, "X-API-Key-ID": apiKey },
    });
  }

  /** Put the gateway's `{"detail": {"error_code", "message"}}` into the error's own fields. */
  protected override makeStatusError(
    status: number,
    error: object,
    message: string | undefined,
    headers: Headers,
  ) {
    const detail = (error as { detail?: { error_code?: string; message?: string } })?.detail;
    if (!detail?.message) return super.makeStatusError(status, error, message, headers);
    const body = { error: { message: detail.message, code: detail.error_code ?? null } };
    return super.makeStatusError(status, body, undefined, headers);
  }
}

function withVersion(baseURL: string): string {
  const url = baseURL.replace(/\/+$/, "");
  return url.endsWith("/v1") ? url : `${url}/v1`;
}
