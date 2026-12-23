import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";

export const API_KEY = "vach_test";

export interface Received {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: Buffer;
  json(): any;
  form(): Promise<FormData>;
}

type HttpHandler = (request: Received, response: ServerResponse) => void | Promise<void>;
type SocketHandler = (socket: WebSocket, headers: IncomingHttpHeaders) => void;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A local stand-in for the API. */
export async function fakeApi(handlers: { http?: HttpHandler; socket?: SocketHandler }) {
  const requests: Received[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://localhost");
    const received: Received = {
      method: req.method ?? "",
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      body,
      json: () => JSON.parse(body.toString()),
      form: () =>
        new Response(body, {
          headers: { "content-type": req.headers["content-type"] ?? "" },
        }).formData(),
    };
    requests.push(received);
    await handlers.http?.(received, res);
  });
  const connections: IncomingHttpHeaders[] = [];
  if (handlers.socket) {
    new WebSocketServer({ server }).on("connection", (socket, request) => {
      connections.push(request.headers);
      handlers.socket?.(socket, request.headers);
    });
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseUrl, requests, connections, options: { baseUrl, apiKey: API_KEY } };
}

export function json(
  response: ServerResponse,
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(data));
}

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}
