import WebSocket from "ws";
import { StreamConnectionError } from "./errors.js";
import { describeResponse } from "./response.js";

const OPEN_TIMEOUT_MS = 30_000;
const PING_INTERVAL_MS = 20_000;
const MAX_ERROR_BODY = 64 * 1024;

export interface SocketHandlers {
  /** A text message. */
  onMessage(text: string): void;
  onClose(code: number, reason: string): void;
}

/** Open a WebSocket, or throw a {@link StreamConnectionError} saying why it was refused. */
export async function openSocket(
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
  handlers: SocketHandlers,
  signal?: AbortSignal,
): Promise<WebSocket> {
  signal?.throwIfAborted();
  const url = baseUrl.replace(/^http/i, "ws") + path;
  let ws: WebSocket;
  try {
    ws = new WebSocket(url, {
      headers,
      handshakeTimeout: OPEN_TIMEOUT_MS,
      perMessageDeflate: false,
    });
  } catch (cause) {
    throw new StreamConnectionError(`Failed to connect to ${url}: ${message(cause)}`, { cause });
  }

  // Attached before the socket opens: the first message can arrive together with the handshake.
  ws.on("message", (data, isBinary) => {
    if (!isBinary) handlers.onMessage(String(data));
  });
  ws.once("close", (code, reason) => handlers.onClose(code, String(reason)));

  const abort = () => ws.terminate();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", (cause) =>
        reject(
          new StreamConnectionError(`Failed to connect to ${url}: ${message(cause)}`, { cause }),
        ),
      );
      // A refused handshake: the body holds the gateway's reason and error code.
      ws.once("unexpected-response", (request, response) => {
        let body = "";
        const { socket } = response; // detached from the response once that has ended
        const refuse = () => {
          request.destroy();
          socket.destroy(); // a kept-alive connection would keep the process running
          reject(
            new StreamConnectionError(
              `Failed to connect to ${url}: ${describeResponse(response.statusCode ?? 0, body)}`,
              { statusCode: response.statusCode, body },
            ),
          );
        };
        response.setEncoding("utf8");
        response.setTimeout(OPEN_TIMEOUT_MS, refuse);
        response.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > MAX_ERROR_BODY) refuse();
        });
        response.on("end", refuse);
        response.on("error", refuse);
      });
    });
  } catch (error) {
    throw signal?.aborted ? signal.reason : error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }

  // Errors on an open socket are always followed by "close", which the clients handle.
  ws.on("error", () => {});
  keepAlive(ws);
  return ws;
}

/** Ping regularly, and drop a connection whose other end has silently gone. */
function keepAlive(ws: WebSocket): void {
  let alive = true;
  ws.on("pong", () => {
    alive = true;
  });
  const timer = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, PING_INTERVAL_MS);
  ws.once("close", () => clearInterval(timer));
}

/** Send one message and wait until it is written. */
export function sendMessage(ws: WebSocket, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.send(data, (error) => (error ? reject(error) : resolve()));
  });
}

/** Close politely; `ws` itself drops the connection if the server does not answer. */
export function closeSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    ws.once("close", () => resolve());
    if (ws.readyState !== WebSocket.CLOSING) ws.close(1000);
  });
}

/** JSON with every non-ASCII character escaped: header values must be ASCII. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Free text as a header value: its UTF-8 bytes, one character per byte, which is how Node
 * writes headers and what the API decodes. Line breaks are not allowed in a header.
 */
export function headerText(text: string): string {
  return Buffer.from(text.replace(/[\u0000-\u001f\u007f]+/g, " "), "utf8").toString("latin1");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
