import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  loads: [] as unknown[],
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(channel, handler) },
}));
vi.mock('../assert-trusted-renderer', () => ({ assertTrustedMainRenderer: vi.fn() }));
vi.mock('../../config/load-save', () => ({ loadConfigSync: () => ({ workspaces: [] }) }));
vi.mock('../../claude-cli-runner', () => ({ clearClaudeCliConversationState: vi.fn() }));
vi.mock('../../main-window-view', () => ({ noteMainWindowConversationsChanged: vi.fn() }));
vi.mock('../../python/server', () => ({ ensurePythonReady: vi.fn(async () => undefined) }));
vi.mock('../../state', () => ({ mainState: {} }));
vi.mock('../../python/http-client', () => ({
  pythonControlFetch: async (route: string, init: { body: string }) => {
    if (route === '/load') {
      mocks.loads.push(JSON.parse(init.body));
    }
    return { ok: true, json: async () => ({ ok: true }) };
  },
}));

import type { ConversationFileMessage } from '../../../shared';
import {
  closeConversationsDbForTests,
  openConversationsDbForTests,
  setClaudeCliCoverage,
  setClaudeCliSessionId,
  upsertConversation,
} from '../../conversations-db';
import { catchUpPython, claudeCliHandoff, notePythonHas, noteTurnStarted } from '../../engine-handoff';
import { registerConversationTimelineIpc } from './conversation-timeline';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'valkade-timeline-'));
  openConversationsDbForTests(path.join(dir, 'conversations.sqlite'));
  registerConversationTimelineIpc();
});

afterEach(() => {
  closeConversationsDbForTests();
  rmSync(dir, { recursive: true, force: true });
});

it('leaves neither engine with turns that were rewound', async () => {
  const messages: ConversationFileMessage[] = ['one', 'two', 'three'].flatMap((text) => [
    { role: 'user' as const, id: `id-${text}`, text },
    { role: 'assistant' as const, text: `${text} answered` },
  ]);
  const at = '2026-01-01T00:00:00.000Z';
  upsertConversation({ id: 'c', title: 'C', createdAt: at, updatedAt: at, messages, workspaceId: null, themeId: '', customTitle: false });
  noteTurnStarted('c', 'id-three');
  notePythonHas('c', 'id-three');
  setClaudeCliSessionId('c', 'session');
  setClaudeCliCoverage('c', 'id-three');

  const restore = mocks.handlers.get('restore-conversation-timeline')!;
  expect(await restore({}, { conversationId: 'c', userMessageId: 'id-two' })).toMatchObject({ ok: true });
  expect(mocks.loads).toEqual([
    { session_id: 'c', messages: [{ role: 'user', message: 'one' }, { role: 'assistant', content: 'one answered' }] },
  ]);

  const { previous } = noteTurnStarted('c', 'id-four');
  const signal = new AbortController().signal;
  expect(await catchUpPython('c', 'id-four', previous, signal)).toBe(true);
  expect(mocks.loads).toHaveLength(1);
  const handoff = await claudeCliHandoff('c', 'id-four', previous, signal);
  expect(handoff?.record).toContain('one answered');
  expect(handoff?.record).not.toContain('two');
});
