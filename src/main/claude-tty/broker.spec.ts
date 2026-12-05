import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ClaudeTtyManager, RunSink } from './manager';

vi.mock('electron', () => ({ app: { once: vi.fn() } }));

const { createClaudeTtyBroker, parseRunRequest } = await import('./broker');

const runs: Array<{ callKey: string; cwd: string; env: Record<string, string> }> = [];
const fakeManager = {
  run: (callKey: string, request: { cwd: string; env: Record<string, string> }, sink: RunSink) => {
    runs.push({ callKey, ...request });
    sink.send({ type: 'out', text: 'hi\n' });
    sink.send({ type: 'result', exitCode: 0 });
    sink.end();
    return { sessionId: 'cpty-1' };
  },
  helperClosed: vi.fn(),
};
const broker = createClaudeTtyBroker(() => fakeManager as unknown as ClaudeTtyManager);
const KEY = 'a'.repeat(24);

beforeAll(async () => {
  await broker.start();
});

afterAll(() => {
  vi.restoreAllMocks();
});

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${broker.endpoint}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${broker.token}`, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('Claude terminal broker', () => {
  it('streams a run as NDJSON', async () => {
    const res = await post('/run', { callKey: KEY, cwd: '/w', env: { PATH: '/bin', N: 1 } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('ndjson');
    const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toEqual([{ type: 'out', text: 'hi\n' }, { type: 'result', exitCode: 0 }]);
    // Non-string env values are dropped.
    expect(runs.at(-1)).toEqual({ callKey: KEY, cwd: '/w', env: { PATH: '/bin' } });
  });

  it('refuses requests without the token', async () => {
    const res = await post('/run', { callKey: KEY }, { Authorization: 'Bearer nope' });
    expect(res.status).toBe(401);
  });

  it('refuses browser requests (any Origin)', async () => {
    const res = await post('/run', { callKey: KEY }, { Origin: 'https://evil.example' });
    expect(res.status).toBe(401);
  });

  it('only serves POST /claude-tty/run', async () => {
    expect((await post('/other', { callKey: KEY })).status).toBe(404);
    const get = await fetch(`${broker.endpoint}/run`, { headers: { Authorization: `Bearer ${broker.token}` } });
    expect(get.status).toBe(404);
  });

  it('rejects malformed bodies and call keys', async () => {
    expect((await post('/run', 'not json')).status).toBe(400);
    expect((await post('/run', { callKey: 'short' })).status).toBe(400);
    expect((await post('/run', { callKey: 'Z'.repeat(24) })).status).toBe(400);
  });
});

describe('parseRunRequest', () => {
  it('accepts only a 24-hex call key', () => {
    expect(parseRunRequest(JSON.stringify({ callKey: KEY }))).toEqual({ callKey: KEY, cwd: '', env: {} });
    expect(parseRunRequest(JSON.stringify({ callKey: `${KEY}0` }))).toBeNull();
    expect(parseRunRequest('[]')).toBeNull();
  });
});
