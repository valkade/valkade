import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  trusted: true,
  host: {
    start: vi.fn(),
    saveBeforeQuit: vi.fn(),
    currentSnapshot: vi.fn(() => ({ revision: 1 })),
    log: vi.fn(() => []),
    send: vi.fn(async () => ({ ok: true })),
    stop: vi.fn(async () => ({ ok: true })),
    setProject: vi.fn(() => ({ ok: true })),
    setAutoRun: vi.fn(async () => ({ ok: true })),
    answer: vi.fn(async () => ({ ok: true })),
    editDiff: vi.fn(() => 'diff'),
    agent: vi.fn(async () => ({ writing: '' })),
    stopAgent: vi.fn(async () => ({ ok: true })),
    agentDiff: vi.fn(async () => 'agent diff'),
    memory: {
      list: vi.fn(async () => ({ ok: true, on: true, items: [] })),
      edit: vi.fn(async () => ({ ok: true })),
      remove: vi.fn(async () => ({ ok: true })),
      setOn: vi.fn(() => ({ ok: true })),
    },
  },
}));

vi.mock('electron', () => ({
  app: { on: vi.fn() },
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(channel, handler) },
}));
vi.mock('../../assistant/assistant-host', () => ({
  AssistantHost: class {
    constructor() {
      return mocks.host;
    }
  },
}));
vi.mock('../assert-trusted-renderer', () => ({
  assertAssistantRenderer: () => {
    if (!mocks.trusted) {
      throw new Error('Untrusted IPC sender');
    }
  },
}));

import { parseApprovalAnswer, registerAssistantIpc } from './assistant';

const call = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!({}, ...args);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.trusted = true;
  registerAssistantIpc();
});

describe('assistant IPC', () => {
  it('answers the assistant window only', async () => {
    mocks.trusted = false;
    expect(call('assistant-snapshot')).toBeNull();
    expect(call('assistant-log', 10)).toEqual([]);
    expect(await call('assistant-send', 'hi', { spoken: true })).toMatchObject({ ok: false });
    expect(await call('assistant-stop')).toMatchObject({ ok: false });
    expect(call('assistant-set-project', 'a')).toMatchObject({ ok: false });
    expect(await call('assistant-answer', { conversationId: 'c', requestId: 'r', kind: 'plan', action: 'confirm' })).toMatchObject({ ok: false });
    expect(call('assistant-edit-diff', 't', 'a.ts')).toBe('');
    expect(await call('assistant-agent', 'a1')).toBeNull();
    expect(await call('assistant-agent-stop', 'a1')).toMatchObject({ ok: false });
    expect(await call('assistant-agent-diff', 'a1', 'a.ts')).toBe('');
    expect(await call('assistant-memories')).toMatchObject({ ok: false });
    expect(await call('assistant-memory-edit', 'm', 'x')).toMatchObject({ ok: false });
    expect(await call('assistant-memory-remove', 'm')).toMatchObject({ ok: false });
    expect(call('assistant-memory-on', false)).toMatchObject({ ok: false });
    const { memory, ...host } = mocks.host;
    for (const [name, fn] of [...Object.entries(host), ...Object.entries(memory)]) {
      if (name !== 'start') {
        expect(fn).not.toHaveBeenCalled();
      }
    }
  });

  it('checks and bounds what it is given', async () => {
    call('assistant-log', 5000, 'e1');
    expect(mocks.host.log).toHaveBeenCalledWith(200, 'e1');
    expect(call('assistant-log', 'all')).toEqual([]);
    expect(await call('assistant-send', 'x'.repeat(32_001), {})).toMatchObject({ ok: false });
    expect(await call('assistant-send', { text: 'hi' }, {})).toMatchObject({ ok: false });
    expect(mocks.host.send).not.toHaveBeenCalled();
    await call('assistant-send', 'hi', null);
    expect(mocks.host.send).toHaveBeenCalledWith('hi', { spoken: false });
    expect(call('assistant-set-project', 7)).toMatchObject({ ok: false });
    call('assistant-set-project', null);
    expect(mocks.host.setProject).toHaveBeenCalledWith(null);
    expect(await call('assistant-auto-run', 'true')).toMatchObject({ ok: false });
    mocks.trusted = false;
    expect(await call('assistant-auto-run', true)).toMatchObject({ ok: false });
    expect(mocks.host.setAutoRun).not.toHaveBeenCalled();
  });

  it('bounds what it is asked about an agent', async () => {
    expect(await call('assistant-agent', 'a1')).toEqual({ writing: '' });
    expect(await call('assistant-agent-stop', 'a1')).toEqual({ ok: true });
    expect(await call('assistant-agent-diff', 'a1', 'src/a.ts')).toBe('agent diff');
    expect(mocks.host.agentDiff).toHaveBeenCalledWith('a1', 'src/a.ts');
    for (const id of [7, '', 'x'.repeat(201), { id: 'a1' }]) {
      expect(await call('assistant-agent', id)).toBeNull();
      expect(await call('assistant-agent-stop', id)).toMatchObject({ ok: false });
      expect(await call('assistant-agent-diff', id, 'a.ts')).toBe('');
    }
    expect(await call('assistant-agent-diff', 'a1', 'x'.repeat(4097))).toBe('');
    for (const fn of [mocks.host.agent, mocks.host.stopAgent, mocks.host.agentDiff]) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it('bounds what it is told about a memory', async () => {
    await call('assistant-memory-edit', 'm1', 'Likes tea.');
    expect(mocks.host.memory.edit).toHaveBeenCalledWith('m1', 'Likes tea.');
    for (const args of [['m1', ' '], ['m1', 'x'.repeat(601)], ['', 'x'], [7, 'x']]) {
      expect(await call('assistant-memory-edit', ...args)).toMatchObject({ ok: false });
    }
    expect(await call('assistant-memory-remove', null)).toMatchObject({ ok: false });
    expect(call('assistant-memory-on', 'yes')).toMatchObject({ ok: false });
    expect(mocks.host.memory.edit).toHaveBeenCalledTimes(1);
    expect(mocks.host.memory.remove).not.toHaveBeenCalled();
    expect(mocks.host.memory.setOn).not.toHaveBeenCalled();
  });

  it('accepts only answers that fit a card', () => {
    const base = { conversationId: 'c', requestId: 'r' };
    expect(parseApprovalAnswer({ ...base, kind: 'command', action: 'confirm_session', extra: 1 })).toEqual({ ...base, kind: 'command', action: 'confirm_session' });
    expect(parseApprovalAnswer({ ...base, kind: 'delete', action: 'confirm_session' })).toBeNull();
    expect(parseApprovalAnswer({ ...base, requestId: '', kind: 'plan', action: 'confirm' })).toBeNull();
    expect(
      parseApprovalAnswer({ ...base, kind: 'question', action: 'submit', answers: [{ questionId: 'q', optionIds: ['a', 3], otherText: 'b' }] }),
    ).toEqual({ ...base, kind: 'question', action: 'submit', answers: [{ questionId: 'q', optionIds: ['a'], otherText: 'b' }] });
    expect(parseApprovalAnswer({ ...base, kind: 'question', action: 'submit', answers: [{}] })).toBeNull();
    expect(parseApprovalAnswer(null)).toBeNull();
  });
});
