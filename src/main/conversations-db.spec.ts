import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import DatabaseConstructor = require('better-sqlite3');
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ASSISTANT_CONVERSATION_ID, type AssistantLogEntry, type ConversationFile } from '../shared';
import {
  appendAssistantLog,
  closeConversationsDbForTests,
  createSubagentConversation,
  deleteClaudeCliSessionId,
  getClaudeCliCoverage,
  getClaudeCliSessionId,
  getConversationById,
  getConversationMetas,
  getRecentConversationSummaries,
  lastAssistantLogEntry,
  listAssistantLog,
  openConversationsDbForTests,
  setClaudeCliCoverage,
  setClaudeCliSessionId,
  upsertConversation,
} from './conversations-db';

function conversation(id: string, extra: Partial<ConversationFile> = {}): ConversationFile {
  const at = '2026-01-01T00:00:00.000Z';
  return { id, title: id, createdAt: at, updatedAt: at, messages: [], workspaceId: null, themeId: '', customTitle: false, ...extra };
}

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'valkade-db-'));
  openConversationsDbForTests(path.join(dir, 'conversations.sqlite'));
});

afterEach(() => {
  closeConversationsDbForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("the assistant's conversation", () => {
  it('is in no list of the main window, nor are its sub-agents', () => {
    upsertConversation(conversation(ASSISTANT_CONVERSATION_ID));
    upsertConversation(conversation('plain'));
    createSubagentConversation(conversation('plain-child', { parentConversationId: 'plain' }));
    createSubagentConversation(conversation('assistant-child', { parentConversationId: ASSISTANT_CONVERSATION_ID }));
    expect(getConversationMetas(null).map((c) => c.id).sort()).toEqual(['plain', 'plain-child']);
    expect(getRecentConversationSummaries(10).map((c) => c.id)).toEqual(['plain']);
    expect(getConversationById('assistant-child')?.parentConversationId).toBe(ASSISTANT_CONVERSATION_ID);
  });
});

describe('Claude Code sessions', () => {
  it('keeps what a session knows with it, and opens a database from before that was kept', () => {
    closeConversationsDbForTests();
    const file = path.join(dir, 'old.sqlite');
    const old = new DatabaseConstructor(file);
    old.exec('CREATE TABLE claude_cli_sessions (conversation_id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL, updated_at TEXT NOT NULL)');
    old.exec("INSERT INTO claude_cli_sessions VALUES ('c', 'session', '2026-01-01')");
    old.close();
    openConversationsDbForTests(file);
    expect([getClaudeCliSessionId('c'), getClaudeCliCoverage('c')]).toEqual(['session', null]);
    setClaudeCliCoverage('c', 'u1');
    setClaudeCliSessionId('c', 'session');
    expect(getClaudeCliCoverage('c')).toBe('u1');
    deleteClaudeCliSessionId('c');
    setClaudeCliSessionId('c', 'another');
    expect(getClaudeCliCoverage('c')).toBeNull();
  });
});

describe('the assistant log', () => {
  const entry = (n: number, extra: Partial<AssistantLogEntry> = {}): AssistantLogEntry => ({
    id: `e${n}`,
    at: '2026-01-01T00:00:00.000Z',
    who: 'you',
    text: `text ${n}`,
    turnId: 't',
    ...extra,
  });

  it('pages backwards from the newest, oldest first within a page', () => {
    for (let n = 1; n <= 5; n++) {
      appendAssistantLog(entry(n));
    }
    expect(listAssistantLog(2).map((e) => e.id)).toEqual(['e4', 'e5']);
    expect(listAssistantLog(2, 'e4').map((e) => e.id)).toEqual(['e2', 'e3']);
    expect(listAssistantLog(2, 'e1')).toEqual([]);
    expect(listAssistantLog(2, 'unknown')).toEqual([]);
  });

  it('gives back what was shown, the long reply from the text itself', () => {
    const logged = entry(1, {
      who: 'assistant',
      projectName: 'Alpha',
      shown: [
        { kind: 'reply', id: 't:reply', title: 'T', turnId: 't', markdown: 'text 1' },
        { kind: 'edits', id: 't:edits', title: 'E', turnId: 't', files: [{ relativePath: 'a', additions: 1, deletions: 0 }] },
      ],
    });
    appendAssistantLog(logged);
    expect(lastAssistantLogEntry('assistant')).toEqual(logged);
    expect(lastAssistantLogEntry('you')).toBeNull();
  });
});
