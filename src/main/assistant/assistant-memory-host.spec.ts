import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  mainState: {
    assistantWindow: null as unknown,
    pythonProcess: { pid: 1 } as unknown,
    sessionWorkspaceContextSync: new Map(),
  },
  runChatTurn: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { on: vi.fn(), handle: vi.fn() } }));
vi.mock('../state', () => ({ mainState: mocks.mainState }));
vi.mock('../config/load-save', () => ({ loadConfig: async () => mocks.config, loadConfigSync: () => mocks.config }));
vi.mock('../ipc/handlers/chat', () => ({ runChatTurn: mocks.runChatTurn }));
vi.mock('../python/http-client', () => ({ pythonControlFetch: mocks.fetch, pythonLongFetch: mocks.fetch }));
vi.mock('../python/server', () => ({ ensurePythonReady: vi.fn() }));
vi.mock('../python/sidecar-status', () => ({
  getSidecarStartupState: () => 'ready',
  onSidecarStartupStateChange: () => () => undefined,
}));
vi.mock('../workspace/watcher', () => ({
  syncSessionWorkspace: vi.fn(async () => undefined),
  workspaceSyncBody: vi.fn(async () => ({})),
}));
vi.mock('../turn-edits', () => ({ getTurnFileDiff: vi.fn() }));
vi.mock('./approvals', () => ({ answerApproval: vi.fn(), waitingApprovals: () => [] }));

import { closeConversationsDbForTests, listAssistantLog, openConversationsDbForTests } from '../conversations-db';
import { AssistantHost } from './assistant-host';

let dir = '';
let host: AssistantHost;
let detach: () => void;
let memoryTurn: (init: RequestInit) => Promise<unknown>;
let events: unknown[] = [];

/** The notes of every turn sent to a model, once `count` turns came to their end. */
async function notesAfter(count: number): Promise<string[][]> {
  await vi.waitFor(() => expect(mocks.runChatTurn).toHaveBeenCalledTimes(count));
  await vi.waitFor(() => expect(host.currentSnapshot().phase).toBe('idle'));
  return mocks.runChatTurn.mock.calls.map(([request]) => (request as { workspaceNotes: string[] }).workspaceNotes);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'valkade-memory-host-'));
  openConversationsDbForTests(path.join(dir, 'conversations.sqlite'));
  mocks.config = {
    workspaces: [{ id: 'a', name: 'Alpha', path: '/a', createdAt: '2026-01-01T00:00:00Z' }],
    currentWorkspaceId: 'a',
    llmProviders: [],
    activeLlmModelId: '',
  };
  events = [];
  memoryTurn = async () => ({ note: '', known: {} });
  mocks.fetch.mockReset().mockImplementation(async (route: string, init: RequestInit) => {
    const json = route === '/memory/turn' ? await memoryTurn(init) : { events: events.splice(0) };
    return { ok: true, status: 200, json: async () => json };
  });
  mocks.runChatTurn
    .mockReset()
    .mockImplementation(async (request: { conversationId: string }, send: (channel: string, ...args: unknown[]) => void) => {
      send('message-chunk', request.conversationId, 'Sure.');
      send('message-done', request.conversationId, 'completed', []);
    });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  host = new AssistantHost();
  detach = host.start();
});

afterEach(() => {
  detach();
  closeConversationsDbForTests();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('the memory in the assistant’s turns', () => {
  it('goes to the model as a note, and what a turn saved shows in the timeline', async () => {
    memoryTurn = async (init) => {
      const body = JSON.parse(init.body as string) as { text: string; project: { id: string }; known: object };
      expect(body).toMatchObject({ text: 'Hello', project: { id: 'a', name: 'Alpha' } });
      return { note: 'What you remember: likes tea.', known: { m1: 'x' } };
    };
    events = [{ kind: 'added', id: 'm2', text: 'Uses tabs.', turn_id: 't', project_id: 'a' }];
    await host.send('Hello', { spoken: true });
    expect(await notesAfter(1)).toEqual([['What you remember: likes tea.']]);
    await vi.waitFor(() => expect(listAssistantLog(10)).toHaveLength(3));
    expect(listAssistantLog(10).at(-1)).toMatchObject({ who: 'work', text: 'Remembered: Uses tabs.', projectName: 'Alpha' });
  });

  it('never holds a turn up for long, and never fails it', async () => {
    memoryTurn = (init) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('timed out'))));
    const from = Date.now();
    await host.send('Hello', { spoken: true });
    expect(await notesAfter(1)).toEqual([[]]);
    expect(Date.now() - from).toBeLessThan(1500);

    mocks.fetch.mockRejectedValue(new Error('connection refused'));
    await host.send('Still there?', { spoken: true });
    expect(await notesAfter(2)).toEqual([[], []]);
    expect(host.currentSnapshot()).toMatchObject({ error: null, reply: 'Sure.' });
    expect(listAssistantLog(10).every((e) => e.who !== 'work')).toBe(true);
  });
});
