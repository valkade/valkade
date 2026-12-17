/** Claude terminals in the Claude Code runner: ask rules, approvals that rewrite commands, background tasks. */
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CLAUDE_CLI_SETTINGS, type ParsedAgentStreamPayload } from '../shared';

const tty = vi.hoisted(() => ({
  begin: vi.fn(),
  end: vi.fn(),
  prepareCall: vi.fn(),
  setBackgroundId: vi.fn(),
  killBackground: vi.fn(),
}));

vi.mock('./claude-tty', () => ({
  beginClaudeTtyTurn: tty.begin,
  endClaudeTtyTurn: tty.end,
  claudeTtyManager: () => ({
    prepareCall: tty.prepareCall,
    setBackgroundId: tty.setBackgroundId,
    killBackground: tty.killBackground,
  }),
}));

const {
  backgroundIdFromShellResult,
  buildClaudeCliArgs,
  clearClaudeCliConversationState,
  isValkadeShellAskRule,
  resolveClaudeCliApproval,
  runClaudeCliChatTurn,
  setClaudeCliSpawnForTests,
} = await import('./claude-cli-runner');
const { configureClaudeCliStatusForTests } = await import('./claude-cli-status');
const { createPinnedClaudeCliProvider } = await import('./config/defaults');

function settingsArg(args: readonly string[]): Record<string, unknown> | null {
  const i = args.indexOf('--settings');
  return i >= 0 ? (JSON.parse(args[i + 1] ?? '{}') as Record<string, unknown>) : null;
}

const baseArgs = {
  modelId: 'claude-opus-5-5',
  effort: 'high',
  sessionId: null,
  applyMode: true,
  autoApplyMode: true,
  composerMode: 'agent',
  allowWebAccess: false,
  settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
  workspaceNotes: [],
};

describe('buildClaudeCliArgs with Claude terminals', () => {
  it('adds ValkAde ask rules for the shell tools only under Auto Run', () => {
    const auto = settingsArg(buildClaudeCliArgs({ ...baseArgs, interactiveTerminal: true }));
    expect(auto).toEqual({ permissions: { ask: ['Bash', 'PowerShell'] } });

    // Without Auto Run Claude Code already asks ValkAde before commands that need approval.
    expect(settingsArg(buildClaudeCliArgs({ ...baseArgs, autoApplyMode: false, interactiveTerminal: true }))).toBeNull();
    // Plan turns add the rule when the plan is approved; read-only turns run no commands.
    expect(settingsArg(buildClaudeCliArgs({ ...baseArgs, composerMode: 'plan', interactiveTerminal: true }))).toBeNull();
    expect(settingsArg(buildClaudeCliArgs({ ...baseArgs, composerMode: 'ask', interactiveTerminal: true }))).toBeNull();
    // Feature off.
    expect(settingsArg(buildClaudeCliArgs({ ...baseArgs }))).toBeNull();
  });

  it('keeps forwarded MCP ask rules alongside the shell rules', () => {
    const args = buildClaudeCliArgs({
      ...baseArgs,
      interactiveTerminal: true,
      mcpConfigPath: '/tmp/mcp.json',
      mcpBridgeAttached: true,
      forwardedMcpServerKeys: ['valkade-linear'],
    });
    expect(settingsArg(args)).toEqual({ permissions: { ask: ['mcp__valkade-linear', 'Bash', 'PowerShell'] } });
  });

  it('tells Claude that commands run in a terminal the user can type into', () => {
    const args = buildClaudeCliArgs({ ...baseArgs, interactiveTerminal: true });
    const prompt = args[args.indexOf('--append-system-prompt') + 1] ?? '';
    expect(prompt).toContain('run in a real terminal');
    expect(prompt).toContain('keeps running in its terminal tab');
    const off = buildClaudeCliArgs({ ...baseArgs });
    expect((off[off.indexOf('--append-system-prompt') + 1] ?? '')).not.toContain('real terminal');
  });
});

describe('isValkadeShellAskRule', () => {
  it("accepts ValkAde's own rule (flag settings or the session) and nothing else", () => {
    expect(isValkadeShellAskRule({ decision_reason_type: 'rule', decision_reason_rule_source: 'flagSettings' })).toBe(true);
    expect(
      isValkadeShellAskRule({
        decision_reason_type: 'rule',
        decision_reason_rule_source: 'flagSettings',
        matched_ask_rule: { source: 'flagSettings', tool_name: 'Bash' },
      }),
    ).toBe(true);
    expect(isValkadeShellAskRule({ decision_reason_type: 'rule', decision_reason_rule_source: 'session' })).toBe(true);
    // The user's own rules keep their card.
    expect(isValkadeShellAskRule({ decision_reason_type: 'rule', decision_reason_rule_source: 'userSettings' })).toBe(false);
    expect(
      isValkadeShellAskRule({
        decision_reason_type: 'rule',
        decision_reason_rule_source: 'flagSettings',
        matched_ask_rule: { source: 'projectSettings', tool_name: 'Bash', rule_content: 'git push:*' },
      }),
    ).toBe(false);
    // Claude Code's own judgement (no rule).
    expect(isValkadeShellAskRule({ decision_reason_type: 'other' })).toBe(false);
    expect(isValkadeShellAskRule({})).toBe(false);
  });
});

describe('backgroundIdFromShellResult', () => {
  it('reads the id of a background command and of one its timeout moved to the background', () => {
    expect(backgroundIdFromShellResult('Command running in background with ID: bash_3. Output is being written to: /tmp/x')).toBe('bash_3');
    expect(
      backgroundIdFromShellResult(
        'Command did not complete within its 120s timeout and was moved to the background (ID: b7x9). Output is being written to: /tmp/y.',
      ),
    ).toBe('b7x9');
    expect(backgroundIdFromShellResult('hello')).toBeNull();
  });
});

// ── Turn-level behaviour ─────────────────────────────────────────────────────────────────────────

function createFakeChild() {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinLines: string[] = [];
  let buf = '';
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf-8');
    const parts = buf.split('\n');
    buf = parts.pop() ?? '';
    stdinLines.push(...parts.filter((l) => l.trim()));
  });
  const child = Object.assign(emitter, { stdin, stdout, stderr, pid: 4141, kill: () => true }) as unknown as ChildProcess;
  return {
    child,
    stdinLines,
    stdout,
    finish: (code = 0) => {
      stdout.end();
      stderr.end();
      emitter.emit('close', code);
    },
  };
}

function decisionFor(stdinLines: readonly string[], requestId: string): Record<string, unknown> | undefined {
  for (const line of stdinLines) {
    const msg = JSON.parse(line) as Record<string, unknown>;
    const outer = msg['response'] as Record<string, unknown> | undefined;
    if (msg['type'] === 'control_response' && outer?.['request_id'] === requestId) {
      return (outer['response'] ?? {}) as Record<string, unknown>;
    }
  }
  return undefined;
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(check()).toBe(true);
}

describe('Claude Code turns with Claude terminals', () => {
  let workspace = '';

  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), 'claude-tty-turn-'));
    tty.begin.mockResolvedValue({ turnKey: 'turn-key', env: { VALKADE_TTY_URL: 'http://127.0.0.1:1/claude-tty', VALKADE_TTY_TOKEN: 't' } });
    tty.prepareCall.mockImplementation(async (_turnKey: string, call: { input: Record<string, unknown> }) => ({
      ...call.input,
      command: `WRAPPED(${String(call.input['command'])})`,
    }));
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
  });

  afterEach(() => {
    vi.clearAllMocks();
    setClaudeCliSpawnForTests(null);
    clearClaudeCliConversationState('conv-tty');
    rmSync(workspace, { recursive: true, force: true });
  });

  async function startTurn(opts: { autoApplyMode: boolean; interactiveTerminal?: 'all' | 'off' }) {
    const fake = createFakeChild();
    let spawnEnv: NodeJS.ProcessEnv | undefined;
    let spawnArgs: readonly string[] = [];
    const spawned = new Promise<void>((resolve) => {
      setClaudeCliSpawnForTests(((_cmd: string, args: readonly string[], o?: { env?: NodeJS.ProcessEnv }) => {
        spawnEnv = o?.env;
        spawnArgs = args;
        setImmediate(resolve);
        return fake.child;
      }) as unknown as typeof import('child_process').spawn);
    });
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = {
      ...DEFAULT_CLAUDE_CLI_SETTINGS,
      captureTurnDiffs: false,
      bridgeWorkspaceTools: false,
      interactiveTerminal: opts.interactiveTerminal ?? 'all',
    };
    const emitted: ParsedAgentStreamPayload[] = [];
    const turn = runClaudeCliChatTurn({
      conversationId: 'conv-tty',
      userMessageId: 'msg-1',
      message: 'go',
      provider,
      applyMode: true,
      autoApplyMode: opts.autoApplyMode,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceRoot: workspace,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        emitted.push(p);
        if (p.type === 'accept_command') {
          resolveClaudeCliApproval('conv-tty', p.acceptCommand.requestId, 'confirm', '');
        }
      },
    });
    await spawned;
    const write = (msg: unknown): void => {
      fake.stdout.write(`${JSON.stringify(msg)}\n`);
    };
    const finish = async () => {
      write({ type: 'result', result: 'done', is_error: false });
      fake.finish(0);
      return turn;
    };
    return { fake, emitted, write, finish, env: () => spawnEnv, args: () => spawnArgs };
  }

  it('passes the broker env to Claude Code and ends the terminal turn afterwards', async () => {
    const t = await startTurn({ autoApplyMode: true });
    expect(t.env()?.['VALKADE_TTY_URL']).toBe('http://127.0.0.1:1/claude-tty');
    expect(settingsArg(t.args())).toEqual({ permissions: { ask: ['Bash', 'PowerShell'] } });
    expect(tty.begin).toHaveBeenCalledWith({ conversationId: 'conv-tty', workspaceRoot: workspace, mode: 'all' });
    expect(await t.finish()).toBe('completed');
    expect(tty.end).toHaveBeenCalledWith('turn-key');
  });

  it("approves a command ValkAde's own ask rule sent under Auto Run (no card) and runs it in a terminal", async () => {
    const t = await startTurn({ autoApplyMode: true });
    t.write({
      type: 'control_request',
      request_id: 'r1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'toolu_a',
        input: { command: 'npm init', description: 'Init' },
        decision_reason_type: 'rule',
        decision_reason_rule_source: 'flagSettings',
      },
    });
    await waitFor(() => decisionFor(t.fake.stdinLines, 'r1') !== undefined);
    expect(decisionFor(t.fake.stdinLines, 'r1')).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'WRAPPED(npm init)', description: 'Init' },
    });
    expect(tty.prepareCall).toHaveBeenCalledWith('turn-key', expect.objectContaining({ toolName: 'Bash', toolUseId: 'toolu_a' }));
    expect(t.emitted.some((e) => e.type === 'accept_command')).toBe(false);
    await t.finish();
  });

  it("still shows a card for the user's own ask rule under Auto Run, then runs the approved command in a terminal", async () => {
    const t = await startTurn({ autoApplyMode: true });
    t.write({
      type: 'control_request',
      request_id: 'r2',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'toolu_b',
        input: { command: 'git push' },
        decision_reason_type: 'rule',
        decision_reason_rule_source: 'userSettings',
      },
    });
    await waitFor(() => decisionFor(t.fake.stdinLines, 'r2') !== undefined);
    expect(t.emitted.some((e) => e.type === 'accept_command')).toBe(true);
    expect(decisionFor(t.fake.stdinLines, 'r2')).toMatchObject({ behavior: 'allow', updatedInput: { command: 'WRAPPED(git push)' } });
    await t.finish();
  });

  it('runs a command approved on its card in a terminal (Auto Run off)', async () => {
    const t = await startTurn({ autoApplyMode: false });
    expect(settingsArg(t.args())).toBeNull();
    t.write({
      type: 'control_request',
      request_id: 'r3',
      request: { subtype: 'can_use_tool', tool_name: 'PowerShell', tool_use_id: 'toolu_c', input: { command: 'Remove-Item x' } },
    });
    await waitFor(() => decisionFor(t.fake.stdinLines, 'r3') !== undefined);
    expect(decisionFor(t.fake.stdinLines, 'r3')).toMatchObject({ updatedInput: { command: 'WRAPPED(Remove-Item x)' } });
    await t.finish();
  });

  it('lets Claude Code run the command itself when the terminal cannot take it', async () => {
    tty.prepareCall.mockResolvedValueOnce(null);
    const t = await startTurn({ autoApplyMode: false });
    t.write({
      type: 'control_request',
      request_id: 'r4',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'toolu_d', input: { command: 'ls' } },
    });
    await waitFor(() => decisionFor(t.fake.stdinLines, 'r4') !== undefined);
    expect(decisionFor(t.fake.stdinLines, 'r4')).toMatchObject({ updatedInput: { command: 'ls' } });
    await t.finish();
  });

  it('does not start terminals when the setting is off', async () => {
    const t = await startTurn({ autoApplyMode: true, interactiveTerminal: 'off' });
    expect(tty.begin).not.toHaveBeenCalled();
    expect(settingsArg(t.args())).toBeNull();
    await t.finish();
  });

  it('records background ids and ends the terminal when Claude stops that task', async () => {
    const t = await startTurn({ autoApplyMode: true });
    t.write({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] },
    });
    t.write({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash_9',
      tool_use_id: 'toolu_bg',
      is_backgrounded: true,
      task_type: 'local_bash',
    });
    t.write({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Command running in background with ID: bash_9. Output is being written to: /tmp/o', is_error: false },
        ],
      },
    });
    t.write({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'toolu_stop', name: 'TaskStop', input: { task_id: 'bash_9' } }] },
    });
    await waitFor(() => tty.killBackground.mock.calls.length > 0);
    expect(tty.setBackgroundId).toHaveBeenCalledWith('conv-tty', 'toolu_bg', 'bash_9');
    expect(tty.killBackground).toHaveBeenCalledWith('conv-tty', 'bash_9');
    await t.finish();
  });

  it('keeps the terminal turn available until a background command finishes and Claude replies', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fake = createFakeChild();
      const kill = vi.fn(() => true);
      Object.assign(fake.child, { pid: undefined, kill });
      const spawned = new Promise<void>((resolve) => {
        setClaudeCliSpawnForTests((() => {
          setImmediate(resolve);
          return fake.child;
        }) as unknown as typeof import('child_process').spawn);
      });
      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = {
        ...DEFAULT_CLAUDE_CLI_SETTINGS,
        captureTurnDiffs: false,
        bridgeWorkspaceTools: false,
        interactiveTerminal: 'all',
      };
      const turn = runClaudeCliChatTurn({
        conversationId: 'conv-tty',
        message: 'Start server',
        provider,
        applyMode: true,
        autoApplyMode: true,
        composerMode: 'agent',
        allowWebAccess: false,
        workspaceRoot: workspace,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: () => {},
      });
      await spawned;
      const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
      write({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'b_srv', task_type: 'local_bash', description: 'Dev server' }],
      });
      write({ type: 'result', result: 'Started.', is_error: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.child.stdin!.writableEnded).toBe(false);
      expect(kill).not.toHaveBeenCalled();
      expect(tty.end).not.toHaveBeenCalled();
      write({ type: 'system', subtype: 'task_notification', task_id: 'b_srv', status: 'completed' });
      write({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      write({ type: 'result', result: 'Stopped.', is_error: false });
      await vi.advanceTimersByTimeAsync(10);
      expect(fake.child.stdin!.writableEnded).toBe(true);
      fake.finish();
      expect(await turn).toBe('completed');
      expect(tty.end).toHaveBeenCalledWith('turn-key');
    } finally {
      vi.useRealTimers();
    }
  });

  it('records early background ids from task_started on subagent turns too', async () => {
    const fake = createFakeChild();
    const spawned = new Promise<void>((resolve) => {
      setClaudeCliSpawnForTests((() => {
        setImmediate(resolve);
        return fake.child;
      }) as unknown as typeof import('child_process').spawn);
    });
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = {
      ...DEFAULT_CLAUDE_CLI_SETTINGS,
      captureTurnDiffs: false,
      bridgeWorkspaceTools: false,
      interactiveTerminal: 'all',
    };
    const turn = runClaudeCliChatTurn({
      conversationId: 'conv-tty',
      message: 'Start background task',
      provider,
      applyMode: true,
      autoApplyMode: true,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceRoot: workspace,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: () => {},
      subagent: {
        parentConversationId: 'conv-parent',
        parentTurnId: 'turn-1',
        name: 'Builder',
        role: {
          name: 'Builder',
          readOnly: false,
          tools: ['read', 'edit', 'commands'],
        },
      },
    });
    await spawned;
    fake.stdout.write(
      `${JSON.stringify({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bash_sub',
        tool_use_id: 'toolu_sub_bg',
        is_backgrounded: true,
        task_type: 'local_bash',
      })}\n`,
    );
    await waitFor(() => tty.setBackgroundId.mock.calls.length > 0);
    expect(tty.setBackgroundId).toHaveBeenCalledWith('conv-tty', 'toolu_sub_bg', 'bash_sub');
    fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Done.', is_error: false })}\n`);
    fake.finish(0);
    expect(await turn).toBe('completed');
  });
});
