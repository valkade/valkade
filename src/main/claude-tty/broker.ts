/**
 * Loopback endpoint the `valkade-tty` helper calls from Claude Code's shell: `POST /claude-tty/run`
 * claims one prepared call and streams its terminal output back as NDJSON (see `ClaudeTtyRunMessage`).
 *
 * The bearer token reaches the helper through Claude Code's environment (`VALKADE_TTY_TOKEN`); a
 * request can only claim a call ValkAde itself prepared (single use), never name a command to run.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ClaudeTtyRunMessage } from '../../shared';
import {
  authorizeBrokerRequest,
  BodyTooLargeError,
  createLoopbackBroker,
  readBodyText,
  replyJson,
  type LoopbackBroker,
} from '../web/loopback-broker';
import type { ClaudeTtyManager, RunSink } from './manager';

/** Claude's command environment can be large (long PATHs); a request is still small. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const CALL_KEY_RE = /^[0-9a-f]{24}$/;

export function parseRunRequest(raw: string): { callKey: string; cwd: string; env: Record<string, string> } | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return null;
  }
  const rec = body as Record<string, unknown>;
  const callKey = typeof rec['callKey'] === 'string' ? rec['callKey'] : '';
  if (!CALL_KEY_RE.test(callKey)) {
    return null;
  }
  const cwd = typeof rec['cwd'] === 'string' ? rec['cwd'] : '';
  const env: Record<string, string> = {};
  if (rec['env'] && typeof rec['env'] === 'object' && !Array.isArray(rec['env'])) {
    for (const [key, value] of Object.entries(rec['env'] as Record<string, unknown>)) {
      if (typeof value === 'string') {
        env[key] = value;
      }
    }
  }
  return { callKey, cwd, env };
}

async function handleRun(
  request: IncomingMessage,
  response: ServerResponse,
  manager: ClaudeTtyManager,
): Promise<void> {
  let raw: string;
  try {
    raw = await readBodyText(request, MAX_BODY_BYTES);
  } catch (err) {
    replyJson(response, err instanceof BodyTooLargeError ? 413 : 400, { error: 'Bad request.' });
    return;
  }
  const parsed = parseRunRequest(raw);
  if (!parsed) {
    replyJson(response, 400, { error: 'Bad request.' });
    return;
  }
  response.writeHead(200, {
    'Content-Type': 'application/x-ndjson',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  // Flush headers now: the first output may take a while.
  response.flushHeaders();
  let ended = false;
  const sink: RunSink = {
    send(message: ClaudeTtyRunMessage): void {
      if (!ended) {
        response.write(`${JSON.stringify(message)}\n`);
      }
    },
    end(): void {
      if (!ended) {
        ended = true;
        response.end();
      }
    },
  };
  const started = manager.run(parsed.callKey, { cwd: parsed.cwd, env: parsed.env }, sink);
  response.on('close', () => {
    if (!ended) {
      ended = true;
      if (started) {
        manager.helperClosed(started.sessionId);
      }
    }
  });
}

export function createClaudeTtyBroker(manager: () => ClaudeTtyManager): LoopbackBroker {
  return createLoopbackBroker(
    '/claude-tty',
    async (request, response, broker) => {
      if (!authorizeBrokerRequest(request, broker.token, broker.endpoint)) {
        replyJson(response, 401, { error: 'Unauthorized.' });
        return;
      }
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (request.method !== 'POST' || pathname !== '/claude-tty/run') {
        replyJson(response, 404, { error: 'Not found.' });
        return;
      }
      await handleRun(request, response, manager());
    },
    'Terminal unavailable.',
  );
}
