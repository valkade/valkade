import { describe, expect, it } from 'vitest';

import { editDiffCounts, parseEditDiff, type ConversationFileMessage, type Workspace } from '../../shared';
import { recentHistory } from './history';
import { resolveProject } from './projects';
import { shownForTurn } from './shown';
import { unifiedDiff } from './unified-diff';

const user = (text: string): ConversationFileMessage => ({ role: 'user', text });
const assistant = (text: string): ConversationFileMessage => ({ role: 'assistant', text });

describe('recentHistory', () => {
  it('keeps the newest exchanges that fit, starting at something the user said', () => {
    const messages = [user('a'.repeat(50)), assistant('b'.repeat(50)), user('c'.repeat(20)), assistant('d'.repeat(20))];
    expect(recentHistory(messages, 1000)).toEqual(messages);
    // The third message back fits, but it is a reply without its question.
    expect(recentHistory(messages, 95)).toEqual(messages.slice(2));
  });

  it('keeps the newest exchange however long it is', () => {
    const messages = [user('old'), assistant('old'), user('q'), assistant('x'.repeat(500))];
    expect(recentHistory(messages, 100)).toEqual(messages.slice(2));
  });
});

describe('resolveProject', () => {
  const ws = (id: string, lastOpenedAt: string): Workspace => ({ id, name: id, path: `/${id}`, createdAt: lastOpenedAt, lastOpenedAt });
  const workspaces = [ws('a', '2026-01-01T00:00:00Z'), ws('b', '2026-02-01T00:00:00Z'), ws('c', '2026-03-01T00:00:00Z')];

  it('is the chosen one, else the open workspace, else the most recent', () => {
    expect(resolveProject({ workspaces, currentWorkspaceId: 'b' }, 'a')?.id).toBe('a');
    expect(resolveProject({ workspaces, currentWorkspaceId: 'b' }, null)?.id).toBe('b');
    expect(resolveProject({ workspaces, currentWorkspaceId: null }, null)?.id).toBe('c');
    expect(resolveProject({ workspaces: [], currentWorkspaceId: null }, null)).toBeNull();
  });

  it('falls back when the chosen one was removed, but respects choosing none', () => {
    expect(resolveProject({ workspaces, currentWorkspaceId: 'b' }, 'gone')?.id).toBe('b');
    expect(resolveProject({ workspaces, currentWorkspaceId: 'b' }, '')).toBeNull();
  });
});

describe('shownForTurn', () => {
  it('shows nothing for a short line, and a long or many-lined reply with a title', () => {
    expect(shownForTurn('t', 'Done.', [])).toEqual([]);
    expect(shownForTurn('t', '## Plan\n\n- one\n- two', [])).toEqual([
      { kind: 'reply', id: 't:reply', title: 'Plan', turnId: 't', markdown: '## Plan\n\n- one\n- two' },
    ]);
    expect(shownForTurn('t', `First point. ${'x'.repeat(150)}`, [])[0]?.title).toBe('First point');
  });

  it('lists the files still changed', () => {
    const file = { op: 'modify' as const, additions: 2, deletions: 1 };
    expect(
      shownForTurn('t', 'Done.', [
        { ...file, relativePath: 'src/a.ts', status: 'kept' },
        { ...file, relativePath: 'src/b.ts', status: 'reset' },
      ]),
    ).toEqual([
      {
        kind: 'edits',
        id: 't:edits',
        title: 'Changed a.ts',
        turnId: 't',
        files: [{ relativePath: 'src/a.ts', additions: 2, deletions: 1 }],
      },
    ]);
  });
});

describe('unifiedDiff', () => {
  it('writes separate hunks with the right line numbers', () => {
    const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const after = [...before];
    after[2] = 'changed 3';
    after.splice(25, 0, 'inserted');
    const diff = unifiedDiff('a.ts', `${before.join('\n')}\n`, `${after.join('\n')}\n`);
    expect(diff).toContain('--- a/a.ts\n+++ b/a.ts\n@@ -1,6 +1,6 @@\n');
    expect(diff).toContain('@@ -23,6 +23,7 @@\n');
    expect(parseEditDiff(diff).filter((r) => r.kind === 'add' || r.kind === 'del')).toEqual([
      { kind: 'del', text: 'line 3', oldNo: 3 },
      { kind: 'add', text: 'changed 3', newNo: 3 },
      { kind: 'add', text: 'inserted', newNo: 26 },
    ]);
  });

  it('handles new, deleted and unchanged files', () => {
    expect(unifiedDiff('n.ts', '', 'a\nb\n', { existed: false, exists: true })).toBe('--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n');
    expect(unifiedDiff('n.ts', 'a\n', '', { existed: true, exists: false })).toBe('--- a/n.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-a\n');
    expect(unifiedDiff('n.ts', 'a\r\n', 'a\n')).toBe('');
  });

  it('cuts a huge diff short but still counts it', () => {
    const lines = Array.from({ length: 6000 }, (_, i) => `n${i}`).join('\n');
    expect(editDiffCounts(unifiedDiff('big', '', lines, { existed: false, exists: true }))).toEqual({ additions: 6000, deletions: 0 });
  });
});
