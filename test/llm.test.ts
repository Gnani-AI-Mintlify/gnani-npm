import { APIError, AuthenticationError as OpenAIAuthenticationError } from "openai";
import { afterEach, expect, test, vi } from "vitest";
import { AuthenticationError, GnaniLLMClient } from "../src/llm/index.js";
import { API_KEY, fakeApi, json } from "./server.js";

const messages = [{ role: "user" as const, content: "hi" }];
const reply = (content: string) => ({
  id: "c",
  object: "chat.completion",
  choices: [
    { index: 0, finish_reason: "stop", message: { role: "assistant", content, reasoning: "hm" } },
  ],
});
afterEach(() => vi.unstubAllEnvs());

test("sends the key, the default model and stream: false", async () => {
  vi.stubEnv("OPENAI_API_KEY", "sk-openai");
  vi.stubEnv("OPENAI_ORG_ID", "org-openai");
  vi.stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:1");
  const api = await fakeApi({ http: (_, res) => json(res, reply("hello")) });
  const client = new GnaniLLMClient({ apiKey: API_KEY, baseURL: api.baseUrl });
  const result = await client.chat.completions.create({
    messages,
    top_k: 10,
    tools: [{ type: "web_search" }],
  });
  expect(result.choices[0]?.message.content).toBe("hello");
  expect(result.choices[0]?.message.reasoning).toBe("hm");
  const [request] = api.requests;
  expect(request?.path).toBe("/v1/chat/completions");
  expect(request?.headers["x-api-key-id"]).toBe(API_KEY);
  expect(request?.headers.authorization).toBe(`Bearer ${API_KEY}`);
  expect(request?.headers["openai-organization"]).toBeUndefined();
  expect(request?.json()).toEqual({
    messages,
    model: "evon-v3.5",
    stream: false,
    top_k: 10,
    tools: [{ type: "web_search" }],
  });
});

test("streams", async () => {
  const api = await fakeApi({
    http: (_, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const content of ["a", "b"]) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    },
  });
  const client = new GnaniLLMClient({ apiKey: API_KEY, baseURL: `${api.baseUrl}/v1/` });
  let text = "";
  for await (const chunk of await client.chat.completions.create({ messages, stream: true })) {
    text += chunk.choices[0]?.delta.content ?? "";
  }
  expect(text).toBe("ab");
  expect(api.requests[0]?.path).toBe("/v1/chat/completions");
  expect(api.requests[0]?.json().stream).toBe(true);
});

test("keeps the defaults in openai's own helpers and in withOptions", async () => {
  const api = await fakeApi({ http: (_, res) => json(res, reply('{"a":1}')) });
  const client = new GnaniLLMClient({ apiKey: API_KEY, baseURL: api.baseUrl });
  await client.chat.completions.parse({ model: "evon-v3.5", messages });
  await client.withOptions({ apiKey: "vach_other" }).chat.completions.create({ messages });
  expect(api.requests.map((request) => request.json().stream)).toEqual([false, false]);
  expect(api.requests[1]?.headers["x-api-key-id"]).toBe("vach_other");
});

test("gives gateway errors their message and code", async () => {
  const api = await fakeApi({
    http: (_, res) =>
      json(res, { detail: { error_code: "INVALID_API_KEY", message: "Not valid" } }, 401),
  });
  const client = new GnaniLLMClient({ apiKey: API_KEY, baseURL: api.baseUrl });
  const error = await client.chat.completions.create({ messages }).catch((e) => e);
  expect(error).toBeInstanceOf(OpenAIAuthenticationError);
  expect(error).toBeInstanceOf(APIError);
  expect(error.code).toBe("INVALID_API_KEY");
  expect(error.message).toBe("401 Not valid");
});

test("needs a Gnani key", () => {
  vi.stubEnv("GNANI_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "sk-openai");
  expect(() => new GnaniLLMClient()).toThrow(AuthenticationError);
});
