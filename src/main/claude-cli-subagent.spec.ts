import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { homedir, tmpdir } from 'os';
import path = require('path');
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  posts: [] as { route: string; body: Record<string, unknown> }[],
}));

vi.mock('./config/load-save', () => ({ loadConfig: async () => mocks.config }));
vi.mock('./python/http-client', () => ({
  getPythonSidecarToken: () => '',
  pythonControlFetch: async (route: string, init?: { body?: string }) => {
    mocks.posts.push({ route, body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
    return { ok: true, json: async () => ({}) };
  },
}));

import type { ParsedAgentStreamPayload } from '../shared';
import { setClaudeCliSpawnForTests } from './claude-cli-runner';
import { configureClaudeCliStatusForTests } from './claude-cli-status';
import {
  abortAllClaudeCliSubagents,
  abortClaudeCliSubagent,
  deliverClaudeCliAgentMessage,
  hasUnaskedClaudeCliAgent,
  startClaudeCliSubagent,
  type ClaudeCliSubagentRunRequest,
} from './claude-cli-subagent';
import { createPinnedClaudeCliProvider } from './config/defaults';
import {
  closeConversationsDbForTests,
  createSubagentConversation,
  deleteClaudeCliSessionId,
  getClaudeCliSessionId,
  openConversationsDbForTests,
} from './conversations-db';
import type { SubagentRelay } from './ipc/handlers/chat-subagent-relay';

const AGENT = 'agent-0001';

/** One `claude` process the test plays. */
interface FakeClaude {
  args: string[];
  cwd: string;
  /** What it was sent, as text. */
  heard(): string[];
  write(line: Record<string, unknown>): void;
  /** It says that it read the last line. */
  read(): void;
  exit(): void;
}

let claudes: FakeClaude[] = [];
let relayed: ParsedAgentStreamPayload[] = [];
let dir = '';

const relay = { handle: (p: ParsedAgentStreamPayload) => relayed.push(p) > 0 } as unknown as SubagentRelay;
const posts = (route: string) =>
  mocks.posts.filter((p) => p.route === `/subagents/claude-cli/${route}`).map((p) => p.body);
const flag = (claude: FakeClaude, name: string) =>
  claude.args.includes(name) ? claude.args[claude.args.indexOf(name) + 1] : undefined;
const message = (id: string, text: string) =>
  deliverClaudeCliAgentMessage({ type: 'subagent_claude_cli_message', conversationId: AGENT, messageId: id, text });

function run(extra: Partial<ClaudeCliSubagentRunRequest> = {}): void {
  startClaudeCliSubagent(
    {
      type: 'subagent_claude_cli_run',
      conversationId: AGENT,
      parentConversationId: 'assistant',
      name: 'Scout',
      task: 'Look around',
      model: '',
      applyMode: true,
      autoApplyMode: false,
      role: null,
      agentKind: 'solo',
      agentPrompt: 'You are Scout.',
      ...extra,
    },
    relay,
  );
}

async function claude(count: number): Promise<FakeClaude> {
  await vi.waitFor(() => expect(claudes).toHaveLength(count));
  await vi.waitFor(() => expect(claudes[count - 1]!.heard().length).toBeGreaterThan(0));
  return claudes[count - 1]!;
}

async function finish(process: FakeClaude, session: string, text: string): Promise<void> {
  const before = posts('complete').length;
  process.write({ type: 'system', subtype: 'init', session_id: session });
  process.write({ type: 'result', result: text, session_id: session, is_error: false });
  await vi.waitFor(() => expect(posts('complete').length).toBeGreaterThan(before));
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'valkade-claude-agent-'));
  openConversationsDbForTests(path.join(dir, 'c.sqlite'));
  claudes = [];
  relayed = [];
  mocks.posts = [];
  const provider = createPinnedClaudeCliProvider();
  provider.claudeCli = {
    ...provider.claudeCli!,
    captureTurnDiffs: false,
    bridgeWorkspaceTools: false,
    interactiveTerminal: 'off',
  };
  mocks.config = { llmProviders: [provider] };
  configureClaudeCliStatusForTests({ resolveExe: async () => '/bin/claude' });
  setClaudeCliSpawnForTests(((_exe: string, args: string[], opts: { cwd: string }) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    const lines: { uuid?: string; message: { content: string | { text: string }[] } }[] = [];
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf-8').split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line) as (typeof lines)[number]);
      }
    });
    const fake: FakeClaude = {
      args,
      cwd: opts.cwd,
      heard: () =>
        lines.map(({ message: { content } }) =>
          typeof content === 'string' ? content : content.map((b) => b.text).join('\n'),
        ),
      write: (line) => void child.stdout.write(`${JSON.stringify(line)}\n`),
      read: () => fake.write({ type: 'user', isReplay: true, uuid: lines.at(-1)!.uuid, message: {} }),
      exit: () => {
        child.stdout.end();
        child.emit('close', 0);
      },
    };
    child.stdin.on('end', () => setImmediate(fake.exit));
    claudes.push(fake);
    return child;
  }) as never);
});

afterEach(async () => {
  abortAllClaudeCliSubagents();
  claudes.forEach((c) => c.exit());
  await new Promise((resolve) => setTimeout(resolve, 20));
  setClaudeCliSpawnForTests(null);
  configureClaudeCliStatusForTests({});
  closeConversationsDbForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe('an agent of the assistant on Claude Code', () => {
  it('is continued in its own session, from the folder that session was started in', async () => {
    run({ workspaceRoot: dir });
    const first = await claude(1);
    // It has its slot, though Claude Code said nothing yet.
    expect(relayed).toMatchObject([{ type: 'subagent_event', conversationId: AGENT }]);
    expect(first.cwd).toBe(dir);
    expect(flag(first, '--resume')).toBeUndefined();
    expect(first.heard()).toEqual(['Task from the main agent:\nLook around']);
    await finish(first, 'session-1', 'Seen it.');
    expect(getClaudeCliSessionId(AGENT)).toBe('session-1');

    run({ workspaceRoot: '/moved/since', resume: true, task: 'Message from the assistant:\nLook again' });
    const second = await claude(2);
    expect(flag(second, '--resume')).toBe('session-1');
    expect(second.cwd).toBe(dir);
    expect(second.heard()).toEqual(['Message from the assistant:\nLook again']);
    await finish(second, 'session-1', 'Same.');
    expect(posts('complete')).toMatchObject([
      { final_text: 'Seen it.' },
      { final_text: 'Same.', outcome: 'completed' },
    ]);
    // A lead's next process goes on in the same reply.
    expect(
      relayed.flatMap((p) => (p.type === 'subagent_event' && p.payload?.type === 'chunk' ? [p.payload.delta] : [])),
    ).toEqual(['Seen it.', '\n\nSame.']);

    // Asked to start over, it does.
    run({ workspaceRoot: dir });
    expect(flag(await claude(3), '--resume')).toBeUndefined();
  });

  it('is found again where it was started when it works in no project', async () => {
    run();
    const first = await claude(1);
    expect(first.cwd).toBe(homedir());
    await finish(first, 's', 'Ok.');
    run({ resume: true, workspaceRoot: dir });
    expect((await claude(2)).cwd).toBe(homedir());
  });

  it('is told what was said so far when Claude Code no longer has its session', async () => {
    const at = '2026-01-01T00:00:00.000Z';
    createSubagentConversation({
      id: AGENT,
      title: 'Scout',
      createdAt: at,
      updatedAt: at,
      workspaceId: null,
      themeId: '',
      customTitle: true,
      parentConversationId: 'assistant',
      messages: [
        { role: 'user', id: 'r1', text: 'Look around', fromAgent: true },
        { role: 'assistant', text: 'Seen the barn.' },
        { role: 'user', id: 'm1', text: 'Look again', fromAgent: true },
      ],
    });
    deleteClaudeCliSessionId(AGENT);
    run({ resume: true, task: 'Look again' });
    const heard = (await claude(1)).heard()[0]!;
    expect(heard).toContain('Seen the barn.');
    expect(heard.match(/Look again/g)).toHaveLength(1);
  });

  it('hears what is sent to it while it runs, also before its process is up', async () => {
    run();
    message('m1', 'Early');
    const process = await claude(1);
    await vi.waitFor(() => expect(process.heard()).toEqual(['Task from the main agent:\nLook around', 'Early']));
    process.read();
    message('m2', 'Later');
    await vi.waitFor(() => expect(process.heard()).toHaveLength(3));
    process.read();
    await finish(process, 's', 'All done.');
    expect(posts('undelivered')).toEqual([]);

    message('m3', 'Too late');
    await vi.waitFor(() => expect(posts('undelivered')).toEqual([{ conversation_id: AGENT, message_id: 'm3' }]));
  });

  it('gives back what it did not read before it says that it ended', async () => {
    run();
    const process = await claude(1);
    message('m1', 'Hello?');
    await vi.waitFor(() => expect(process.heard()).toHaveLength(2));
    abortClaudeCliSubagent(AGENT);
    message('m2', 'Still there?');
    process.exit();
    await vi.waitFor(() => expect(posts('complete')).toMatchObject([{ outcome: 'aborted' }]));
    expect(
      posts('undelivered')
        .map((b) => b['message_id'])
        .sort(),
    ).toEqual(['m1', 'm2']);
    expect(mocks.posts.at(-1)!.route).toBe('/subagents/claude-cli/complete');
  });

  it('waits for the process it replaces, whose end no longer counts', async () => {
    run();
    const first = await claude(1);
    first.write({ type: 'system', subtype: 'init', session_id: 'session-1' });
    await vi.waitFor(() => expect(getClaudeCliSessionId(AGENT)).toBe('session-1'));
    abortClaudeCliSubagent(AGENT);
    run({ resume: true, task: 'Go on' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(claudes).toHaveLength(1);
    first.exit();
    const second = await claude(2);
    expect(flag(second, '--resume')).toBe('session-1');
    expect(posts('complete')).toEqual([]);
    await finish(second, 'session-1', 'Went on.');
    expect(posts('complete')).toMatchObject([{ outcome: 'completed', final_text: 'Went on.' }]);
  });

  it('says whether one runs that asks nothing', async () => {
    run({ autoApplyMode: true });
    const process = await claude(1);
    expect(hasUnaskedClaudeCliAgent('assistant')).toBe(true);
    expect(hasUnaskedClaudeCliAgent('someone-else')).toBe(false);
    await finish(process, 's', 'Ok.');
    await vi.waitFor(() => expect(hasUnaskedClaudeCliAgent('assistant')).toBe(false));
  });
});

it('leaves an ordinary sub-agent as it was: no session, no messages, no word before its first', async () => {
  run({ agentKind: undefined, agentPrompt: undefined });
  const process = await claude(1);
  expect(process.args).toContain('--no-session-persistence');
  expect(relayed).toEqual([]);
  message('m1', 'Hi');
  await vi.waitFor(() => expect(posts('undelivered')).toHaveLength(1));
  await finish(process, 's', 'Report.');
  expect(getClaudeCliSessionId(AGENT)).toBeNull();
  expect(process.heard()).toHaveLength(1);
});
