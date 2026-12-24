import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import path = require('path');
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppConfig, AssistantLogEntry, AssistantSnapshot, TurnEditedFile } from '../../shared';

const mocks = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  sidecar: 'ready' as 'starting' | 'ready' | 'failed',
  mainState: {
    assistantWindow: null as unknown,
    mainWindow: null as unknown,
    pythonProcess: { pid: 1 } as unknown,
    activeConversationWorkspaceId: 'main-window-workspace',
    sessionWorkspaceContextSync: new Map(),
  },
  pythonSsePost: vi.fn(),
  pythonControlFetch: vi.fn(),
  finalizeTurnEdits: vi.fn(async (): Promise<unknown[]> => []),
  syncSessionWorkspace: vi.fn(async () => undefined),
  updateConfig: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { on: vi.fn(), handle: vi.fn() } }));
vi.mock('../state', () => ({ mainState: mocks.mainState }));
vi.mock('../config/load-save', () => ({
  loadConfig: async () => mocks.config,
  loadConfigSync: () => mocks.config,
  updateConfig: mocks.updateConfig,
}));
vi.mock('../python/http-client', () => ({
  pythonSsePost: mocks.pythonSsePost,
  pythonControlFetch: mocks.pythonControlFetch,
  pythonLongFetch: vi.fn(),
}));
vi.mock('../python/server', () => ({ ensurePythonReady: vi.fn(async () => undefined), isPythonHealthy: vi.fn() }));
vi.mock('../python/sidecar-status', () => ({ getSidecarStartupState: () => mocks.sidecar,
  onSidecarStartupStateChange: () => () => undefined,
}));
vi.mock('../python/workspace-sync', () => ({ syncRuntimeConfigToPython: vi.fn(async () => undefined) }));
vi.mock('../llama-server-manager', () => ({ getLlamaManagedRuntimeOverrides: vi.fn(() => ({})) }));
vi.mock('../windows/settings-window', () => ({}));
vi.mock('../lm-studio-runtime', () => ({ ensureActiveLmStudioModelLoaded: vi.fn(async () => undefined) }));
vi.mock('../workspace/watcher', () => ({ syncSessionWorkspace: mocks.syncSessionWorkspace }));
vi.mock('../ipc/handlers/conversation-timeline', () => ({ workspacePathForWorkspaceId: () => '/ws' }));
vi.mock('../turn-edits', () => ({ finalizeTurnEdits: mocks.finalizeTurnEdits, getTurnFileDiff: vi.fn() }));

import { ASSISTANT_CONVERSATION_ID } from '../../shared';
import { setClaudeCliSpawnForTests } from '../claude-cli-runner';
import { configureClaudeCliStatusForTests } from '../claude-cli-status';
import { createPinnedClaudeCliProvider } from '../config/defaults';
import {
  closeConversationsDbForTests,
  getAssistantSetting,
  getConversationById,
  listAssistantLog,
  openConversationsDbForTests,
  setAssistantSetting,
  upsertConversation,
} from '../conversations-db';
import { forgetEngineState } from '../engine-handoff';
import { runChatTurn } from '../ipc/handlers/chat';
import { abortChatStream, beginChatStream, endChatStream, rememberWaitingCard } from '../ipc/handlers/chat-stream-state';
import { conversationRenderer, registerConversationRenderer } from '../ipc/handlers/conversation-renderers';
import { setMainWindowPresence } from '../windows/main-window-presence';
import { AssistantHost } from './assistant-host';

const encoder = new TextEncoder();

/** One `/chat/stream` answer the test writes line by line. */
interface FakeStream {
  body: Record<string, unknown>;
  event(payload: unknown): void;
  done(): void;
  drop(): void;
}

let streams: FakeStream[] = [];
/** Routes and parsed bodies of the control calls. */
let calls: { route: string; body: Record<string, unknown> }[] = [];
/** Whether Python says it kept the checkpoint. */
let keepsCheckpoint = true;
let sent: { channel: string; payload: unknown }[] = [];
let dir = '';
let host: AssistantHost;
let detach: () => void;

const callsTo = (route: string) => calls.filter((c) => c.route === route).map((c) => c.body);
const snapshots = () => sent.filter((s) => s.channel === 'assistant-changed').map((s) => s.payload as AssistantSnapshot);
const messages = () => getConversationById(ASSISTANT_CONVERSATION_ID)!.messages;
const log = (): AssistantLogEntry[] => listAssistantLog(100);

async function nextStream(count: number): Promise<FakeStream> {
  await vi.waitFor(() => expect(streams).toHaveLength(count));
  return streams[count - 1]!;
}

async function say(text: string): Promise<FakeStream> {
  const count = streams.length + 1;
  expect(await host.send(text, { spoken: false })).toEqual({ ok: true });
  return nextStream(count);
}

async function reply(stream: FakeStream, text: string): Promise<void> {
  stream.event({ type: 'chunk', delta: text });
  stream.done();
  await vi.waitFor(() => expect(host.currentSnapshot().phase).toBe('idle'));
}

function conversation(id: string, title: string): void {
  const at = '2026-01-01T00:00:00.000Z';
  upsertConversation({ id, title, createdAt: at, updatedAt: at, messages: [], workspaceId: 'a', themeId: '', customTitle: false });
}

const card = (requestId: string) => ({
  channel: 'message-accept-command',
  payload: { version: 1, requestId, kind: 'deferred_tool', title: 'Run it', commandText: 'npm test' },
});

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'valkade-assistant-'));
  openConversationsDbForTests(path.join(dir, 'conversations.sqlite'));
  forgetEngineState(ASSISTANT_CONVERSATION_ID);
  streams = [];
  calls = [];
  sent = [];
  keepsCheckpoint = true;
  mocks.sidecar = 'ready';
  mocks.config = {
    workspaces: [
      { id: 'a', name: 'Alpha', path: '/a', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'b', name: 'Beta', path: '/b', createdAt: '2026-02-01T00:00:00Z' },
    ],
    currentWorkspaceId: 'a',
    llmProviders: [],
    activeLlmModelId: '',
  } as unknown as AppConfig as unknown as Record<string, unknown>;
  mocks.mainState.pythonProcess = { pid: 1 };
  mocks.mainState.assistantWindow = {
    isDestroyed: () => false,
    webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) },
  };
  mocks.syncSessionWorkspace.mockReset().mockResolvedValue(undefined);
  mocks.finalizeTurnEdits.mockReset().mockResolvedValue([]);
  mocks.pythonControlFetch.mockReset().mockImplementation(async (route: string, init?: { body?: string }) => {
    calls.push({ route, body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
    return { ok: true, json: async () => ({ ok: true, kept_checkpoint: keepsCheckpoint }) };
  });
  mocks.pythonSsePost
    .mockReset()
    .mockImplementation(async (_route: string, body: Record<string, unknown>, signal: AbortSignal) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
      signal.addEventListener('abort', () => controller.error(new Error('aborted')));
      const write = (data: string) => controller.enqueue(encoder.encode(`data: ${data}\n\n`));
      streams.push({
        body,
        event: (payload) => write(JSON.stringify(payload)),
        done: () => {
          write('[DONE]');
          controller.close();
        },
        drop: () => controller.close(),
      });
      return { ok: true, status: 200, body: stream };
    });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  setMainWindowPresence('open');
  host = new AssistantHost();
  detach = host.start();
});

afterEach(async () => {
  await host.stop();
  detach();
  mocks.mainState.assistantWindow = null;
  closeConversationsDbForTests();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('AssistantHost turns', () => {
  it('saves what was said at once and the reply at the end, with nothing but main involved', async () => {
    mocks.mainState.assistantWindow = null;
    const stream = await say('  Hello  ');
    expect(messages()).toMatchObject([{ role: 'user', text: 'Hello' }]);
    expect(stream.body).toMatchObject({
      session_id: ASSISTANT_CONVERSATION_ID,
      message: 'Hello',
      composer_mode: 'agent',
      apply_mode: true,
      auto_apply_mode: false,
      speech_enabled: false,
    });
    await reply(stream, 'Hi there');
    expect(messages()).toMatchObject([
      { role: 'user', text: 'Hello' },
      { role: 'assistant', text: 'Hi there' },
    ]);
    expect(messages()[1]).not.toHaveProperty('endedEarly');
    expect(log().map((e) => [e.who, e.text, e.projectName])).toEqual([
      ['you', 'Hello', 'Alpha'],
      ['assistant', 'Hi there', 'Alpha'],
    ]);
    expect(getConversationById(ASSISTANT_CONVERSATION_ID)?.workspaceId).toBeNull();
  });

  it('pushes the turn as it goes, coalesced, and always its end', async () => {
    const stream = await say('Hello');
    const before = snapshots().length;
    for (let i = 0; i < 50; i++) {
      stream.event({ type: 'chunk', delta: 'x' });
    }
    await vi.waitFor(() => expect(snapshots().at(-1)).toMatchObject({ phase: 'replying', reply: 'x'.repeat(50) }));
    expect(snapshots().length - before).toBeLessThan(5);
    stream.done();
    await vi.waitFor(() => expect(snapshots().at(-1)).toMatchObject({ phase: 'idle', reply: 'x'.repeat(50) }));
    const revisions = snapshots().map((s) => s.revision);
    expect(revisions).toEqual([...revisions].sort((x, y) => x - y));
  });

  it('keeps the partial reply of a stopped turn', async () => {
    const stream = await say('Hello');
    stream.event({ type: 'chunk', delta: 'Half' });
    await vi.waitFor(() => expect(host.currentSnapshot().reply).toBe('Half'));
    expect(await host.stop()).toEqual({ ok: true });
    expect(messages()[1]).toMatchObject({ role: 'assistant', text: 'Half', endedEarly: 'stopped' });
    expect(host.currentSnapshot()).toMatchObject({ phase: 'idle', reply: 'Half', error: null });
    expect(callsTo('/chat/abort')).toEqual([{ session_id: ASSISTANT_CONVERSATION_ID }]);
  });

  it('interrupts the running turn with a new message, in order, with the edits it made', async () => {
    const edited: TurnEditedFile = { relativePath: 'a.ts', op: 'modify', additions: 1, deletions: 0, status: 'kept' };
    mocks.finalizeTurnEdits.mockResolvedValueOnce([edited]);
    const first = await say('One');
    first.event({ type: 'chunk', delta: 'Partial' });
    await vi.waitFor(() => expect(host.currentSnapshot().reply).toBe('Partial'));
    const second = await say('Two');
    expect(host.currentSnapshot()).toMatchObject({ phase: 'thinking', lastYou: 'Two', reply: '' });
    await reply(second, 'Second');
    expect(messages()).toMatchObject([
      { role: 'user', text: 'One' },
      { role: 'assistant', text: 'Partial', endedEarly: 'interrupted', editedFiles: [edited] },
      { role: 'user', text: 'Two' },
      { role: 'assistant', text: 'Second' },
    ]);
    expect(log().map((e) => e.text)).toEqual(['One', 'Partial', 'Two', 'Second']);
    expect(log()[1]?.shown).toMatchObject([{ kind: 'edits', files: [{ relativePath: 'a.ts' }] }]);
  });

  it('says why a turn failed and keeps what it wrote, also when the backend just goes away', async () => {
    const failed = await say('One');
    failed.event({ type: 'chunk', delta: 'Partial' });
    failed.event({ type: 'status', status: { id: 'fatal', label: 'Failed', detail: 'No model', state: 'error', source: 'agent' } });
    failed.event({ type: 'chunk', delta: 'Error: no model' });
    failed.done();
    await vi.waitFor(() => expect(host.currentSnapshot()).toMatchObject({ phase: 'idle', error: 'That didn’t work. Failed: No model', reply: 'Partial' }));
    expect(messages()[1]).toMatchObject({ text: 'Partial', endedEarly: 'error' });

    const dropped = await say('Two');
    expect(host.currentSnapshot().error).toBeNull();
    dropped.drop();
    await vi.waitFor(() => expect(host.currentSnapshot().error).toMatch(/stopped before it finished/));
    expect(messages()).toHaveLength(4);
  });

  it('refuses empty text and a backend that is not there', async () => {
    expect(await host.send('  \n', { spoken: false })).toMatchObject({ ok: false });
    mocks.sidecar = 'starting';
    expect(host.currentSnapshot().phase).toBe('starting');
    expect(await host.send('Hi', { spoken: false })).toMatchObject({ ok: false, error: expect.stringContaining('starting') });
    mocks.sidecar = 'failed';
    expect(host.currentSnapshot().phase).toBe('offline');
    expect(await host.send('Hi', { spoken: false })).toMatchObject({ ok: false, error: expect.stringContaining('not running') });
    expect(log()).toEqual([]);
  });

  it('runs the turn that takes in sub-agent results, once nothing else runs', async () => {
    const stream = await say('Spawn one');
    conversationRenderer(ASSISTANT_CONVERSATION_ID)('subagent-results-ready', {
      parentConversationId: ASSISTANT_CONVERSATION_ID,
      names: ['Scout'],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(streams).toHaveLength(1);
    stream.event({ type: 'chunk', delta: 'Started' });
    stream.done();
    const followUp = await nextStream(2);
    expect(followUp.body).toMatchObject({ continue_with_subagent_results: true });
    expect(messages()[2]).toMatchObject({ role: 'user', subagentResults: ['Scout'] });
    await reply(followUp, 'Scout says yes');
    // The user said nothing, so the log does not say they did.
    expect(log().map((e) => [e.who, e.text])).toEqual([
      ['you', 'Spawn one'],
      ['assistant', 'Started'],
      ['assistant', 'Scout says yes'],
    ]);
    expect(host.currentSnapshot().lastYou).toBe('Spawn one');
  });
});

describe('AssistantHost across restarts', () => {
  function restart(): void {
    mocks.mainState.pythonProcess = { pid: Math.random() };
    detach();
    host = new AssistantHost();
    detach = host.start();
  }

  it('is where it was left, and gives a new backend the past once', async () => {
    const long = `Answer. ${'y'.repeat(200)}`;
    await reply(await say('One'), long);
    expect(callsTo('/load')).toEqual([]);
    restart();
    expect(host.currentSnapshot()).toMatchObject({ lastYou: 'One', reply: long, shown: [{ kind: 'reply', markdown: long }] });
    await reply(await say('Two'), 'B');
    await reply(await say('Three'), 'C');
    expect(callsTo('/load')).toEqual([
      {
        session_id: ASSISTANT_CONVERSATION_ID,
        messages: [
          { role: 'user', message: 'One' },
          { role: 'assistant', content: long },
        ],
        keep_matching_checkpoint: true,
        turn_follows: true,
      },
    ]);
  });

  it('closes a turn the app died in, and saves one it quits in', async () => {
    const stream = await say('One');
    stream.event({ type: 'chunk', delta: 'Half' });
    await vi.waitFor(() => expect(host.currentSnapshot().reply).toBe('Half'));
    const dying = host;
    restart();
    expect(host.currentSnapshot()).toMatchObject({ phase: 'idle', error: expect.stringContaining('closed before') });
    expect(messages()[1]).toMatchObject({ role: 'assistant', endedEarly: 'error' });

    dying.saveBeforeQuit();
    expect(messages()[1]).toMatchObject({ role: 'assistant', text: 'Half', endedEarly: 'stopped' });
    await abortChatStream(ASSISTANT_CONVERSATION_ID);
  });

  it('sends only the newest messages when Python kept no checkpoint, and keeps the log whole', async () => {
    await reply(await say('First'), 'x'.repeat(60_000));
    await reply(await say('Second'), 'y'.repeat(60_000));
    restart();
    keepsCheckpoint = false;
    await reply(await say('Third'), 'ok');
    const loads = callsTo('/load').map((b) => (b['messages'] as { message?: string }[]).map((m) => m.message ?? '…'));
    expect(loads).toEqual([
      ['First', '…', 'Second', '…'],
      ['Second', '…'],
    ]);
    // What is kept is what Python has, so its next checkpoint can match.
    expect(messages().filter((m) => m.role === 'user').map((m) => (m as { text: string }).text)).toEqual(['Second', 'Third']);
    expect(log().map((e) => e.text.length)).toEqual([5, 60_000, 6, 60_000, 5, 2]);
  });

  it('sends the whole kept part while the checkpoint still covers it', async () => {
    await reply(await say('First'), 'x'.repeat(120_000));
    restart();
    await reply(await say('Second'), 'ok');
    expect(callsTo('/load')).toHaveLength(1);
    expect(messages()).toHaveLength(4);
  });
});

describe('AssistantHost across model providers', () => {
  /** What the fake Claude Code read as the user's message, per run. */
  let read: string[] = [];

  beforeEach(() => {
    read = [];
    const claude = createPinnedClaudeCliProvider();
    claude.models[0]!.id = 'claude';
    claude.claudeCli = { ...claude.claudeCli!, captureTurnDiffs: false, bridgeWorkspaceTools: false, interactiveTerminal: 'off' };
    mocks.config['llmProviders'] = [claude, { id: 'o', provider: 'openai', models: [{ id: 'gpt', model: 'gpt' }] }];
    configureClaudeCliStatusForTests({ resolveExe: async () => '/bin/claude' });
    setClaudeCliSpawnForTests((() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      child.stdin.once('data', (line: Buffer) => {
        const { message } = JSON.parse(line.toString('utf-8')) as { message: { content: string | { text: string }[] } };
        read.push(typeof message.content === 'string' ? message.content : message.content.map((b) => b.text).join('\n'));
        for (const msg of [
          { type: 'system', subtype: 'init', session_id: 'sid' },
          { type: 'stream_event', event: { type: 'message_start', message: {} } },
          { type: 'result', subtype: 'success', result: 'Claude says', session_id: 'sid' },
        ]) {
          child.stdout.write(`${JSON.stringify(msg)}\n`);
        }
      });
      child.stdin.on('end', () => {
        child.stdout.end();
        setImmediate(() => child.emit('close', 0));
      });
      return child;
    }) as never);
  });

  afterEach(() => {
    setClaudeCliSpawnForTests(null);
    configureClaudeCliStatusForTests({});
  });

  async function askClaude(text: string): Promise<void> {
    mocks.config['activeLlmModelId'] = 'claude';
    await host.send(text, { spoken: false });
    await vi.waitFor(() => expect(host.currentSnapshot()).toMatchObject({ phase: 'idle', reply: 'Claude says' }));
    mocks.config['activeLlmModelId'] = 'gpt';
  }

  it('gives each what the other was told, without a restart', async () => {
    mocks.config['activeLlmModelId'] = 'gpt';
    await reply(await say('One'), 'A');
    await askClaude('Two');
    expect(read[0]).toMatch(/One[\s\S]*A[\s\S]*Two$/);
    await reply(await say('Three'), 'C');
    expect(callsTo('/load').at(-1)).toMatchObject({
      messages: [{ message: 'One' }, { content: 'A' }, { message: 'Two' }, { content: 'Claude says' }],
    });
    await askClaude('Four');
    expect(read[1]).toMatch(/Three[\s\S]*C[\s\S]*Four$/);
    expect(read[1]).not.toContain('One');
  });

  it('says that a running Claude Code turn keeps asking, or not, as it started', async () => {
    mocks.config['activeLlmModelId'] = 'claude';
    expect(await host.setAutoRun(true)).toEqual({ ok: true });
    await host.send('One', { spoken: false });
    expect(await host.setAutoRun(false)).toMatchObject({ ok: false, error: expect.stringContaining('next message') });
    expect(host.currentSnapshot().autoRun).toBe(false);
    await vi.waitFor(() => expect(host.currentSnapshot().phase).toBe('idle'));
  });
});

describe('AssistantHost projects', () => {
  it('starts in the open workspace, stays there, and tells the model when the user moves it', async () => {
    expect(host.currentSnapshot().project).toEqual({ id: 'a', name: 'Alpha' });
    await reply(await say('One'), 'A');
    mocks.config['currentWorkspaceId'] = 'b';
    expect(host.currentSnapshot().project?.id).toBe('a');
    expect(host.setProject('b')).toEqual({ ok: true });
    const stream = await say('Two');
    expect(mocks.syncSessionWorkspace.mock.calls).toEqual([
      [ASSISTANT_CONVERSATION_ID, 'a'],
      [ASSISTANT_CONVERSATION_ID, 'b'],
    ]);
    expect(stream.body['workspace_notes']).toEqual([expect.stringContaining('"Beta" (/b)')]);
    expect(mocks.mainState.activeConversationWorkspaceId).toBe('main-window-workspace');
    await reply(stream, 'B');
    expect((await say('Three')).body).not.toHaveProperty('workspace_notes');
  });

  it('asks before commands unless Auto Run is on, which holds for a running turn and after a restart', async () => {
    const first = await say('One');
    expect(first.body['auto_apply_mode']).toBe(false);
    expect(await host.setAutoRun(true)).toEqual({ ok: true });
    expect(callsTo('/session/auto-apply')).toEqual([{ session_id: ASSISTANT_CONVERSATION_ID, auto_apply_mode: true }]);
    expect(host.currentSnapshot().autoRun).toBe(true);
    await reply(first, 'Done.');
    expect(new AssistantHost().currentSnapshot().autoRun).toBe(true);
    expect((await say('Two')).body['auto_apply_mode']).toBe(true);
    mocks.sidecar = 'failed';
    expect(await host.setAutoRun(false)).toEqual({ ok: true });
    expect(host.currentSnapshot().autoRun).toBe(false);
  });

  it('falls back when its project was removed, and can work in none', async () => {
    setAssistantSetting('project', 'gone');
    expect(host.currentSnapshot().project?.id).toBe('a');
    expect(host.setProject('gone')).toMatchObject({ ok: false });
    expect(host.setProject(null)).toEqual({ ok: true });
    expect(host.currentSnapshot().project).toBeNull();
    expect(getAssistantSetting('project')).toBe('');
  });

  it('does not run a turn in the wrong project when the switch fails', async () => {
    mocks.syncSessionWorkspace.mockRejectedValueOnce(new Error('404'));
    await host.send('One', { spoken: false });
    await vi.waitFor(() => expect(host.currentSnapshot().error).toBe('ValkAde could not open the project "Alpha".'));
    expect(streams).toEqual([]);
  });
});

describe('AssistantHost approvals and background work', () => {
  it("always asks its own, and another conversation's only while the main window is away", async () => {
    conversation('other', 'Fix the build');
    const send = vi.fn();
    registerConversationRenderer('other', send);
    const controller = beginChatStream('other', 'a', 'turn-x');
    rememberWaitingCard('other', card('theirs'));
    expect(host.currentSnapshot()).toMatchObject({ phase: 'idle', approval: null, approvalCount: 0, otherAgents: 1 });

    const stream = await say('Run the tests');
    stream.event({ type: 'accept_command', acceptCommand: card('mine').payload });
    await vi.waitFor(() => expect(host.currentSnapshot().phase).toBe('waiting'));
    expect(host.currentSnapshot()).toMatchObject({ approval: { requestId: 'mine', kind: 'command' }, approvalCount: 1 });

    setMainWindowPresence('finishing');
    expect(host.currentSnapshot()).toMatchObject({
      approval: { requestId: 'theirs', conversationId: 'other', fromTitle: 'Fix the build' },
      approvalCount: 2,
      mainWindow: 'finishing',
    });

    expect(await host.answer({ conversationId: 'other', requestId: 'theirs', kind: 'command', action: 'confirm' })).toEqual({ ok: true });
    expect(callsTo('/chat/agent-continue').at(-1)).toMatchObject({
      session_id: 'other',
      accept_command_action: 'confirm',
      accept_command_request_id: 'theirs',
    });
    expect(send).toHaveBeenCalledWith('hitl-answered-elsewhere', 'other', 'theirs', 'confirm');
    expect(host.currentSnapshot()).toMatchObject({ approval: { requestId: 'mine' }, approvalCount: 1 });
    // Answered twice (a click and a word): the second finds nothing.
    expect(await host.answer({ conversationId: 'other', requestId: 'theirs', kind: 'command', action: 'cancel' })).toMatchObject({ ok: false });
    expect(await host.answer({ conversationId: ASSISTANT_CONVERSATION_ID, requestId: 'mine', kind: 'plan', action: 'confirm' })).toMatchObject({ ok: false });
    expect(await host.answer({ conversationId: ASSISTANT_CONVERSATION_ID, requestId: 'mine', kind: 'command', action: 'confirm_session' })).toEqual({ ok: true });
    await reply(stream, 'Passed');
    endChatStream('other', controller);
  });

  it("asks a sub-agent's question, answers the sub-agent, and logs when it ends", async () => {
    const relay = conversationRenderer(ASSISTANT_CONVERSATION_ID);
    const child = 'child-1';
    relay('subagent-started', { meta: { id: child, title: 'Scout', parentTurnId: 't1' }, task: 'look', userMessageId: 'u' });
    relay('message-accept-command', ASSISTANT_CONVERSATION_ID, {
      ...card('sub').payload,
      subagent: { conversationId: child, name: 'Scout' },
    });
    expect(host.currentSnapshot()).toMatchObject({ phase: 'waiting', approval: { requestId: 'sub' } });
    await host.answer({ conversationId: ASSISTANT_CONVERSATION_ID, requestId: 'sub', kind: 'command', action: 'cancel' });
    expect(callsTo('/chat/agent-continue').at(-1)).toMatchObject({ session_id: child, accept_command_action: 'cancel' });
    expect(host.currentSnapshot().approvalCount).toBe(0);
    relay('message-done', child, 'completed', [], 'u');
    expect(log()).toMatchObject([{ who: 'work', text: 'Sub-agent "Scout" finished.', turnId: 't1' }]);
    expect(sent.filter((s) => s.channel === 'assistant-log-entry')).toHaveLength(1);
  });

  it("logs another conversation's turn only when the main window did not show it end", async () => {
    conversation('other', 'Fix the build');
    const run = async (id: string): Promise<void> => {
      const count = streams.length + 1;
      const running = runChatTurn(
        {
          conversationId: 'other',
          message: 'go',
          applyMode: true,
          autoApplyMode: false,
          workspaceId: 'b',
          composerMode: 'agent',
          speechEnabled: false,
          ttsProvider: 'kokoro',
          userMessageId: id,
          adminElevationGranted: false,
          workspaceNotes: [],
          continueWithSubagentResults: false,
          turnSettings: {},
        },
        registerConversationRenderer('other', vi.fn()),
      );
      (await nextStream(count)).done();
      await running;
    };
    await run('t1');
    expect(log()).toEqual([]);
    setMainWindowPresence('finishing');
    await run('t2');
    expect(log()).toMatchObject([{ who: 'work', text: '"Fix the build" finished.', projectName: 'Alpha' }]);
  });
});
