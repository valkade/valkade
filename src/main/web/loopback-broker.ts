/**
 * Private loopback callback servers for the managed Python sidecar (screenshot capture, browser
 * control). Each broker gets its own ephemeral port and 32-byte bearer token, passed to Python
 * through `VALKADE_*` env; requests from a browser (any `Origin`) or for another `Host` are refused.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { app } from 'electron';

export interface LoopbackBroker {
  /** `http://127.0.0.1:<port><basePath>`, empty until started. */
  readonly endpoint: string;
  readonly token: string;
  readonly port: number;
  start(): Promise<void>;
}

export function replyJson(response: ServerResponse, status: number, value: object): void {
  if (response.headersSent) return;
  response.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

/** Bearer token (constant time), loopback Host of this broker, and no browser Origin. */
export function authorizeBrokerRequest(request: IncomingMessage, token: string, endpoint: string): boolean {
  if (!token || !endpoint) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const provided = Buffer.from(request.headers.authorization ?? '');
  return !request.headers.origin && request.headers.host === new URL(endpoint).host &&
    provided.length === expected.length && timingSafeEqual(provided, expected);
}

export class BodyTooLargeError extends Error {}

/** Read a UTF-8 body, aborting as soon as it exceeds `maxBytes`. */
export async function readBodyText(request: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buf = Buffer.from(chunk as Buffer);
    size += buf.length;
    if (size > maxBytes) throw new BodyTooLargeError('Request is too large.');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createLoopbackBroker(
  basePath: string,
  handle: (request: IncomingMessage, response: ServerResponse, broker: LoopbackBroker) => Promise<void>,
  fallbackError: string,
): LoopbackBroker {
  let server: Server | undefined;
  let starting: Promise<void> | undefined;
  const broker = {
    endpoint: '',
    token: '',
    port: 0,
    start(): Promise<void> {
      if (broker.endpoint) return Promise.resolve();
      if (starting) return starting;
      starting = (async () => {
        broker.token = randomBytes(32).toString('hex');
        server = createServer((request, response) => {
          void handle(request, response, broker).catch(() => replyJson(response, 500, { error: fallbackError }));
        });
        server.requestTimeout = 10_000;
        server.headersTimeout = 5_000;
        await new Promise<void>((resolve, reject) => {
          server!.once('error', reject);
          server!.listen(0, '127.0.0.1', () => resolve());
        });
        broker.port = (server.address() as AddressInfo).port;
        broker.endpoint = `http://127.0.0.1:${broker.port}${basePath}`;
        app.once('will-quit', () => { server?.close(); server?.closeAllConnections(); });
      })().finally(() => { starting = undefined; });
      return starting;
    },
  };
  return broker;
}
