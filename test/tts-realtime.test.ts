import { expect, test } from "vitest";
import type { WebSocket } from "ws";
import { GnaniTTSRealtimeClient, StreamError } from "../src/index.js";
import { collect, fakeApi } from "./server.js";

const text = (chunks: Uint8Array[]) => Buffer.concat(chunks).toString();

/** Speaks each request's text back, one character per chunk, ending with two `complete`s. */
function speak(ws: WebSocket, onRequest?: (request: any) => boolean | undefined) {
  // One at a time, as the service does.
  let turn = Promise.resolve();
  ws.on("message", (data) => {
    turn = turn.then(() => answer(JSON.parse(String(data))));
  });
  const answer = async (request: any) => {
    if (onRequest?.(request)) return;
    const send = (message: object) => ws.send(JSON.stringify(message));
    send({ type: "start", request_id: "r" });
    for (const char of request.text) {
      send({ type: "audio", data: { audio: Buffer.from(char).toString("base64") } });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    send({ type: "complete", data: { is_final: true } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    send({ type: "complete", message: "done" });
  };
}

test("reuses one connection, and runs overlapping requests in order", async () => {
  const api = await fakeApi({ socket: (ws) => speak(ws) });
  const client = new GnaniTTSRealtimeClient(api.options);
  await client.connect({ requestId: "mine" });
  const results = await Promise.all(
    ["one", "two", "three"].map((word) => collect(client.synthesize(word))),
  );
  expect(results.map(text)).toEqual(["one", "two", "three"]);
  const wav = await client.synthesizeAndCollect("four");
  expect(Buffer.from(wav).toString("latin1", 44)).toBe("four");
  expect(api.connections).toHaveLength(1);
  expect(api.connections[0]?.["x-api-request-id"]).toBe("mine");
  await client.close();
  expect(client.isConnected).toBe(false);
});

test("opens another connection for another model", async () => {
  const api = await fakeApi({ socket: (ws) => speak(ws) });
  const client = new GnaniTTSRealtimeClient(api.options);
  await collect(client.synthesize("a"));
  await collect(client.synthesize("b", { model: "timbre-v3.0" }));
  await collect(client.synthesize("c", { model: "timbre-v3.0" }));
  expect(api.connections).toHaveLength(2);
  await client.close();
});

test("reconnects when the kept connection has gone", async () => {
  const seen: string[] = [];
  const api = await fakeApi({
    socket: (ws) =>
      speak(ws, (request) => {
        seen.push(request.text);
        // The second request on a connection meets the service's idle close.
        if (seen.length !== 2) return false;
        ws.close(1001);
        return true;
      }),
  });
  const client = new GnaniTTSRealtimeClient(api.options);
  expect(text(await collect(client.synthesize("one")))).toBe("one");
  expect(text(await collect(client.synthesize("two")))).toBe("two");
  expect(seen).toEqual(["one", "two", "two"]);
  await client.close();
});

test("audio of an abandoned request does not reach the next one", async () => {
  const api = await fakeApi({ socket: (ws) => speak(ws) });
  const client = new GnaniTTSRealtimeClient(api.options);
  for await (const _ of client.synthesize("abandoned")) break;
  expect(text(await collect(client.synthesize("next")))).toBe("next");
  await client.close();
});

test("reports errors, cut connections, silence and aborts, then works again", async () => {
  const api = await fakeApi({
    socket: (ws) =>
      speak(ws, (request) => {
        if (request.text === "error") ws.send('{"type":"error","message":"boom"}');
        else if (request.text === "cut") {
          ws.send('{"type":"start"}');
          ws.close(1011, "gone");
        } else if (request.text !== "silence") return false;
        return true;
      }),
  });
  const client = new GnaniTTSRealtimeClient({ ...api.options, timeoutMs: 200 });
  await expect(collect(client.synthesize("error"))).rejects.toThrow(new StreamError("boom"));
  await expect(collect(client.synthesize("cut"))).rejects.toThrow("(1011: gone)");
  await expect(collect(client.synthesize("silence"))).rejects.toThrow("No audio within 200ms");
  const signal = AbortSignal.timeout(50);
  await expect(collect(client.synthesize("silence", { signal }))).rejects.toThrow(
    expect.objectContaining({ name: "TimeoutError" }),
  );
  expect(text(await collect(client.synthesize("fine")))).toBe("fine");
  await client.close();
});
