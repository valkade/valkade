import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AssistantLogEntry, LlmProviderConfig } from '../../shared';

type Answer = (body: Record<string, unknown>, signal?: AbortSignal) => unknown;

const mocks = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  sidecar: 'ready' as 'starting' | 'ready' | 'failed',
  sidecarChanged: (() => undefined) as () => void,
  mainState: { pythonProcess: { pid: 1 } as unknown },
  subagents: 0,
  fetch: vi.fn(),
  askClaudeOnce: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { on: vi.fn(), handle: vi.fn() } }));
vi.mock('../state', () => ({ mainState: mocks.mainState }));
vi.mock('../config/load-save', () => ({ loadConfigSync: () => mocks.config }));
vi.mock('../python/http-client', () => ({ pythonControlFetch: mocks.fetch, pythonLongFetch: mocks.fetch }));
vi.mock('../python/server', () => ({ ensurePythonReady: vi.fn() }));
vi.mock('../python/sidecar-status', () => ({
  getSidecarStartupState: () => mocks.sidecar,
  onSidecarStartupStateChange: (listener: () => void) => {
    mocks.sidecarChanged = listener;
    return () => undefined;
  },
}));
vi.mock('../ipc/handlers/subagent-events', () => ({ runningSubagentCount: () => mocks.subagents }));
vi.mock('./claude-one-shot', () => ({ askClaudeOnce: mocks.askClaudeOnce }));

import {
  appendAssistantLog,
  closeConversationsDbForTests,
  listAssistantLog,
  openConversationsDbForTests,
} from '../conversations-db';
import { beginChatStream, endChatStream } from '../ipc/handlers/chat-stream-state';
import { AssistantMemory } from './assistant-memory';

const CLOUD = { id: 'c', provider: 'openai', models: [{ id: 'cm' }] } as unknown as LlmProviderConfig;
const LOCAL = { id: 'l', provider: 'llamacpp', models: [{ id: 'lm' }] } as unknown as LlmProviderConfig;
const CLAUDE = { id: 'k', provider: 'claude-cli', models: [{ id: 'km' }] } as unknown as LlmProviderConfig;
const QUIET = 45_000;
const QUIET_LOCAL = 180_000;

let dir = '';
let calls: { route: string; body: Record<string, unknown> }[] = [];
let answers: Record<string, Answer> = {};
let busy = false;
let changed: AssistantLogEntry[] = [];
let memory: AssistantMemory;
let stop: () => void;
let second = 0;

const callsTo = (route: string) => calls.filter((c) => c.route === route).map((c) => c.body);
const passes = () => callsTo('/memory/process').map((b) => (b['exchanges'] as { turn_id: string }[]).map((e) => e.turn_id));

function say(id: string, you: string, assistant: string, project: { id: string; name: string } | null = null): void {
  const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, second++)).toISOString();
  appendAssistantLog({ id: `${id}-you`, at: at(), who: 'you', text: you, turnId: id });
  memory.turnStarted({ id, said: you, project });
  appendAssistantLog({ id: `${id}-reply`, at: at(), who: 'assistant', text: assistant, turnId: id });
  memory.turnEnded(true);
}

function newMemory(): void {
  memory = new AssistantMemory({
    busy: () => busy,
    logWork: ({ projectId, ...entry }) =>
      appendAssistantLog({ ...entry, at: '2026-01-02T00:00:00.000Z', who: 'work', ...(projectId ? { projectName: projectId } : {}) }),
    entryChanged: (entry) => changed.push(entry),
  });
  stop = memory.start();
}

function use(provider: LlmProviderConfig): void {
  mocks.config = { workspaces: [{ id: 'a', name: 'Alpha now' }], llmProviders: [provider], activeLlmModelId: provider.models[0]!.id };
}

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(path.join(tmpdir(), 'valkade-memory-'));
  openConversationsDbForTests(path.join(dir, 'conversations.sqlite'));
  calls = [];
  changed = [];
  busy = false;
  mocks.subagents = 0;
  mocks.sidecar = 'ready';
  mocks.mainState.pythonProcess = { pid: 1 };
  use(CLOUD);
  answers = {
    '/memory/turn': () => ({ note: '', known: {} }),
    '/memory/process': () => ({ status: 'done' }),
    '/memory/events/drain': () => ({ events: [] }),
  };
  mocks.askClaudeOnce.mockReset();
  mocks.fetch.mockReset().mockImplementation(async (route: string, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    calls.push({ route, body });
    const result = await answers[route]?.(body, init?.signal ?? undefined);
    const { status = 200, ...json } = (result ?? {}) as { status?: number | string };
    // A pass answers with a status of its own.
    return typeof status === 'number'
      ? { ok: status < 400, status, json: async () => json }
      : { ok: true, status: 200, json: async () => ({ ...json, status }) };
  });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  newMemory();
});

afterEach(() => {
  stop();
  endChatStream('main');
  closeConversationsDbForTests();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('what a turn is told', () => {
  const turn = { id: 't1', said: 'Hello', project: { id: 'a', name: 'Alpha' } };

  it('is what Python finds, and after that only what is new', async () => {
    answers['/memory/turn'] = () => ({ note: 'You remember tea.', known: { m1: 'x' } });
    expect(await memory.noteFor(turn, CLOUD)).toBe('You remember tea.');
    expect(callsTo('/memory/turn')[0]).toEqual({ enabled: true, turn_id: 't1', text: 'Hello', project: turn.project, known: {} });
    memory.turnEnded(true);
    await memory.noteFor(turn, CLOUD);
    // Stopped: nobody knows whether the model kept that note.
    memory.turnEnded(false);
    await memory.noteFor(turn, CLOUD);
    memory.turnEnded(true);
    // Another model, or another process, has a context of its own.
    await memory.noteFor(turn, LOCAL);
    memory.turnEnded(true);
    mocks.mainState.pythonProcess = { pid: 2 };
    await memory.noteFor(turn, LOCAL);
    expect(callsTo('/memory/turn').map((b) => b['known'])).toEqual([{}, { m1: 'x' }, {}, {}, {}]);
  });

  it('is said again to Claude Code, which gets its notes with every turn, and to anyone after many turns', async () => {
    answers['/memory/turn'] = () => ({ note: '', known: { m1: 'x' } });
    for (let i = 0; i < 3; i++) {
      await memory.noteFor(turn, CLAUDE);
      memory.turnEnded(true);
    }
    expect(callsTo('/memory/turn').map((b) => b['known'])).toEqual([{}, {}, {}]);
    calls = [];
    for (let i = 0; i < 30; i++) {
      await memory.noteFor(turn, CLOUD);
      memory.turnEnded(true);
    }
    const again = callsTo('/memory/turn').map((b) => Object.keys(b['known'] as object).length === 0);
    expect(again.filter(Boolean)).toHaveLength(2);
  });

  it('is nothing when the memory is slow or broken', async () => {
    vi.useRealTimers();
    answers['/memory/turn'] = (_body, signal) =>
      new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('timed out'))));
    const from = Date.now();
    expect(await memory.noteFor(turn, CLOUD)).toBe('');
    expect(Date.now() - from).toBeLessThan(1000);
    answers['/memory/turn'] = () => ({ status: 500 });
    expect(await memory.noteFor(turn, CLOUD)).toBe('');
    answers['/memory/turn'] = () => ({});
    expect(await memory.noteFor(turn, CLOUD)).toBe('');
  });
});

describe('the pass over what was said', () => {
  it('waits until it is quiet, then goes through the turns with their project, once', async () => {
    say('t1', 'I like tea', 'Noted.', { id: 'a', name: 'Alpha' });
    await vi.advanceTimersByTimeAsync(QUIET - 1000);
    say('t2', 'And dogs', 'Fine.');
    await vi.advanceTimersByTimeAsync(QUIET - 1000);
    expect(passes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(callsTo('/memory/process')[0]!['exchanges']).toEqual([
      { turn_id: 't1', user: 'I like tea', assistant: 'Noted.', at: expect.any(String), project: { id: 'a', name: 'Alpha' } },
      { turn_id: 't2', user: 'And dogs', assistant: 'Fine.', at: expect.any(String), project: {} },
    ]);
    await vi.advanceTimersByTimeAsync(10 * QUIET);
    expect(passes()).toHaveLength(1);
  });

  it('leaves out turns the user did not start', async () => {
    memory.turnStarted({ id: 's1', said: '', project: null });
    memory.turnEnded(true);
    await vi.advanceTimersByTimeAsync(2 * QUIET);
    expect(passes()).toEqual([]);
  });

  it('loses nothing when the app quits, whether before the pass or in the middle of it', async () => {
    say('t1', 'I like tea', 'Noted.');
    stop();
    newMemory();
    let finish!: () => void;
    answers['/memory/process'] = () => new Promise((resolve) => (finish = () => resolve({ status: 'done' })));
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(passes()).toEqual([['t1']]);
    // Quits now: no answer arrives.
    stop();
    newMemory();
    answers['/memory/process'] = () => ({ status: 'done' });
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(passes()).toEqual([['t1'], ['t1']]);
    await vi.advanceTimersByTimeAsync(5 * QUIET);
    expect(passes()).toHaveLength(2);
    finish();
  });

  it('starts with what an earlier run left once Python is up', async () => {
    say('t1', 'I like tea', 'Noted.');
    stop();
    mocks.sidecar = 'starting';
    newMemory();
    await vi.advanceTimersByTimeAsync(3 * QUIET);
    expect(passes()).toEqual([]);
    mocks.sidecar = 'ready';
    mocks.sidecarChanged();
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(passes()).toEqual([['t1']]);
  });

  it('keeps the turns when the model cannot be reached, and gives up on one that only rambles', async () => {
    answers['/memory/process'] = () => ({ status: 502 });
    say('t1', 'I like tea', 'Noted.');
    await vi.advanceTimersByTimeAsync(3 * QUIET);
    expect(passes()).toEqual([['t1']]);
    answers['/memory/process'] = () => ({ status: 'bad-answer' });
    for (let i = 2; i < 5; i++) {
      say(`t${i}`, 'More', 'Yes.');
      await vi.advanceTimersByTimeAsync(3 * QUIET);
    }
    expect(passes().at(-1)).toEqual(['t1', 't2', 't3', 't4']);
    say('t5', 'More', 'Yes.');
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(passes().at(-1)).toEqual(['t5']);
  });

  it('splits a long backlog and finds old turns in the log', async () => {
    for (let i = 0; i < 30; i++) {
      say(`t${i}`, `Said ${i}`, 'x'.repeat(20));
    }
    for (let i = 0; i < 450; i++) {
      appendAssistantLog({ id: `w${i}`, at: '2026-01-03T00:00:00.000Z', who: 'work', text: 'Done.', turnId: '' });
    }
    await vi.advanceTimersByTimeAsync(4 * QUIET);
    expect(passes().map((p) => p.length)).toEqual([12, 12, 6]);
    expect(passes().flat()).toEqual(Array.from({ length: 30 }, (_, i) => `t${i}`));
  });

  it('stays out of the way of a local model, which answers one at a time', async () => {
    use(LOCAL);
    say('t1', 'I like tea', 'Noted.');
    beginChatStream('main', null);
    await vi.advanceTimersByTimeAsync(2 * QUIET_LOCAL);
    expect(passes()).toEqual([]);
    endChatStream('main');
    mocks.subagents = 1;
    await vi.advanceTimersByTimeAsync(QUIET_LOCAL);
    expect(passes()).toEqual([]);
    mocks.subagents = 0;

    // A turn in any window ends a pass that already runs.
    let aborted = 0;
    answers['/memory/process'] = (_body, signal) =>
      new Promise((_resolve, reject) =>
        signal!.addEventListener('abort', () => {
          aborted++;
          reject(new Error('aborted'));
        }),
      );
    await vi.advanceTimersByTimeAsync(QUIET_LOCAL);
    expect(passes()).toEqual([['t1']]);
    beginChatStream('main', null);
    expect(aborted).toBe(1);
    endChatStream('main');
    await vi.advanceTimersByTimeAsync(QUIET_LOCAL);
    memory.turnStarted({ id: 't2', said: 'More', project: null });
    expect(aborted).toBe(2);
    expect(passes()).toHaveLength(2);
  });

  it('waits for the assistant itself with any model', async () => {
    say('t1', 'I like tea', 'Noted.');
    busy = true;
    await vi.advanceTimersByTimeAsync(3 * QUIET);
    expect(passes()).toEqual([]);
    busy = false;
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(passes()).toEqual([['t1']]);
  });

  it('asks Claude Code from here when that answers the turns', async () => {
    use(CLAUDE);
    answers['/memory/prompt'] = () => ({ status: 'ask', system: 'S', user: 'U', memory_ids: ['m1'] });
    answers['/memory/apply'] = () => ({ status: 'done' });
    mocks.askClaudeOnce.mockRejectedValueOnce(new Error('not signed in')).mockResolvedValue('{"changes": []}');
    say('t1', 'I like tea', 'Noted.');
    await vi.advanceTimersByTimeAsync(2 * QUIET);
    expect(callsTo('/memory/apply')).toEqual([]);
    say('t2', 'And dogs', 'Fine.');
    await vi.advanceTimersByTimeAsync(2 * QUIET);
    expect(mocks.askClaudeOnce.mock.calls[1]!.slice(0, 2)).toEqual([expect.objectContaining({ system: 'S', user: 'U' }), CLAUDE]);
    const [applied] = callsTo('/memory/apply');
    expect(applied).toMatchObject({ memory_ids: ['m1'], answer: '{"changes": []}' });
    expect((applied!['exchanges'] as { turn_id: string }[]).map((e) => e.turn_id)).toEqual(['t1', 't2']);
    expect(passes()).toEqual([]);
  });
});

describe('the timeline and the Memory view', () => {
  const event = (over: Record<string, string>) => ({ kind: 'added', id: 'm1', text: 'Likes tea.', turn_id: 't1', project_id: '', ...over });
  const work = () => listAssistantLog(50).filter((e) => e.who === 'work').map((e) => e.text);

  it('says what was saved, and no longer says it once the memory is deleted', async () => {
    answers['/memory/events/drain'] = () => ({ events: [event({}), event({ id: 'm2', kind: 'replaced', text: 'Uses tabs.', project_id: 'a' })] });
    memory.turnEnded(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(work()).toEqual(['Remembered: Likes tea.', 'Updated what I remember: Uses tabs.']);
    expect(listAssistantLog(50)[1]).toMatchObject({ turnId: 't1', projectName: 'a' });

    expect(await memory.edit('m1', 'Likes green tea.')).toEqual({ ok: true });
    expect(work()[0]).toBe('Remembered: Likes green tea.');
    changed = [];
    expect(await memory.remove('m1')).toEqual({ ok: true });
    expect(work()).toEqual(['Remembered something you have since deleted.', 'Updated what I remember: Uses tabs.']);
    expect(changed).toHaveLength(1);
    answers['/memory/events/drain'] = () => ({ events: [event({ id: 'm2', kind: 'removed', text: '' })] });
    memory.turnEnded(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(work().join()).not.toContain('tabs');
    expect(work().at(-1)).toBe('Forgot something I had remembered.');
  });

  it('lists with today’s project names, and passes on why an edit was refused', async () => {
    const stored = { id: 'm1', text: 'Uses tabs.', project_id: 'a', project_name: 'Alpha', turn_id: 't1', at: 'now' };
    answers['/memory'] = () => ({ memories: [stored, { ...stored, id: 'm2', project_id: '' }] });
    expect(await memory.list()).toEqual({
      ok: true,
      on: true,
      items: [
        { id: 'm1', text: 'Uses tabs.', project: { id: 'a', name: 'Alpha now' }, at: 'now', turnId: 't1' },
        { id: 'm2', text: 'Uses tabs.', project: null, at: 'now', turnId: 't1' },
      ],
    });
    answers['/memory/m1/edit'] = () => ({ status: 422, detail: 'Passwords are not kept.' });
    expect(await memory.edit('m1', 'x')).toEqual({ ok: false, error: 'Passwords are not kept.' });
    answers['/memory/m1/edit'] = () => ({ status: 500, detail: 'Traceback' });
    expect(await memory.edit('m1', 'x')).toMatchObject({ ok: false, error: expect.not.stringContaining('Traceback') });
    answers['/memory'] = () => ({ status: 500 });
    expect(await memory.list()).toMatchObject({ ok: false });
  });

  it('off: tells Python so, keeps no turns and runs no pass', async () => {
    say('t1', 'I like tea', 'Noted.');
    expect(memory.setOn(false)).toEqual({ ok: true });
    await memory.noteFor({ id: 't2', said: 'Hello', project: null }, CLOUD);
    expect(callsTo('/memory/turn')[0]).toMatchObject({ enabled: false });
    say('t2', 'I like dogs', 'Noted.');
    await vi.advanceTimersByTimeAsync(5 * QUIET);
    expect(passes()).toEqual([]);
    memory.setOn(true);
    say('t3', 'I like cats', 'Noted.');
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(passes()).toEqual([['t3']]);
  });
});
