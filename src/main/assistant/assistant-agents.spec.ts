import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), abort: vi.fn(async () => ({ ok: true })) }));

vi.mock('../python/http-client', () => ({ pythonControlFetch: mocks.fetch }));
vi.mock('../ipc/handlers/chat-stream-state', () => ({ abortChatStream: mocks.abort }));

import {
  ASSISTANT_CONVERSATION_ID,
  parseAgentStreamPayload,
  type AssistantProject,
  type Workspace,
} from '../../shared';
import {
  closeConversationsDbForTests,
  getConversationById,
  getConversationMetas,
  getRecentConversationSummaries,
  openConversationsDbForTests,
  upsertConversation,
} from '../conversations-db';
import { createSubagentRelay, type SubagentRelay } from '../ipc/handlers/chat-subagent-relay';
import { getTurnFileDiff } from '../turn-edits';
import { AssistantAgents } from './assistant-agents';
import { forgetSubagentCard, noteSubagentCard } from './subagent-cards';

const ONE = 'agent-one-1';
const TWO = 'agent-two-2';
const TASK = 'Fix it.\n\nThe user said: "fix it"\n';

let dir = '';
let workspaces: Workspace[] = [];
let agents: AssistantAgents;
let relay: SubagentRelay;
let log: { text: string; turnId: string; project: AssistantProject | null }[] = [];

const send = (event: Record<string, unknown>) => relay.handle(parseAgentStreamPayload(JSON.stringify(event)));
const own = (id: string, payload: Record<string, unknown>) =>
  send({ type: 'subagent_event', conversation_id: id, payload });
const start = (id: string, extra: Record<string, unknown> = {}) =>
  send({
    type: 'subagent_started',
    conversation_id: id,
    parent_conversation_id: ASSISTANT_CONVERSATION_ID,
    parent_turn_id: 'turn-1',
    name: id === ONE ? 'Scout' : 'Builder',
    task: TASK,
    agent_kind: 'solo',
    workspace_id: 'a',
    ...extra,
  });
const finish = (id: string, outcome = 'completed') =>
  send({ type: 'subagent_finished', conversation_id: id, outcome });
const tell = (id: string, from: string, to: string, text: string, kind = 'message') =>
  send({
    type: 'agent_message',
    parent_conversation_id: ASSISTANT_CONVERSATION_ID,
    message_id: id,
    from,
    to,
    kind,
    text,
  });
const goOn = (id: string, messageId: string, text: string) => {
  tell(messageId, 'assistant', id, text);
  send({ type: 'subagent_continued', conversation_id: id });
};
const tool = (id: string, state: string) =>
  own(id, {
    type: 'status',
    status: { id: 't1', label: 'read_workspace_file', detail: 'src/a.ts', state, source: 'tool' },
  });
const listed = (id: string) => agents.list().agents.find((a) => a.id === id)!;

/** The agent writes a file: the journal has what was there before. */
function write(id: string, workspace: string, file: string, before: string | null, after: string): void {
  own(id, {
    type: 'file_journal',
    userMessageId: 'whatever',
    relativePath: file,
    op: before === null ? 'create' : 'modify',
    ...(before === null ? {} : { beforeContent: before }),
  });
  writeFileSync(path.join(dir, workspace, file), after);
}

/** End a run and wait until its files were looked at for the last time. */
async function finishRun(id: string): Promise<void> {
  finish(id);
  const { version } = listed(id);
  await vi.waitFor(() => expect(listed(id).version).toBeGreaterThan(version));
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'valkade-agents-'));
  openConversationsDbForTests(path.join(dir, 'c.sqlite'));
  workspaces = ['a', 'b'].map((id) => {
    mkdirSync(path.join(dir, id));
    return { id, name: id === 'a' ? 'Alpha' : 'Beta', path: path.join(dir, id), createdAt: '' } as Workspace;
  });
  const at = '2026-01-01T00:00:00.000Z';
  upsertConversation({
    id: ASSISTANT_CONVERSATION_ID,
    title: 'Assistant',
    createdAt: at,
    updatedAt: at,
    messages: [],
    workspaceId: null,
    themeId: '',
    customTitle: true,
  });
  log = [];
  mocks.fetch.mockReset().mockResolvedValue({ ok: true });
  mocks.abort.mockClear();
  agents = new AssistantAgents({
    workspace: (id) => workspaces.find((w) => w.id === id) ?? null,
    log: (entry) => log.push(entry),
  });
  relay = createSubagentRelay(
    () =>
      (channel, ...args) =>
        void agents.handle(channel, args),
  );
});

afterEach(async () => {
  // Files of a run that just ended are still being looked at.
  await new Promise((resolve) => setTimeout(resolve, 20));
  closeConversationsDbForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe('what the agents do', () => {
  it('follows one from the queue to its end, and through being continued', async () => {
    start(ONE);
    expect(listed(ONE)).toMatchObject({
      name: 'Scout',
      kind: 'solo',
      leadId: null,
      state: 'queued',
      activity: '',
      project: { id: 'a', name: 'Alpha' },
      endedAt: null,
    });
    tool(ONE, 'running');
    expect(listed(ONE)).toMatchObject({ state: 'working', activity: 'Reading src/a.ts' });
    const card = { channel: 'message-accept-command', payload: { requestId: 'r1' } };
    noteSubagentCard(ASSISTANT_CONVERSATION_ID, ONE, card);
    const asked = listed(ONE);
    expect(asked).toMatchObject({ state: 'waiting', activity: '' });
    expect(listed(ONE).version).toBe(asked.version);
    forgetSubagentCard('r1');
    expect(listed(ONE)).toMatchObject({ state: 'working', version: asked.version + 1 });
    tool(ONE, 'complete');
    own(ONE, { type: 'chunk', delta: 'All ' });
    own(ONE, { type: 'chunk', delta: 'good.' });
    expect((await agents.detail(ONE))?.writing).toBe('All good.');
    finish(ONE);
    expect(listed(ONE)).toMatchObject({ state: 'done', endedAt: expect.any(String) });
    expect((await agents.detail(ONE))?.writing).toBe('');

    const ended = listed(ONE).version;
    own(ONE, { type: 'chunk', delta: 'late' });
    goOn(ONE, 'm1', 'Once more');
    expect(listed(ONE)).toMatchObject({ state: 'queued', endedAt: null });
    expect(listed(ONE).version).toBeGreaterThan(ended);
    own(ONE, { type: 'chunk', delta: 'Again.' });
    finish(ONE, 'aborted');
    expect(listed(ONE).state).toBe('stopped');
    goOn(ONE, 'm2', 'And again');
    relay.finishAll('error');
    expect(listed(ONE).state).toBe('failed');
    // The backend that knew it is gone.
    goOn(ONE, 'm3', 'Hello?');
    expect(listed(ONE).state).toBe('failed');

    expect(log.map((e) => [e.text, e.project?.name])).toEqual([
      ['Handed "Scout" a task in Alpha.', undefined],
      ['"Scout" finished.', 'Alpha'],
      ['"Scout" was stopped.', 'Alpha'],
      ['"Scout" failed.', 'Alpha'],
    ]);
    // Its row is its transcript, and no list of the main window has it.
    expect(getConversationById(ONE)?.messages.map((m) => ('text' in m ? [m.role, m.text] : []))).toEqual([
      ['user', TASK],
      ['assistant', 'All good.'],
      ['user', 'Once more'],
      ['assistant', 'Again.'],
      ['user', 'And again'],
      ['assistant', 'The reply stopped before it finished.'],
      ['user', 'Hello?'],
    ]);
    expect(getConversationMetas(null)).toEqual([]);
    expect(getRecentConversationSummaries(10)).toEqual([]);
  });

  it('drops the step of one that is interrupted, with its question, and shows the next', async () => {
    start(ONE);
    own(ONE, { type: 'chunk', delta: 'Painting it red' });
    tool(ONE, 'running');
    noteSubagentCard(ASSISTANT_CONVERSATION_ID, ONE, { channel: 'message-accept-command', payload: { requestId: 'r1' } });
    expect(listed(ONE).state).toBe('waiting');
    send({
      type: 'agent_message',
      parent_conversation_id: ASSISTANT_CONVERSATION_ID,
      message_id: 'm1',
      from: 'assistant',
      to: ONE,
      kind: 'message',
      text: 'Blue.',
      interrupts: true,
    });
    expect(listed(ONE)).toMatchObject({ state: 'working', activity: '' });
    expect(agents.list().exchanges.at(-1)).toMatchObject({ id: 'm1', interrupts: true });
    // The dropped step winds down unseen, but what it changed counts.
    own(ONE, { type: 'chunk', delta: ' all over' });
    noteSubagentCard(ASSISTANT_CONVERSATION_ID, ONE, { channel: 'message-accept-command', payload: { requestId: 'r2' } });
    write(ONE, 'a', 'x.txt', null, 'red');
    send({ type: 'agent_interrupted', conversation_id: ONE });
    expect(listed(ONE).state).toBe('working');
    expect((await agents.detail(ONE))?.writing).toBe('');
    own(ONE, { type: 'chunk', delta: 'It is blue.' });
    expect((await agents.detail(ONE))?.writing).toBe('It is blue.');
    await finishRun(ONE);
    expect((await agents.detail(ONE))?.files.map((f) => f.relativePath)).toEqual(['x.txt']);
    expect(getConversationById(ONE)?.messages.map((m) => ('text' in m ? [m.role, m.text] : []))).toEqual([
      ['user', TASK],
      ['assistant', 'Painting it red'],
      ['user', 'Blue.'],
      ['assistant', 'It is blue.'],
    ]);
    expect(log.map((e) => e.text)).toEqual(['Handed "Scout" a task in Alpha.', '"Scout" finished.']);
  });

  it('says that a lead with nothing to do itself waits for its team', () => {
    start(ONE, { agent_kind: 'lead' });
    tool(ONE, 'running');
    tool(ONE, 'complete');
    expect(listed(ONE)).toMatchObject({ state: 'working', activity: '' });
    start(TWO, { agent_kind: 'member', lead_id: ONE });
    expect(listed(ONE)?.activity).toBe('Waiting for its team');
    finish(TWO);
    expect(listed(ONE)?.activity).toBe('');
  });

  it('keeps every word that was sent, by whom and to whom', async () => {
    start(ONE, { agent_kind: 'lead', workspace_id: '' });
    start(TWO, { agent_kind: 'member', lead_id: ONE });
    tell('m1', TWO, ONE, '  which *file*?\n');
    tell('m1', TWO, ONE, 'the same, sent twice');
    tell('m2', ONE, TWO, 'That one.');
    finish(TWO);
    tell('r1', TWO, ONE, '# Done\n', 'report');
    tell('r2', ONE, 'assistant', 'All done.', 'report');
    expect(listed(ONE)).toMatchObject({ kind: 'lead', project: null });
    expect(listed(TWO)).toMatchObject({ kind: 'member', leadId: ONE });
    const wire = agents.list().exchanges;
    expect(wire.map((e) => [e.from, e.to, e.kind])).toEqual([
      ['assistant', ONE, 'task'],
      [ONE, TWO, 'task'],
      [TWO, ONE, 'message'],
      [ONE, TWO, 'message'],
      [TWO, ONE, 'report'],
      [ONE, 'assistant', 'report'],
    ]);
    expect(wire[0]).not.toHaveProperty('text');
    expect((await agents.detail(TWO))?.exchanges.map((e) => e.text)).toEqual([
      TASK,
      '  which *file*?\n',
      'That one.',
      '# Done\n',
    ]);
    // Who started whom and how it ended, but not what they told each other.
    expect(log.map((e) => e.text)).toEqual([
      'Handed "Scout" a task.',
      '"Scout" handed "Builder" a task in Alpha.',
      '"Builder" finished.',
    ]);
    expect(await agents.detail('nobody')).toBeNull();
  });

  it('lists all that work but only the latest that ended, with their lead and their words', () => {
    start(ONE);
    start('old-lead-1', { agent_kind: 'lead' });
    finish('old-lead-1');
    start(TWO, { agent_kind: 'member', lead_id: 'old-lead-1' });
    for (let i = 10; i < 40; i++) {
      start(`ended-${i}-x`);
      finish(`ended-${i}-x`);
    }
    const { agents: shown, exchanges } = agents.list();
    const ids = shown.map((a) => a.id);
    expect(ids).toHaveLength(23);
    expect(ids.slice(0, 4)).toEqual([ONE, 'old-lead-1', TWO, 'ended-20-x']);
    expect(exchanges.every((e) => ids.includes(e.to))).toBe(true);
    for (let i = 0; i < 60; i++) {
      tell(`m${i}`, 'assistant', ONE, 'x');
    }
    expect(agents.list().exchanges).toHaveLength(40);
    expect(agents.list().exchanges.at(-1)?.id).toBe('m59');
  });

  it('leaves the assistant’s ordinary sub-agents alone', () => {
    start(ONE, { agent_kind: undefined });
    finish(ONE);
    expect(agents.list()).toEqual({ agents: [], exchanges: [] });
    expect(log).toEqual([]);
    expect(agents.handle('message-done', [ONE, 'completed', [], 'u'])).toBe(false);
  });

  it('stops one through the backend, which knows its team, and only one that works', async () => {
    start(ONE, { agent_kind: 'lead' });
    expect(await agents.stop(ONE)).toEqual({ ok: true });
    const [route, init] = mocks.fetch.mock.calls[0] as [string, { body: string }];
    expect([route, JSON.parse(init.body)]).toEqual(['/chat/abort', { session_id: ONE }]);
    expect(mocks.abort).not.toHaveBeenCalled();
    mocks.fetch.mockRejectedValueOnce(new Error('gone'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    expect(await agents.stop(ONE)).toEqual({ ok: true });
    expect(mocks.abort).toHaveBeenCalledWith(ONE);
    finish(ONE, 'aborted');
    expect(await agents.stop(ONE)).toMatchObject({ ok: false });
    expect(await agents.stop('nobody')).toMatchObject({ ok: false });
  });

  it('says what happened to those that worked when ValkAde closed, and keeps what they wrote', () => {
    start(ONE);
    start(TWO);
    finish(TWO);
    own(ONE, { type: 'chunk', delta: 'Half' });
    agents.stopForQuit();
    finish(ONE, 'aborted');
    expect(log.map((e) => e.text).slice(2)).toEqual([
      '"Builder" finished.',
      '"Scout" was stopped when ValkAde closed.',
    ]);
    expect(getConversationById(ONE)?.messages.at(-1)).toMatchObject({
      role: 'assistant',
      text: 'Half',
      endedEarly: 'stopped',
    });
  });
});

describe('what the agents changed', () => {
  it('keeps the same file name of two projects apart, also in the turn that tells of both', async () => {
    writeFileSync(path.join(dir, 'a', 'x.ts'), 'a1\n');
    writeFileSync(path.join(dir, 'b', 'x.ts'), 'b1\n');
    start(ONE);
    start(TWO, { workspace_id: 'b' });
    write(ONE, 'a', 'x.ts', 'a1\n', 'a2\n');
    write(TWO, 'b', 'x.ts', 'b1\n', 'b1\nb2\n');
    // While they still work.
    expect((await agents.detail(ONE))?.files).toEqual([{ relativePath: 'x.ts', additions: 1, deletions: 1 }]);
    expect(await agents.diff(ONE, 'x.ts')).toContain('-a1\n+a2');
    expect(await agents.diff(TWO, 'x.ts')).toContain('+b2');
    expect(await agents.diff(TWO, 'y.ts')).toBe('');
    await finishRun(ONE);
    await finishRun(TWO);
    tell('r1', ONE, 'assistant', 'Done', 'report');
    tell('r2', TWO, 'assistant', 'Done', 'report');
    const told = new Set(agents.takeReported());
    expect(agents.editsToldIn('turn-9', 'a', told).map((f) => [f.relativePath, f.additions, f.deletions])).toEqual([
      ['x.ts', 1, 1],
      ['Beta/x.ts', 1, 0],
    ]);
    // What was offered stays as it was then.
    writeFileSync(path.join(dir, 'b', 'x.ts'), 'something else\n');
    expect(getTurnFileDiff(ASSISTANT_CONVERSATION_ID, 'turn-9', 'Beta/x.ts')).toMatchObject({
      before: 'b1\n',
      after: 'b1\nb2\n',
    });
    expect(agents.editsToldIn('turn-10', 'a', told)).toEqual([]);
    expect(agents.takeReported()).toEqual([]);
  });

  it('offers only the new changes of an agent that went on, and shows all of them on the agent', async () => {
    writeFileSync(path.join(dir, 'a', 'x.ts'), 'one\n');
    start(ONE);
    write(ONE, 'a', 'x.ts', 'one\n', 'two\n');
    write(ONE, 'a', 'y.ts', null, 'new\n');
    await finishRun(ONE);
    expect(agents.editsToldIn('turn-2', 'a', new Set([ONE]))).toHaveLength(2);
    goOn(ONE, 'm1', 'Again');
    write(ONE, 'a', 'x.ts', 'two\n', 'three\n');
    await finishRun(ONE);
    expect(agents.editsToldIn('turn-3', 'a', new Set([ONE])).map((f) => f.relativePath)).toEqual(['x.ts']);
    expect(getTurnFileDiff(ASSISTANT_CONVERSATION_ID, 'turn-3', 'x.ts')).toMatchObject({
      before: 'two\n',
      after: 'three\n',
    });
    expect(await agents.diff(ONE, 'x.ts')).toContain('-one\n+three');
    expect((await agents.detail(ONE))?.files.map((f) => f.relativePath)).toEqual(['x.ts', 'y.ts']);

    goOn(ONE, 'm2', 'Undo x');
    write(ONE, 'a', 'x.ts', 'three\n', 'one\n');
    await finishRun(ONE);
    expect((await agents.detail(ONE))?.files.map((f) => f.relativePath)).toEqual(['y.ts']);
  });

  it('puts a file two agents of a team changed together, in the order they wrote', async () => {
    writeFileSync(path.join(dir, 'a', 'x.ts'), 'start\n');
    start('lead-0001', { agent_kind: 'lead' });
    start(TWO, { agent_kind: 'member', lead_id: 'lead-0001' });
    start(ONE, { agent_kind: 'member', lead_id: 'lead-0001' });
    write(ONE, 'a', 'x.ts', 'start\n', 'by one\n');
    write(TWO, 'a', 'x.ts', 'by one\n', 'by two\n');
    await finishRun(TWO);
    await finishRun(ONE);
    // The lead's report is what tells of its team's work.
    tell('r1', ONE, 'lead-0001', 'Done', 'report');
    expect(agents.takeReported()).toEqual([]);
    tell('r2', 'lead-0001', 'assistant', 'Done', 'report');
    expect(agents.editsToldIn('turn-2', 'a', new Set(agents.takeReported()))).toEqual([
      expect.objectContaining({ relativePath: 'x.ts', op: 'modify', additions: 1, deletions: 1 }),
    ]);
    expect(getTurnFileDiff(ASSISTANT_CONVERSATION_ID, 'turn-2', 'x.ts')).toMatchObject({
      before: 'start\n',
      after: 'by two\n',
    });
  });
});
