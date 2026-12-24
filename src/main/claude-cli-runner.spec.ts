import { EventEmitter } from 'events';
import { promises as fs, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_CLI_BRIDGE_READ_TOOLS,
  DEFAULT_CLAUDE_CLI_SETTINGS,
  claudeCliReasoningCaps,
  toolPillLabel,
  type ParsedAgentStreamPayload,
  type ThemeProposalPayload,
} from '../shared';
import { subagentSource } from '../shared/subagent-sources';
import {
  buildAcceptCommandFromControl,
  buildClaudeCliArgs,
  buildPlanConfirmFromControl,
  buildClaudeUserMessageContent,
  buildForwardedMcpAcceptCard,
  buildValkadeMcpConfig,
  claudeCliPlanApprovalMode,
  clearClaudeCliConversationState,
  formatClaudeToolLabel,
  hasPendingClaudeCliApproval,
  hasPendingClaudeCliQuestion,
  isReadOnlyValkadeBridgeTool,
  matchForwardedMcpTool,
  parseClaudeRateLimitReset,
  resolveClaudeCliApproval,
  resolveClaudeCliQuestion,
  runClaudeCliChatTurn,
  setClaudeCliLiveAutoApply,
  runClaudeCliTurnWithSummary,
  sanitizeClaudeSuggestedTitle,
  setClaudeCliBridgeForTests,
  setClaudeCliSpawnForTests,
  suggestClaudeCliConversationTitle,
} from './claude-cli-runner';
import { isClaudeCliPlanFile, resetClaudeCliPlanFilesForTests } from './claude-cli-plan-files';
import { configureClaudeCliStatusForTests } from './claude-cli-status';
import { createPinnedClaudeCliProvider } from './config/defaults';
import { closeConversationsDbForTests, listConversationFileJournal, openConversationsDbForTests } from './conversations-db';

/**
 * The decision ValkAde wrote back for one `control_request`, in the SDK shape the CLI accepts:
 * `{ type: 'control_response', response: { subtype, request_id, response: decision } }`.
 */
function controlDecision(stdinLines: readonly string[], requestId: string): Record<string, unknown> {
  for (const line of stdinLines) {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg['type'] !== 'control_response') {
      continue;
    }
    // A top-level `request_id` is the shape the CLI ignores (it then waits forever).
    expect(msg).not.toHaveProperty('request_id');
    const outer = msg['response'] as Record<string, unknown>;
    if (outer['request_id'] === requestId) {
      expect(outer['subtype']).toBe('success');
      return (outer['response'] ?? {}) as Record<string, unknown>;
    }
  }
  throw new Error(`No control_response for ${requestId}`);
}

function createFakeChildProcess(): {
  child: ChildProcess;
  stdinLines: string[];
  stdout: PassThrough;
  stderr: PassThrough;
  finish: (code?: number) => void;
} {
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
    for (const line of parts) {
      if (line.trim()) {
        stdinLines.push(line.trim());
      }
    }
  });
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 42424,
    kill: () => true,
  }) as unknown as ChildProcess;
  return {
    child,
    stdinLines,
    stdout,
    stderr,
    finish: (code = 0) => {
      stdout.end();
      stderr.end();
      emitter.emit('close', code);
    },
  };
}

describe('claude-cli-runner', () => {
  afterEach(() => {
    setClaudeCliSpawnForTests(null);
    setClaudeCliBridgeForTests(null);
    resetClaudeCliPlanFilesForTests();
    configureClaudeCliStatusForTests({});
  });

  it('builds read-only Ask args disallowing edit/write/bash and web when web access is off', () => {
    const args = buildClaudeCliArgs({
      modelId: 'claude-sonnet-4-6',
      effort: 'high',
      sessionId: 'sess-123',
      applyMode: false,
      autoApplyMode: false,
      composerMode: 'ask',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
      workspaceNotes: ['Use vitest'],
    });
    expect(args).toContain('--resume');
    expect(args).toContain('sess-123');
    expect(args).toContain('--permission-mode');
    // Not the CLI's plan mode: its prompt would have the model write a plan file and call ExitPlanMode.
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('manual');
    const disallowed = args[args.indexOf('--disallowedTools') + 1] ?? '';
    expect(disallowed.split(',')).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode']));
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('This ValkAde conversation is read-only');
    expect(disallowed).toContain('Edit');
    expect(disallowed).toContain('MultiEdit');
    expect(disallowed).toContain('Write');
    expect(disallowed).toContain('Bash');
    expect(disallowed).toContain('PowerShell');
    expect(disallowed).toContain('WebSearch');
    expect(disallowed).toContain('CronCreate');
    expect(args).toContain('--append-system-prompt');
  });

  it('omits --effort for models that do not support reasoning effort (e.g. Haiku 4.5)', () => {
    const args = buildClaudeCliArgs({
      modelId: 'claude-haiku-4-5-20251001',
      effort: 'high',
      sessionId: null,
      applyMode: true,
      autoApplyMode: true,
      composerMode: 'agent',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
      workspaceNotes: [],
    });
    expect(args).not.toContain('--effort');
  });

  it('lets the assistant use its memory tools without a card, and nobody else', () => {
    const argsFor = (memoryTools: boolean, subagent = false): string =>
      buildClaudeCliArgs({
        modelId: 'claude-opus-5-5',
        effort: 'high',
        sessionId: null,
        applyMode: true,
        autoApplyMode: false,
        composerMode: 'agent',
        allowWebAccess: false,
        settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
        workspaceNotes: [],
        mcpConfigPath: '/tmp/mcp.json',
        memoryTools,
        ...(subagent ? { subagent: { role: null } as never } : {}),
      }).join(' ');
    expect(argsFor(true)).toMatch(/--allowedTools \S*mcp__valkade__save_memory/);
    expect(argsFor(true)).toContain('Your memory of this user');
    expect(argsFor(false)).not.toContain('_memory');
    expect(argsFor(true, true)).not.toContain('_memory');
  });

  it('includes claude-cli as a selectable subagent source', () => {
    const src = subagentSource(createPinnedClaudeCliProvider(), 'Claude Code');
    expect(src).toMatchObject({
      provider: 'claude-cli',
      label: 'Claude Code',
      local: false,
      launchable: false,
    });
  });

  it('keeps native Agent on by default and hides the bridge spawn tools on main turns', () => {
    const args = buildClaudeCliArgs({
      modelId: 'claude-opus-5-5',
      effort: 'high',
      sessionId: null,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
      workspaceNotes: [],
      mcpConfigPath: '/tmp/valkade-mcp.json',
      mcpBridgeAttached: true,
      subagentsEnabled: true,
    });
    const allowed = args[args.indexOf('--allowedTools') + 1] ?? '';
    expect(allowed).not.toContain('mcp__valkade__spawn_subagent');
    const disallowed = (args[args.indexOf('--disallowedTools') + 1] ?? '').split(',');
    expect(disallowed).not.toContain('Agent');
    expect(disallowed).toContain('mcp__valkade__spawn_subagent');
    expect(disallowed).toContain('mcp__valkade__wait_for_subagents');
    expect(disallowed).toContain('mcp__valkade__stop_subagent');
    const sysPrompt = args[args.indexOf('--append-system-prompt') + 1] ?? '';
    expect(sysPrompt).not.toContain('spawn_subagent');
    expect(sysPrompt).toContain('run_in_background');

    // Settings → Subagents off still leaves Claude Code's own sub-agents available.
    const offArgs = buildClaudeCliArgs({
      modelId: 'claude-opus-5-5',
      effort: 'high',
      sessionId: null,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS, useValkadeSubagents: true },
      workspaceNotes: [],
      subagentsEnabled: false,
    });
    expect((offArgs[offArgs.indexOf('--disallowedTools') + 1] ?? '').split(',')).not.toContain('Agent');
  });

  it('bridges ValkAde sub-agent tools and disables native Agent when useValkadeSubagents is on', () => {
    const args = buildClaudeCliArgs({
      modelId: 'claude-opus-5-5',
      effort: 'high',
      sessionId: null,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS, useValkadeSubagents: true },
      workspaceNotes: [],
      mcpConfigPath: '/tmp/valkade-mcp.json',
      mcpBridgeAttached: true,
      subagentsEnabled: true,
    });
    const allowed = args[args.indexOf('--allowedTools') + 1] ?? '';
    expect(allowed).toContain('mcp__valkade__spawn_subagent');
    expect(allowed).toContain('mcp__valkade__wait_for_subagents');
    expect(allowed).toContain('mcp__valkade__stop_subagent');
    const disallowed = args[args.indexOf('--disallowedTools') + 1] ?? '';
    expect(disallowed).toContain('Agent');
    const sysPrompt = args[args.indexOf('--append-system-prompt') + 1] ?? '';
    expect(sysPrompt).toContain('spawn_subagent');
  });

  it('enforces sub-agent role tool groups, --no-session-persistence, and --strict-mcp-config', () => {
    const args = buildClaudeCliArgs({
      modelId: 'claude-sonnet-5-5',
      effort: 'low',
      sessionId: 'should-not-resume',
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: true,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
      workspaceNotes: [],
      mcpConfigPath: '/tmp/valkade-mcp.json',
      mcpBridgeAttached: true,
      subagent: {
        parentConversationId: 'parent-1',
        parentTurnId: 'turn-1',
        name: 'Explorer',
        role: {
          name: 'Explorer',
          readOnly: true,
          tools: ['read', 'search'],
          instructions: 'Focus on public APIs only.',
        },
      },
    });
    expect(args).toContain('--no-session-persistence');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--permission-prompt-tool');
    expect(args).toContain('--strict-mcp-config');
    // Not `plan`: its prompt would tell the sub-agent to finish with `ExitPlanMode`, which it lacks.
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('manual');
    const disallowed = (args[args.indexOf('--disallowedTools') + 1] ?? '').split(',');
    expect(disallowed).toContain('Agent');
    expect(disallowed).toContain('ExitPlanMode');
    expect(disallowed).toContain('AskUserQuestion');
    expect(disallowed).toContain('Edit');
    expect(disallowed).toContain('Bash');
    expect(disallowed).toContain('WebSearch');
    expect(disallowed).toContain('LSP');
    expect(disallowed).toContain('mcp__valkade__propose_theme');
    expect(disallowed).toContain('mcp__valkade__spawn_subagent');
    expect(disallowed).not.toContain('Read');
    expect(disallowed).not.toContain('Grep');
    const allowed = args[args.indexOf('--allowedTools') + 1] ?? '';
    expect(allowed).toContain('mcp__valkade__retrieve_workspace_semantic');
    expect(allowed).not.toContain('mcp__valkade__lsp_get_diagnostics');
    const sysPrompt = args[args.indexOf('--append-system-prompt') + 1] ?? '';
    expect(sysPrompt).toContain('Role instructions (Explorer):');
    expect(sysPrompt).toContain('Focus on public APIs only.');
  });

  it('starts Plan-mode main turns in plan mode with rename gated at runtime instead of disallowed', () => {
    const base = {
      modelId: 'claude-opus-5-5',
      effort: 'high',
      sessionId: null,
      applyMode: true,
      composerMode: 'plan',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
      workspaceNotes: [],
      mcpConfigPath: '/tmp/valkade-mcp.json',
      mcpBridgeAttached: true,
    };
    const args = buildClaudeCliArgs({ ...base, autoApplyMode: false });
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
    // Auto Run may be turned on while Claude plans, so the approved plan can always switch to it.
    expect(args).toContain('--allow-dangerously-skip-permissions');
    // Without a named prompt tool, `-p` sessions drop `AskUserQuestion` and `ExitPlanMode` entirely.
    expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('stdio');
    const disallowed = (args[args.indexOf('--disallowedTools') + 1] ?? '').split(',');
    expect(disallowed).not.toContain('mcp__valkade__lsp_rename_symbol');
    expect(disallowed).not.toContain('ExitPlanMode');
    expect(disallowed).not.toContain('Edit');
    const sysPrompt = args[args.indexOf('--append-system-prompt') + 1] ?? '';
    expect(sysPrompt).toContain('`lsp_rename_symbol` (once the user approves your plan)');
    expect(sysPrompt).toContain('`lsp_navigate`');
    expect(sysPrompt).not.toContain('`lsp_find_implementations`');
    expect(sysPrompt).not.toContain('`lsp_call_hierarchy`');
    expect(sysPrompt).not.toContain('`lsp_type_hierarchy`');
    expect(args[args.indexOf('--allowedTools') + 1] ?? '').toContain('mcp__valkade__lsp_navigate');

    // With Auto Run on, the approved plan switches to bypassPermissions, which must be allowed up front.
    const autoArgs = buildClaudeCliArgs({ ...base, autoApplyMode: true });
    expect(autoArgs[autoArgs.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(autoArgs).toContain('--allow-dangerously-skip-permissions');
  });

  it('lets Plan-mode research sub-agents run approved shell commands unless their role is read-only', () => {
    const base = {
      modelId: 'claude-sonnet-5-5',
      effort: 'low',
      sessionId: null,
      applyMode: false,
      autoApplyMode: false,
      composerMode: 'ask',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
      workspaceNotes: [],
    };
    const args = buildClaudeCliArgs({
      ...base,
      subagent: { parentConversationId: 'p', parentTurnId: 't', name: 'Scout', role: null, planResearch: true },
    });
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('manual');
    const disallowed = (args[args.indexOf('--disallowedTools') + 1] ?? '').split(',');
    expect(disallowed).toContain('Edit');
    expect(disallowed).toContain('Write');
    expect(disallowed).toContain('EnterPlanMode');
    expect(disallowed).not.toContain('Bash');
    expect(disallowed).not.toContain('PowerShell');
    const bridged = buildClaudeCliArgs({
      ...base,
      mcpConfigPath: '/tmp/valkade-mcp.json',
      mcpBridgeAttached: true,
      subagent: { parentConversationId: 'p', parentTurnId: 't', name: 'Scout', role: null, planResearch: true },
    });
    expect(bridged[bridged.indexOf('--allowedTools') + 1]).toContain('mcp__valkade__check_user_terminals');
    expect((bridged[bridged.indexOf('--disallowedTools') + 1] ?? '').split(',')).not.toContain(
      'mcp__valkade__check_user_terminals',
    );
    const researchCfg = buildValkadeMcpConfig({
      url: 'http://x',
      token: 't',
      sessionId: 's',
      workspaceRoot: null,
      applyMode: false,
      isSubagent: true,
      planResearch: true,
    });
    expect(researchCfg.mcpServers['valkade']?.headers['X-Valkade-Plan-Research']).toBe('1');
    const sysPrompt = args[args.indexOf('--append-system-prompt') + 1] ?? '';
    expect(sysPrompt).toContain('The main agent is in Plan mode');
    expect(sysPrompt).toContain('The user approves each shell command');

    const roleArgs = buildClaudeCliArgs({
      ...base,
      subagent: {
        parentConversationId: 'p',
        parentTurnId: 't',
        name: 'Reader',
        role: { name: 'Reader', readOnly: true, tools: ['read', 'search', 'commands'], instructions: '' },
        planResearch: true,
      },
    });
    expect((roleArgs[roleArgs.indexOf('--disallowedTools') + 1] ?? '').split(',')).toContain('Bash');

    // Read-only sub-agents of a non-planning parent keep no shell and get no Plan-mode note.
    const plainArgs = buildClaudeCliArgs({
      ...base,
      subagent: { parentConversationId: 'p', parentTurnId: 't', name: 'Scout', role: null },
    });
    expect((plainArgs[plainArgs.indexOf('--disallowedTools') + 1] ?? '').split(',')).toContain('Bash');
    expect(plainArgs[plainArgs.indexOf('--append-system-prompt') + 1] ?? '').not.toContain('Plan mode');
  });

  it("builds approval cards from the CLI's own wording, and never offers session-wide allow for risky ones", () => {
    const plain = buildAcceptCommandFromControl('req-1', 'Bash', { command: 'git status' });
    expect(plain).toMatchObject({
      title: 'Claude Code wants to run command',
      confirmSessionLabel: 'Allow Bash this session',
      commandText: 'git status',
    });
    expect(plain.riskLevel).toBeUndefined();

    const risky = buildAcceptCommandFromControl(
      'req-2',
      'Bash',
      { command: 'rm -rf build' },
      {
        title: 'Claude wants to delete files',
        description: 'Remove the build folder',
        decision_reason: '[33mDeletes files outside the project[0m',
        default_to_no: true,
        blocked_path: 'C:\build',
      },
    );
    expect(risky).toMatchObject({
      title: 'Claude wants to delete files',
      message: 'Remove the build folder',
      riskAssessmentStatus: 'ok',
      riskLevel: 'high',
      riskDescription: 'Deletes files outside the project',
    });
    expect(risky.confirmSessionLabel).toBeUndefined();
    expect(risky.details).toContain('Outside allowed folders: C:\build');

    const noRule = buildAcceptCommandFromControl('req-3', 'Write', {}, { suppress_always_allow_rule: true, decision_reason: 'Edits a settings file' });
    expect(noRule.confirmSessionLabel).toBeUndefined();
    expect(noRule).toMatchObject({ riskLevel: 'medium', riskDescription: 'Edits a settings file' });
  });

  it('builds a plan approval card from ExitPlanMode markdown', () => {
    const planFilePath = path.join(tmpdir(), 'plans', 'add-retries.md');
    const card = buildPlanConfirmFromControl('req-plan', {
      plan: '# Add retries\n\n1. Wrap fetch\n2. Add tests',
      planFilePath,
    });
    expect(card).toMatchObject({
      requestId: 'req-plan',
      title: 'Add retries',
      markdown: '# Add retries\n\n1. Wrap fetch\n2. Add tests',
      planFilePath,
      confirmLabel: 'Approve plan',
      cancelLabel: 'Keep planning',
      steps: ['Wrap fetch', 'Add tests'],
    });
    const empty = buildPlanConfirmFromControl('req-empty', { planFilePath: 'relative/plan.md' });
    expect(empty.title).toBe('Claude Code plan');
    expect(empty.markdown).toBeUndefined();
    expect(empty.planFilePath).toBeUndefined();
    expect(empty.steps).toEqual([]);
    expect(empty.message).toContain('Approve');
  });

  it('builds manual + host permission-prompt args in Editor mode when routeApprovals is enabled', () => {
    const args = buildClaudeCliArgs({
      modelId: 'claude-opus-4-6',
      effort: 'max',
      sessionId: null,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: true,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS, routeApprovals: true },
      workspaceNotes: [],
    });
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('manual');
    expect(args[args.indexOf('--permission-prompts') + 1]).toBe('host');
    const disallowed = args[args.indexOf('--disallowedTools') + 1] ?? '';
    expect(disallowed).toBe('CronCreate');
  });

  it('passes --autocompact and fastMode settings only when enabled and supported', () => {
    const opusArgs = buildClaudeCliArgs({
      modelId: 'claude-opus-5-5',
      effort: 'high',
      sessionId: null,
      applyMode: true,
      autoApplyMode: true,
      composerMode: 'agent',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS, autoCompact: '300k', fastMode: true },
      workspaceNotes: [],
    });
    expect(opusArgs[opusArgs.indexOf('--autocompact') + 1]).toBe('300k');
    expect(opusArgs[opusArgs.indexOf('--settings') + 1]).toBe('{"fastMode":true}');

    const sonnetArgs = buildClaudeCliArgs({
      modelId: 'claude-sonnet-5-5',
      effort: 'medium',
      sessionId: null,
      applyMode: true,
      autoApplyMode: true,
      composerMode: 'agent',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS, autoCompact: 'auto', fastMode: true },
      workspaceNotes: [],
    });
    expect(sonnetArgs).not.toContain('--autocompact');
    expect(sonnetArgs).not.toContain('--settings');
  });

  it('parses rate limit reset durations', () => {
    const now = 1_700_000_000_000;
    expect(parseClaudeRateLimitReset('Normal error', now).limited).toBe(false);
    const res = parseClaudeRateLimitReset('5-hour usage limit reached; resets in 1h 30m', now);
    expect(res.limited).toBe(true);
    expect(res.resetAt).toBe(now + 90 * 60_000);
    // "5 hour" window label must not be mistaken for a 5-hour countdown when actual reset is in minutes.
    const resMins = parseClaudeRateLimitReset('Your 5 hour usage limit resets in 20 minutes.', now);
    expect(resMins.limited).toBe(true);
    expect(resMins.resetAt).toBe(now + 20 * 60_000);
  });

  it('streams text, tool pills, approval cards, AskUserQuestion, and token usage end-to-end', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);

    const emitted: ParsedAgentStreamPayload[] = [];
    const controller = new AbortController();
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false };

    const turnPromise = runClaudeCliChatTurn({
      conversationId: 'conv-1',
      userMessageId: 'msg-1',
      message: 'Check status',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: controller.signal,
      emit: (p) => {
        emitted.push(p);
        if (p.type === 'accept_command') {
          expect(hasPendingClaudeCliApproval('conv-1', p.acceptCommand.requestId)).toBe(true);
          resolveClaudeCliApproval('conv-1', p.acceptCommand.requestId, 'confirm', '');
        } else if (p.type === 'agent_question') {
          expect(hasPendingClaudeCliQuestion('conv-1', p.agentQuestion.requestId)).toBe(true);
          const q = p.agentQuestion.questions[0]!;
          resolveClaudeCliQuestion('conv-1', p.agentQuestion.requestId, 'submit', [
            { questionId: q.id, optionId: q.options[0]!.id },
          ]);
        }
      },
    });

    // Wait for the spawn, then feed NDJSON events from Claude Code.
    await spawned;
    fake.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-abc' })}\n`);
    fake.stdout.write(
      `${JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Checking...' } },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-bash-1',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' } },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-q-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          input: {
            questions: [
              {
                question: 'Which mode?',
                options: [{ label: 'Fast' }, { label: 'Thorough' }],
              },
            ],
          },
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-edit-1',
              name: 'Edit',
              input: { file_path: 'src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' },
            },
          ],
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu-edit-1', content: 'Edited src/app.ts', is_error: false }],
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'All good!' } },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'sid-abc',
        usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 500 },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 30));
    fake.finish(0);

    const outcome = await turnPromise;
    expect(outcome).toBe('completed');
    expect(emitted.some((e) => e.type === 'chunk' && e.streamTag === 'thinking')).toBe(true);
    expect(emitted.some((e) => e.type === 'chunk' && e.delta === 'All good!')).toBe(true);
    expect(emitted.some((e) => e.type === 'accept_command')).toBe(true);
    expect(emitted.some((e) => e.type === 'agent_question')).toBe(true);
    expect(emitted.some((e) => e.type === 'token_usage' && e.outputTokens === 300)).toBe(true);
    const editDone = emitted.find(
      (e) => e.type === 'status' && e.status.id === 'tu-edit-1' && e.status.state === 'complete',
    );
    expect(editDone && editDone.type === 'status' ? editDone.status.source : '').toBe('tool');
    expect(editDone && editDone.type === 'status' ? editDone.status.label : '').toBe('Edit');
    expect(editDone && editDone.type === 'status' ? editDone.status.toolDiff : '').toContain('-const a = 1;');
    expect(editDone && editDone.type === 'status' ? editDone.status.toolDiff : '').toContain('+const a = 2;');

    // Verify stdin received user prompt + both control_responses.
    const parsedStdin = fake.stdinLines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedStdin[0]?.['type']).toBe('user');
    expect(controlDecision(fake.stdinLines, 'req-bash-1')['behavior']).toBe('allow');
    expect((controlDecision(fake.stdinLines, 'req-q-1')['updatedInput'] as Record<string, unknown>)?.['answers']).toEqual({
      'Which mode?': 'Fast',
    });
  });

  it('wires ValkAde MCP bridge config, auto-allows read-only bridge tools, prompts on mutating ones, and drains theme proposals', async () => {
    const cfg = buildValkadeMcpConfig({
      url: 'http://127.0.0.1:5124/claude-bridge/mcp',
      token: 'secret-tok',
      sessionId: 'conv-mcp',
      workspaceRoot: 'C:\\repo',
      workspaceId: 'ws-1',
      applyMode: true,
    });
    expect(cfg.mcpServers['valkade']?.type).toBe('http');
    expect(cfg.mcpServers['valkade']?.headers['Authorization']).toBe('Bearer secret-tok');
    expect(cfg.mcpServers['valkade']?.headers['X-Valkade-Apply-Mode']).toBe('1');
    expect(cfg.mcpServers['valkade']?.headers['X-Valkade-Allow-Web']).toBeUndefined();
    expect(cfg.mcpServers['valkade']?.headers['X-Valkade-Plan-Mode']).toBeUndefined();
    expect(cfg.mcpServers['valkade']?.headers['X-Valkade-Subagent-Tools']).toBeUndefined();
    const planCfg = buildValkadeMcpConfig({
      url: 'http://127.0.0.1:5124/claude-bridge/mcp',
      token: 'secret-tok',
      sessionId: 'conv-mcp',
      workspaceRoot: null,
      applyMode: true,
      planMode: true,
      subagentTools: false,
    });
    expect(planCfg.mcpServers['valkade']?.headers['X-Valkade-Plan-Mode']).toBe('1');
    expect(planCfg.mcpServers['valkade']?.headers['X-Valkade-Subagent-Tools']).toBe('0');

    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__lsp_get_diagnostics')).toBe(true);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__check_user_terminals')).toBe(true);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__lsp_rename_symbol')).toBe(false);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__propose_theme')).toBe(false);

    // Bridged tool names inherit native ValkAde pill verbs & categories.
    const diagPill = toolPillLabel({
      streamTag: 'tool-trail:1',
      label: 'mcp__valkade__lsp_get_diagnostics',
      text: '',
      toolTarget: 'src/app.ts',
    });
    expect(diagPill.verb).toBe('Diagnostics');
    expect(diagPill.category).toBe('lsp');

    // Ask mode disallows lsp_rename_symbol and browser actions; never passes --strict-mcp-config.
    const askArgs = buildClaudeCliArgs({
      modelId: 'claude-opus-5-5',
      effort: 'high',
      sessionId: null,
      applyMode: false,
      autoApplyMode: false,
      composerMode: 'ask',
      allowWebAccess: false,
      settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS, bridgeWorkspaceTools: true },
      workspaceNotes: [],
      mcpConfigPath: '/tmp/valkade-mcp.json',
    });
    expect(askArgs).toContain('--mcp-config');
    expect(askArgs).not.toContain('--strict-mcp-config');
    expect(askArgs[askArgs.indexOf('--allowedTools') + 1]).toBe(CLAUDE_CLI_BRIDGE_READ_TOOLS.join(','));
    const askDisallowed = askArgs[askArgs.indexOf('--disallowedTools') + 1] ?? '';
    expect(askDisallowed).toContain('mcp__valkade__lsp_rename_symbol');
    expect(askDisallowed).not.toContain('mcp__valkade__screenshot_webpage');

    // End-to-end turn with mocked bridge: read-only auto-allowed, mutating prompted, theme drained.
    const fake = createFakeChildProcess();
    let capturedArgs: string[] = [];
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake, (args) => {
      capturedArgs = [...args];
    });

    const mockTheme: ThemeProposalPayload = {
      version: 1,
      requestId: 'theme-abc',
      title: 'Theme proposal: Midnight Gold',
      summary: 'Dark theme with gold accent',
      theme: { version: 1, id: 'midnight-gold', name: 'Midnight Gold', mode: 'dark', tokens: {}, groups: {} },
      warnings: [],
    };
    let drainedOnce = false;
    setClaudeCliBridgeForTests({
      bridgeUrl: 'http://127.0.0.1:5124/claude-bridge/mcp',
      sidecarToken: 'tok-123',
      drainEvents: async () => {
        if (drainedOnce) {
          return [];
        }
        drainedOnce = true;
        return [{ type: 'theme_proposal', themeProposal: mockTheme }];
      },
    });

    const emitted: ParsedAgentStreamPayload[] = [];
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: true };

    const turnPromise = runClaudeCliChatTurn({
      conversationId: 'conv-mcp',
      userMessageId: 'msg-mcp',
      message: 'Check diagnostics and design a theme',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceId: 'ws-1',
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        emitted.push(p);
        if (p.type === 'accept_command') {
          resolveClaudeCliApproval('conv-mcp', p.acceptCommand.requestId, 'confirm', '');
        }
      },
    });

    await spawned;
    // Read-only bridge control_request should be auto-allowed WITHOUT emitting accept_command.
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-lsp-1',
        request: { subtype: 'can_use_tool', tool_name: 'mcp__valkade__lsp_get_diagnostics', input: { relative_path: 'src/a.ts' } },
      })}\n`,
    );
    // Mutating bridge control_request MUST emit accept_command.
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-theme-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'mcp__valkade__propose_theme',
          input: { theme: { name: 'Midnight Gold' } },
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-theme-1',
              name: 'mcp__valkade__propose_theme',
              input: { theme: { name: 'Midnight Gold' } },
            },
          ],
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu-theme-1', content: 'Proposed theme "Midnight Gold"', is_error: false }],
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'sid-mcp',
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 30));
    fake.finish(0);

    const outcome = await turnPromise;
    expect(outcome).toBe('completed');
    expect(capturedArgs).toContain('--mcp-config');

    const approvalCards = emitted.filter((e) => e.type === 'accept_command');
    expect(approvalCards).toHaveLength(1);
    expect(approvalCards[0]?.type === 'accept_command' ? approvalCards[0].acceptCommand.requestId : '').toBe('req-theme-1');

    expect(controlDecision(fake.stdinLines, 'req-lsp-1')['behavior']).toBe('allow');

    const themeEvents = emitted.filter((e) => e.type === 'theme_proposal');
    expect(themeEvents).toHaveLength(1);
    expect(themeEvents[0]?.type === 'theme_proposal' ? themeEvents[0].themeProposal.theme.name : '').toBe('Midnight Gold');
  });

  it('embeds attached workspace images and inline image_url blocks while blocking path traversal', async () => {
    expect(claudeCliReasoningCaps().vision).toBe(true);

    const ws = await fs.mkdtemp(path.join(tmpdir(), 'valkade-claude-img-'));
    try {
      const assetsDir = path.join(ws, 'assets');
      await fs.mkdir(assetsDir, { recursive: true });
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await fs.writeFile(path.join(assetsDir, 'mockup.png'), pngBytes);

      const content = await buildClaudeUserMessageContent(
        'Describe these images',
        [
          { type: 'text', text: 'Describe these images' },
          {
            type: 'text',
            text: 'Attached image: assets/mockup.png (use read_workspace_image with relative_path="assets/mockup.png" for visual analysis)',
          },
          {
            type: 'text',
            text: 'Attached image: ../outside.png (use read_workspace_image with relative_path="../outside.png" for visual analysis)',
          },
          {
            type: 'image_url',
            image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' },
          },
        ],
        ws,
      );

      expect(Array.isArray(content)).toBe(true);
      const blocks = content as Array<Record<string, unknown>>;
      const images = blocks.filter((b) => b['type'] === 'image');
      expect(images).toHaveLength(2);
      expect(images[0]?.['source']).toEqual({
        type: 'base64',
        media_type: 'image/png',
        data: pngBytes.toString('base64'),
      });
      expect(images[1]?.['source']).toEqual({
        type: 'base64',
        media_type: 'image/jpeg',
        data: '/9j/4AAQ',
      });
      // Path traversal must not inline bytes.
      expect(blocks.some((b) => b['type'] === 'text' && b['text'] === 'Attached image: ../outside.png')).toBe(true);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it('generates conversation titles through Claude Code CLI with billing guard and --no-session-persistence', async () => {
    expect(sanitizeClaudeSuggestedTitle('"Fix Login Timeout Bug"\nExtra details')).toBe('Fix Login Timeout Bug');

    const fake = createFakeChildProcess();
    let capturedArgs: string[] = [];
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake, (args, opts) => {
      capturedArgs = [...args];
      capturedEnv = opts?.env;
    });

    const provider = createPinnedClaudeCliProvider();
    const titlePromise = suggestClaudeCliConversationTitle({
      messages: [
        { role: 'user', text: 'How do I fix the semantic search timeout in ValkAde?' },
        { role: 'assistant', text: 'Skip .venv and .git in walk.py so it only indexes source files.' },
      ],
      provider,
    });

    await spawned;
    fake.stdout.write('"Fix Semantic Search Indexing Timeout"\n');
    fake.finish(0);

    const title = await titlePromise;
    expect(title).toBe('Fix Semantic Search Indexing Timeout');
    expect(capturedArgs).toContain('--no-session-persistence');
    expect(capturedArgs[capturedArgs.indexOf('--tools') + 1]).toBe('');
    expect(capturedArgs[capturedArgs.indexOf('--output-format') + 1]).toBe('text');
    expect(capturedEnv?.['ANTHROPIC_API_KEY']).toBeUndefined();
  });

  it('keeps Claude Code from remembering in its own files in the assistant, and only there', async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'claude-memory-'));
    openConversationsDbForTests(path.join(dir, 'conversations.sqlite'));
    const memoryFlagFor = async (conversationId: string): Promise<string | undefined> => {
      const fake = createFakeChildProcess();
      let env: NodeJS.ProcessEnv | undefined;
      configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
      const spawned = attachFakeSpawn(fake, (_args, opts) => {
        env = opts?.env;
      });
      const controller = new AbortController();
      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false };
      const turn = runClaudeCliChatTurn({
        conversationId,
        userMessageId: 'msg-memory',
        message: 'Hello',
        provider,
        applyMode: true,
        autoApplyMode: false,
        composerMode: 'agent',
        allowWebAccess: false,
        workspaceId: null,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: controller.signal,
        emit: () => undefined,
      });
      await spawned;
      controller.abort();
      fake.finish(0);
      await turn;
      return env?.['CLAUDE_CODE_DISABLE_AUTO_MEMORY'];
    };
    try {
      expect(await memoryFlagFor('valkade-assistant')).toBe('1');
      expect(await memoryFlagFor('conv-1')).toBeUndefined();
    } finally {
      closeConversationsDbForTests();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('aborts cleanly without deadlocking when a pending approval card is unanswered and removes temp MCP config', async () => {
    const fake = createFakeChildProcess();
    let mcpPath = '';
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake, (args) => {
      const idx = args.indexOf('--mcp-config');
      if (idx >= 0) {
        mcpPath = args[idx + 1] ?? '';
      }
    });
    setClaudeCliBridgeForTests({
      bridgeUrl: 'http://127.0.0.1:5124/claude-bridge/mcp',
      sidecarToken: 'tok-abort-test',
    });

    const controller = new AbortController();
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: true };

    let sawCard = false;
    const turnPromise = runClaudeCliChatTurn({
      conversationId: 'conv-abort-pending',
      userMessageId: 'msg-abort',
      message: 'Run something',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: controller.signal,
      emit: (p) => {
        if (p.type === 'accept_command') {
          sawCard = true;
          // User clicks Stop while approval card is waiting; process exits shortly after.
          controller.abort();
          setTimeout(() => fake.finish(1), 5);
        }
      },
    });

    await spawned;
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-stuck-1',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf tmp' } },
      })}\n`,
    );

    const outcome = await turnPromise;
    expect(sawCard).toBe(true);
    expect(outcome).toBe('aborted');
    expect(hasPendingClaudeCliApproval('conv-abort-pending', 'req-stuck-1')).toBe(false);
    expect(mcpPath).toBeTruthy();
    await expect(fs.stat(mcpPath)).rejects.toThrow();
  });

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition in claude-cli-runner.spec');
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Resolves once the runner has spawned the fake and attached its listeners (writing earlier races slow CI). */
function attachFakeSpawn(
  fake: ReturnType<typeof createFakeChildProcess>,
  onSpawn?: (args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => void,
): Promise<void> {
  return new Promise<void>((resolve) => {
    setClaudeCliSpawnForTests(((_cmd: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      onSpawn?.(args, opts);
      setImmediate(resolve);
      return fake.child;
    }) as unknown as typeof import('child_process').spawn);
  });
}

  it('auto-denies AskUserQuestion and tracks per-tool file journals on sub-agent turns', async () => {
    const tmpWs = await fs.mkdtemp(path.join(tmpdir(), 'valkade-subagent-ws-'));
    const targetFile = path.join(tmpWs, 'notes.txt');
    await fs.writeFile(targetFile, 'before\n', 'utf-8');

    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);

    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };

    const emitted: ParsedAgentStreamPayload[] = [];
    const summaryPromise = runClaudeCliTurnWithSummary({
      conversationId: 'child-sub-1',
      userMessageId: 'parent-turn-9',
      message: 'Update notes.txt',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      subagent: {
        parentConversationId: 'parent-9',
        parentTurnId: 'parent-turn-9',
        name: 'Editor',
        role: { name: 'Editor', readOnly: false, tools: ['read', 'edit'], instructions: '' },
      },
      workspaceRoot: tmpWs,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => emitted.push(p),
    });

    await spawned;
    // Sub-agent attempts AskUserQuestion -> must be denied immediately without emitting an agent_question card.
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-q-sub',
        request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Hi?' }] } },
      })}\n`,
    );
    // Sub-agent edits notes.txt
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-edit-1',
              name: 'Edit',
              input: { file_path: targetFile, old_string: 'before', new_string: 'after' },
            },
          ],
        },
      })}\n`,
    );
    await waitForCondition(() => emitted.some((e) => e.type === 'status' && e.status.id === 'tu-edit-1'));
    await fs.writeFile(targetFile, 'after\n', 'utf-8');
    fake.stdout.write(
      `${JSON.stringify({
        type: 'result',
        result: 'Updated notes.txt cleanly.',
        is_error: false,
      })}\n`,
    );
    fake.finish(0);

    const summary = await summaryPromise;
    expect(summary.outcome).toBe('completed');
    expect(summary.finalText).toBe('Updated notes.txt cleanly.');
    expect(summary.touchedPaths).toEqual(['notes.txt']);
    expect(emitted.some((e) => e.type === 'agent_question')).toBe(false);
    expect(controlDecision(fake.stdinLines, 'req-q-sub')['behavior']).toBe('deny');
    const journalEvent = emitted.find((e) => e.type === 'file_journal');
    expect(journalEvent).toMatchObject({
      type: 'file_journal',
      fileJournal: {
        userMessageId: 'parent-turn-9',
        relativePath: 'notes.txt',
        op: 'modify',
        beforeContent: 'before\n',
      },
    });
    await fs.rm(tmpWs, { recursive: true, force: true });
  });

  it('auto-allows mcp__valkade__spawn_subagent on main turns and attaches subagent ref to the pill', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    setClaudeCliBridgeForTests({
      bridgeUrl: 'http://127.0.0.1:5124/claude-bridge/mcp',
      sidecarToken: 'tok-subagent-pill',
      drainEvents: async () => [
        { type: 'subagent_spawned', subagent: { conversationId: 'child-xyz999', name: 'Researcher' } },
      ],
    });

    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = {
      ...DEFAULT_CLAUDE_CLI_SETTINGS,
      captureTurnDiffs: false,
      bridgeWorkspaceTools: true,
      useValkadeSubagents: true,
    };
    const emitted: ParsedAgentStreamPayload[] = [];

    const turnPromise = runClaudeCliChatTurn({
      conversationId: 'parent-main-1',
      userMessageId: 'msg-1',
      message: 'Delegate research',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      subagentsEnabled: true,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => emitted.push(p),
    });

    await spawned;
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-spawn-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'mcp__valkade__spawn_subagent',
          input: { name: 'Researcher', task: 'Check docs' },
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-spawn-1',
              name: 'mcp__valkade__spawn_subagent',
              input: { name: 'Researcher', task: 'Check docs' },
            },
          ],
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-spawn-1',
              content: 'Started sub-agent `Researcher` in the background (id child-xyz999).',
              is_error: false,
            },
          ],
        },
      })}\n`,
    );
    fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Done.', is_error: false })}\n`);
    fake.finish(0);

    const outcome = await turnPromise;
    expect(outcome).toBe('completed');
    expect(controlDecision(fake.stdinLines, 'req-spawn-1')['behavior']).toBe('allow');
    const completedPill = emitted.find(
      (e) => e.type === 'status' && e.status.id === 'tu-spawn-1' && e.status.state === 'complete',
    );
    expect(completedPill).toMatchObject({
      type: 'status',
      status: {
        id: 'tu-spawn-1',
        label: 'mcp__valkade__spawn_subagent',
        subagent: { conversationId: 'child-xyz999', name: 'Researcher' },
      },
    });
  });

  it('routes Plan-mode ExitPlanMode to a plan card, switches mode on approval, and gates rename until then', async () => {
    const planFile = path.join(await fs.mkdtemp(path.join(tmpdir(), 'valkade-claude-plans-')), 'add-retries.md');
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    const approvedSessions: string[] = [];
    setClaudeCliBridgeForTests({
      bridgeUrl: 'http://127.0.0.1:5124/claude-bridge/mcp',
      sidecarToken: 'tok-plan',
      drainEvents: async () => [],
      planApproved: async (sid) => {
        approvedSessions.push(sid);
      },
    });

    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: true };
    const emitted: ParsedAgentStreamPayload[] = [];

    const turnPromise = runClaudeCliChatTurn({
      conversationId: 'conv-plan',
      userMessageId: 'msg-1',
      message: 'Add retries',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'plan',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        emitted.push(p);
        if (p.type === 'plan_confirm') {
          expect(hasPendingClaudeCliApproval('conv-plan', p.planConfirm.requestId)).toBe(true);
          resolveClaudeCliApproval('conv-plan', p.planConfirm.requestId, 'confirm', '');
        } else if (p.type === 'accept_command') {
          resolveClaudeCliApproval('conv-plan', p.acceptCommand.requestId, 'confirm', '');
        }
      },
    });

    await spawned;
    const control = (id: string, tool: string, input: Record<string, unknown>): void => {
      fake.stdout.write(
        `${JSON.stringify({
          type: 'control_request',
          request_id: id,
          request: { subtype: 'can_use_tool', tool_name: tool, input },
        })}\n`,
      );
    };
    const renameInput = { symbol: 'fetchData', new_name: 'fetchWithRetry', relative_path: 'src/api.ts' };
    control('req-rename-early', 'mcp__valkade__lsp_rename_symbol', renameInput);
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-agent-1',
              name: 'Agent',
              input: { subagent_type: 'Explore', description: 'Find fetch callers', prompt: 'Find callers' },
            },
          ],
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 15));
    control('req-exit-plan', 'ExitPlanMode', {
      plan: '# Add retries\n\n## Steps\n1. Wrap fetch\n2. Add tests',
      planFilePath: planFile,
    });
    await new Promise((r) => setTimeout(r, 15));
    control('req-rename-late', 'mcp__valkade__lsp_rename_symbol', renameInput);
    await new Promise((r) => setTimeout(r, 15));
    // After approval Claude Code tracks the run with its task tools; the dock follows them.
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tu-task-1', name: 'TaskCreate', input: { subject: 'Wrap fetch' } }] },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-task-1', content: 'Task #1 created successfully: Wrap fetch' }] },
        tool_use_result: { task: { id: '1', subject: 'Wrap fetch' } },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tu-task-2', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }],
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-task-2', content: 'Updated task #1 status' }] },
        tool_use_result: { success: true, taskId: '1', statusChange: { from: 'pending', to: 'completed' } },
      })}\n`,
    );
    fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Done.', is_error: false })}\n`);
    fake.finish(0);

    expect(await turnPromise).toBe('completed');
    const responseFor = (id: string): Record<string, unknown> => controlDecision(fake.stdinLines, id);

    expect(responseFor('req-rename-early')['behavior']).toBe('deny');
    expect(String(responseFor('req-rename-early')['message'])).toContain('approves your plan');

    const planCard = emitted.find((e) => e.type === 'plan_confirm');
    expect(planCard).toMatchObject({
      type: 'plan_confirm',
      planConfirm: {
        requestId: 'req-exit-plan',
        title: 'Add retries',
        steps: ['Wrap fetch', 'Add tests'],
        planFilePath: planFile,
        feedbackPlaceholder: expect.stringContaining('What should change'),
      },
    });
    // The reported plan's folder becomes readable (read-only) for the preview tab.
    expect(isClaudeCliPlanFile(planFile)).toBe(true);

    // Plan dock: Discover → Plan (parsed steps, awaiting approval) → Run (tasks) → complete.
    const planners = emitted.flatMap((e) => (e.type === 'planner_progress' ? [e.planner] : []));
    expect(planners[0]).toMatchObject({ phase: 'discovery', steps: [] });
    expect(planners.find((p) => p.phase === 'planning')).toMatchObject({
      planReady: true,
      steps: [
        { text: 'Wrap fetch', state: 'pending' },
        { text: 'Add tests', state: 'pending' },
      ],
    });
    expect(planners.some((p) => p.phase === 'executing' && p.steps[0]?.id === 'task-1')).toBe(true);
    expect(planners[planners.length - 1]).toMatchObject({
      phase: 'complete',
      steps: [{ id: 'task-1', text: 'Wrap fetch', state: 'complete' }],
    });
    expect(emitted.some((e) => e.type === 'accept_command' && e.acceptCommand.requestId === 'req-exit-plan')).toBe(
      false,
    );
    expect(approvedSessions).toEqual(['conv-plan']);
    expect(responseFor('req-exit-plan')).toMatchObject({
      behavior: 'allow',
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    });

    // After approval the rename goes through the normal approval card.
    expect(emitted.some((e) => e.type === 'accept_command' && e.acceptCommand.requestId === 'req-rename-late')).toBe(
      true,
    );
    expect(responseFor('req-rename-late')['behavior']).toBe('allow');

    expect(formatClaudeToolLabel('Task')).toBe('Sub-agent');
    const agentPill = emitted.find((e) => e.type === 'status' && e.status.id === 'tu-agent-1');
    expect(agentPill && agentPill.type === 'status' ? agentPill.status.detail : '').toBe('Explore: Find fetch callers');
  });

  it('shows Agent-mode task checklists and carries tasks into later turns until the conversation is cleared', async () => {
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });

    const runTurn = async (lines: Record<string, unknown>[]): Promise<ParsedAgentStreamPayload[]> => {
      const fake = createFakeChildProcess();
      const spawned = attachFakeSpawn(fake);
      const emitted: ParsedAgentStreamPayload[] = [];
      const turn = runClaudeCliChatTurn({
        conversationId: 'conv-tasks-e2e',
        userMessageId: 'msg',
        message: 'Work',
        provider,
        applyMode: true,
        autoApplyMode: true,
        composerMode: 'agent',
        allowWebAccess: false,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: (p) => emitted.push(p),
      });
      await spawned;
      for (const line of [...lines, { type: 'result', result: 'Ok.', is_error: false }]) {
        fake.stdout.write(`${JSON.stringify(line)}\n`);
      }
      fake.finish(0);
      expect(await turn).toBe('completed');
      return emitted;
    };
    const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name, input }] },
    });
    const toolResult = (id: string, content: string, structured: Record<string, unknown>) => ({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
      tool_use_result: structured,
    });
    const pillDetail = (emitted: ParsedAgentStreamPayload[], id: string): string => {
      const pill = emitted.find((e) => e.type === 'status' && e.status.id === id);
      return pill && pill.type === 'status' ? pill.status.detail : '';
    };
    const planners = (emitted: ParsedAgentStreamPayload[]) =>
      emitted.flatMap((e) => (e.type === 'planner_progress' ? [e.planner] : []));

    // Turn 1: a plain answer emits no checklist; creating tasks does.
    expect(planners(await runTurn([]))).toEqual([]);
    const first = await runTurn([
      toolUse('tu-c1', 'TaskCreate', { subject: 'Wrap fetch', description: 'Retry on failure' }),
      toolResult('tu-c1', 'Task #1 created successfully: Wrap fetch', { task: { id: '1', subject: 'Wrap fetch' } }),
      toolUse('tu-c2', 'TaskCreate', { subject: 'Add tests' }),
      toolResult('tu-c2', 'Task #2 created successfully: Add tests', { task: { id: '2', subject: 'Add tests' } }),
    ]);
    expect(pillDetail(first, 'tu-c1')).toBe('Wrap fetch');
    expect(planners(first).at(-1)).toMatchObject({
      kind: 'tasks',
      phase: 'executing',
      steps: [{ text: 'Wrap fetch' }, { text: 'Add tests' }],
    });
    expect(planners(first).some((p) => p.phase === 'discovery')).toBe(false);

    // Turn 2: updates name tasks from turn 1, and finishing them all completes the checklist.
    const second = await runTurn([
      toolUse('tu-u1', 'TaskUpdate', { taskId: '1', status: 'completed' }),
      toolResult('tu-u1', 'Updated task #1 status', { taskId: '1', statusChange: { from: 'pending', to: 'completed' } }),
      toolUse('tu-u2', 'TaskUpdate', { taskId: '2', status: 'completed' }),
      toolResult('tu-u2', 'Updated task #2 status', { taskId: '2', statusChange: { from: 'pending', to: 'completed' } }),
    ]);
    expect(pillDetail(second, 'tu-u1')).toBe('Wrap fetch → done');
    expect(planners(second).at(-1)).toMatchObject({
      kind: 'tasks',
      phase: 'complete',
      steps: [{ state: 'complete' }, { state: 'complete' }],
    });

    // Clearing the conversation forgets its tasks.
    await runTurn([
      toolUse('tu-c3', 'TaskCreate', { subject: 'Next job' }),
      toolResult('tu-c3', 'Task #3 created successfully: Next job', { task: { id: '3', subject: 'Next job' } }),
    ]);
    clearClaudeCliConversationState('conv-tasks-e2e');
    const afterClear = await runTurn([toolUse('tu-u3', 'TaskUpdate', { taskId: '3', status: 'completed' })]);
    expect(pillDetail(afterClear, 'tu-u3')).toBe('#3 → done');
  });

  it('runs approved plans the way Auto Run says', () => {
    expect(claudeCliPlanApprovalMode(false, true)).toBe('acceptEdits');
    expect(claudeCliPlanApprovalMode(true, true)).toBe('bypassPermissions');
    // Launched unable to bypass (an Agent turn without Auto Run that entered plan mode).
    expect(claudeCliPlanApprovalMode(true, false)).toBe('acceptEdits');
  });

  it('follows Auto Run turned on while Claude was still planning', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    setClaudeCliBridgeForTests({ planApproved: async () => {} });
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };

    const turn = runClaudeCliChatTurn({
      conversationId: 'conv-auto-run',
      userMessageId: 'msg',
      message: 'Plan it',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'plan',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        if (p.type === 'plan_confirm') {
          resolveClaudeCliApproval('conv-auto-run', p.planConfirm.requestId, 'confirm', '');
        }
      },
    });
    await spawned;
    // The user switches Auto Run on before approving.
    setClaudeCliLiveAutoApply('conv-auto-run', true);
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-exit',
        request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: '## Steps\n1. A\n2. B' } },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 15));
    fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Ok.', is_error: false })}\n`);
    fake.finish(0);
    expect(await turn).toBe('completed');
    expect(controlDecision(fake.stdinLines, 'req-exit')).toMatchObject({
      behavior: 'allow',
      updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }],
    });
    clearClaudeCliConversationState('conv-auto-run');
  });

  it('turns an Agent turn into a plan turn when Claude calls EnterPlanMode', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    const entered: string[] = [];
    setClaudeCliBridgeForTests({ planEntered: async (sid) => void entered.push(sid), planApproved: async () => {} });
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const emitted: ParsedAgentStreamPayload[] = [];

    const turn = runClaudeCliChatTurn({
      conversationId: 'conv-enter-plan',
      userMessageId: 'msg',
      message: 'Big refactor',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        emitted.push(p);
        if (p.type === 'plan_confirm') {
          resolveClaudeCliApproval('conv-enter-plan', p.planConfirm.requestId, 'confirm', '');
        }
      },
    });
    await spawned;
    const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
    write({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-enter', name: 'EnterPlanMode', input: {} }] } });
    write({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-enter', content: 'Entered plan mode.' }] } });
    await new Promise((r) => setTimeout(r, 15));
    write({
      type: 'control_request',
      request_id: 'req-rename',
      request: { subtype: 'can_use_tool', tool_name: 'mcp__valkade__lsp_rename_symbol', input: {} },
    });
    write({
      type: 'control_request',
      request_id: 'req-exit',
      request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: '## Steps\n1. A\n2. B' } },
    });
    await new Promise((r) => setTimeout(r, 15));
    write({ type: 'result', result: 'Ok.', is_error: false });
    fake.finish(0);
    expect(await turn).toBe('completed');

    expect(entered).toEqual(['conv-enter-plan']);
    const planners = emitted.flatMap((e) => (e.type === 'planner_progress' ? [e.planner] : []));
    expect(planners[0]).toMatchObject({ phase: 'discovery' });
    expect(planners[0]?.kind).toBeUndefined();
    expect(emitted.some((e) => e.type === 'plan_confirm')).toBe(true);
    expect(controlDecision(fake.stdinLines, 'req-rename')['behavior']).toBe('deny');
    expect(controlDecision(fake.stdinLines, 'req-exit')).toMatchObject({
      behavior: 'allow',
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    });
  });

  it('maps question headers, hints, multi-select, open questions, and skipped answers', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const cards: ParsedAgentStreamPayload[] = [];

    const turn = runClaudeCliChatTurn({
      conversationId: 'conv-questions',
      userMessageId: 'msg',
      message: 'Plan it',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'plan',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        if (p.type !== 'agent_question') return;
        cards.push(p);
        const [scope, name, count] = p.agentQuestion.questions;
        resolveClaudeCliQuestion('conv-questions', p.agentQuestion.requestId, 'submit', [
          { questionId: scope!.id, optionIds: [scope!.options[0]!.id, scope!.options[2]!.id], otherText: 'Docs too' },
          { questionId: count!.id, otherText: '3' },
          // `name` was skipped: no answer sent.
        ]);
        void name;
      },
    });
    await spawned;
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-q',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          input: {
            questions: [
              {
                question: 'Which should this cover?',
                header: 'Scope',
                description: 'Pick what matters most.',
                multiSelect: true,
                options: [{ label: 'Reliability' }, { label: 'Editing' }, { label: 'Undo' }],
              },
              { question: 'What should the app be called?', header: 'Name', kind: 'text', placeholder: 'e.g. Todo' },
              { question: 'How many lists?', kind: 'number', min: 1, max: 9, step: 1, defaultValue: 1 },
            ],
          },
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 15));
    fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Ok.', is_error: false })}\n`);
    fake.finish(0);
    expect(await turn).toBe('completed');

    const card = cards[0]!;
    expect(card.type === 'agent_question' ? card.agentQuestion : null).toMatchObject({
      allowSkip: true,
      questions: [
        { header: 'Scope', hint: 'Pick what matters most.', multiSelect: true, options: [{}, {}, {}] },
        { header: 'Name', inputKind: 'text', placeholder: 'e.g. Todo', options: [] },
        { inputKind: 'number', min: 1, max: 9, step: 1, defaultValue: 1, options: [] },
      ],
    });
    const answers = (controlDecision(fake.stdinLines, 'req-q')['updatedInput'] as Record<string, unknown>)['answers'];
    expect(answers).toEqual({ 'Which should this cover?': 'Reliability, Undo, Docs too', 'How many lists?': '3' });
  });

  it('shows Claude Code sub-agents as sub-agent conversations and keeps input open for background ones', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const emitted: ParsedAgentStreamPayload[] = [];
    const relayed: ParsedAgentStreamPayload[] = [];

    const turn = runClaudeCliChatTurn({
      conversationId: 'conv-native',
      userMessageId: 'msg-native',
      message: 'Find banana',
      provider,
      applyMode: true,
      autoApplyMode: true,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        emitted.push(p);
        if (p.type === 'accept_command') {
          // The card answers under the sub-agent's conversation when one asked (like the renderer does).
          const answerAs = p.acceptCommand.subagent?.conversationId ?? 'conv-native';
          expect(hasPendingClaudeCliApproval(answerAs, p.acceptCommand.requestId)).toBe(true);
          resolveClaudeCliApproval(answerAs, p.acceptCommand.requestId, 'confirm', '');
        }
      },
      relaySubagent: (p) => relayed.push(p),
    });
    await spawned;
    const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
    const tick = () => new Promise((r) => setTimeout(r, 10));
    write({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tu-agent',
            name: 'Agent',
            input: { subagent_type: 'Explore', description: 'Find banana', prompt: 'Grep for banana', run_in_background: true },
          },
        ],
      },
    });
    write({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', task_type: 'local_agent' }] });
    write({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-agent', content: 'Async agent launched successfully.' }] },
    });
    write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Started a search.' }] } });
    write({ type: 'result', result: 'Started a search.', is_error: false });
    await tick();
    // A background agent is still running: input stays open for its approvals.
    expect(fake.child.stdin!.writableEnded).toBe(false);
    // The reply is done but the turn stays open: the renderer queues messages instead of interrupting.
    expect(emitted.filter((e) => e.type === 'background_wait')).toEqual([{ type: 'background_wait', waiting: true }]);

    write({
      type: 'assistant',
      parent_tool_use_id: 'tu-agent',
      message: { content: [{ type: 'text', text: 'Searching…' }, { type: 'tool_use', id: 'tu-grep', name: 'Grep', input: { pattern: 'banana' } }] },
    });
    // The sub-agent's call needs approval: the card names the sub-agent that asked.
    write({
      type: 'control_request',
      request_id: 'req-sub-grep',
      request: { subtype: 'can_use_tool', tool_name: 'Grep', tool_use_id: 'tu-grep', agent_id: 'a1', input: { pattern: 'banana' } },
    });
    await tick();
    write({
      type: 'user',
      parent_tool_use_id: 'tu-agent',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-grep', content: 'fruit.txt' }] },
    });
    write({ type: 'system', subtype: 'task_notification', tool_use_id: 'tu-agent', status: 'completed' });
    write({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Found it in fruit.txt.' }] } });
    write({ type: 'result', result: 'Found it in fruit.txt.', is_error: false });
    await tick();
    expect(fake.child.stdin!.writableEnded).toBe(true);
    expect(emitted.filter((e) => e.type === 'background_wait').map((e) => e.type === 'background_wait' && e.waiting)).toEqual([
      true,
      false,
    ]);
    fake.finish(0);
    expect(await turn).toBe('completed');

    const started = relayed.find((e) => e.type === 'subagent_started');
    expect(started).toMatchObject({
      type: 'subagent_started',
      parentConversationId: 'conv-native',
      parentTurnId: 'msg-native',
      name: 'Explore: Find banana',
      task: 'Grep for banana',
      statusId: 'tu-agent',
      background: true,
    });
    const childId = started && started.type === 'subagent_started' ? started.conversationId : '';
    expect(childId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    const childEvents = relayed.flatMap((e) => (e.type === 'subagent_event' && e.conversationId === childId ? [e.payload] : []));
    expect(childEvents).toEqual([
      { type: 'chunk', delta: 'Searching…' },
      expect.objectContaining({ type: 'status', status: expect.objectContaining({ id: 'tu-grep', state: 'running' }) }),
      expect.objectContaining({ type: 'status', status: expect.objectContaining({ id: 'tu-grep', state: 'complete' }) }),
    ]);
    expect(relayed.filter((e) => e.type === 'subagent_finished')).toEqual([
      { type: 'subagent_finished', conversationId: childId, outcome: 'completed' },
    ]);
    // The sub-agent's own text and tools never land in the main reply.
    const mainText = emitted.flatMap((e) => (e.type === 'chunk' ? [e.delta] : [])).join('');
    expect(mainText).toBe('Started a search.\n\nFound it in fruit.txt.');
    expect(emitted.some((e) => e.type === 'status' && e.status.id === 'tu-grep')).toBe(false);
    const agentPill = emitted.find((e) => e.type === 'status' && e.status.id === 'tu-agent');
    expect(agentPill && agentPill.type === 'status' ? agentPill.status.subagent : undefined).toEqual({
      conversationId: childId,
      name: 'Explore: Find banana',
    });
    const subCard = emitted.find((e) => e.type === 'accept_command' && e.acceptCommand.requestId === 'req-sub-grep');
    expect(subCard && subCard.type === 'accept_command' ? subCard.acceptCommand.subagent : undefined).toEqual({
      conversationId: childId,
      name: 'Explore: Find banana',
    });
    expect(controlDecision(fake.stdinLines, 'req-sub-grep')['behavior']).toBe('allow');
  });

  it("denies browser actions from Claude Code's own sub-agents and asks for the main agent's", async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const cards: string[] = [];

    const turn = runClaudeCliChatTurn({
      conversationId: 'conv-native-browser',
      userMessageId: 'msg-native-browser',
      message: 'Check the dashboard',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      allowBrowserControl: true,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        if (p.type === 'accept_command') {
          cards.push(p.acceptCommand.requestId);
          resolveClaudeCliApproval('conv-native-browser', p.acceptCommand.requestId, 'confirm', '');
        }
      },
      relaySubagent: () => undefined,
    });
    await spawned;
    const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
    write({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'tu-agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Click', prompt: 'Click it' } }],
      },
    });
    write({
      type: 'assistant',
      parent_tool_use_id: 'tu-agent',
      message: { content: [{ type: 'tool_use', id: 'tu-sub-click', name: 'mcp__valkade__browser_click', input: { ref: 'e2' } }] },
    });
    write({
      type: 'control_request',
      request_id: 'req-sub-click',
      request: { subtype: 'can_use_tool', tool_name: 'mcp__valkade__browser_click', tool_use_id: 'tu-sub-click', agent_id: 'a1', input: { ref: 'e2' } },
    });
    write({
      type: 'control_request',
      request_id: 'req-main-click',
      request: { subtype: 'can_use_tool', tool_name: 'mcp__valkade__browser_click', tool_use_id: 'tu-main-click', input: { ref: 'e2' } },
    });
    write({ type: 'result', result: 'Done.', is_error: false });
    await waitForCondition(() => fake.stdinLines.some((l) => l.includes('req-main-click')));
    fake.finish(0);
    expect(await turn).toBe('completed');

    expect(controlDecision(fake.stdinLines, 'req-sub-click')['behavior']).toBe('deny');
    expect(cards).toEqual(['req-main-click']);
    expect(controlDecision(fake.stdinLines, 'req-main-click')['behavior']).toBe('allow');
  });

  it('keeps input open while the reply to finished background agents waits on a question card', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fake = createFakeChildProcess();
      configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
      const spawned = attachFakeSpawn(fake);
      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
      let questionRequestId = '';

      const turn = runClaudeCliChatTurn({
        conversationId: 'conv-bg-question',
        message: 'Explore, then ask me',
        provider,
        applyMode: true,
        autoApplyMode: true,
        composerMode: 'agent',
        allowWebAccess: false,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: (p) => {
          if (p.type === 'agent_question') {
            questionRequestId = p.agentQuestion.requestId;
          }
        },
      });
      await spawned;
      const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
      const tick = () => vi.advanceTimersByTimeAsync(10);
      write({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', task_type: 'local_agent' }] });
      write({ type: 'result', result: 'Exploring.', is_error: false });
      await tick();
      write({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      await tick();
      // Claude answers the finished agent with a question the user takes a while to answer.
      write({ type: 'assistant', message: { content: [{ type: 'text', text: 'One question first.' }] } });
      write({
        type: 'control_request',
        request_id: 'req-bg-q',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          input: { questions: [{ question: 'Which size?', options: [{ label: '8px' }, { label: '6px' }] }] },
        },
      });
      await tick();
      expect(questionRequestId).toBe('req-bg-q');
      await vi.advanceTimersByTimeAsync(60_000);
      // Past the background-reply grace period: input must stay open for the card's answer.
      expect(fake.child.stdin!.writableEnded).toBe(false);

      expect(hasPendingClaudeCliQuestion('conv-bg-question', 'req-bg-q')).toBe(true);
      resolveClaudeCliQuestion('conv-bg-question', 'req-bg-q', 'submit', [{ questionId: 'cc-q-1', optionId: 'cc-q-1-opt-1' }]);
      await tick();
      expect(controlDecision(fake.stdinLines, 'req-bg-q')['behavior']).toBe('allow');
      write({ type: 'result', result: 'Thanks.', is_error: false });
      await tick();
      expect(fake.child.stdin!.writableEnded).toBe(true);
      fake.finish(0);
      expect(await turn).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('denies ExitPlanMode with the user note when they keep planning, and in read-only Ask turns', async () => {
    for (const scenario of ['keep-planning', 'ask'] as const) {
      const fake = createFakeChildProcess();
      configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
      const spawned = attachFakeSpawn(fake);
      const approvedSessions: string[] = [];
      setClaudeCliBridgeForTests({
        planApproved: async (sid) => {
          approvedSessions.push(sid);
        },
      });
      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
      const emitted: ParsedAgentStreamPayload[] = [];

      const turnPromise = runClaudeCliChatTurn({
        conversationId: `conv-${scenario}`,
        userMessageId: 'msg-1',
        message: 'Plan it',
        provider,
        applyMode: scenario !== 'ask',
        autoApplyMode: false,
        composerMode: scenario === 'ask' ? 'ask' : 'plan',
        allowWebAccess: false,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: (p) => {
          emitted.push(p);
          if (p.type === 'plan_confirm') {
            resolveClaudeCliApproval(`conv-${scenario}`, p.planConfirm.requestId, 'cancel', 'Split step 2 first.');
          }
        },
      });

      await spawned;
      fake.stdout.write(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'req-exit',
          request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Do it' } },
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 15));
      fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Ok.', is_error: false })}\n`);
      fake.finish(0);
      expect(await turnPromise).toBe('completed');

      const resp = controlDecision(fake.stdinLines, 'req-exit');
      expect(resp['behavior']).toBe('deny');
      expect(approvedSessions).toEqual([]);
      const lastPlanner = [...emitted].reverse().find((e) => e.type === 'planner_progress');
      if (scenario === 'ask') {
        expect(lastPlanner).toBeUndefined();
        expect(emitted.some((e) => e.type === 'plan_confirm')).toBe(false);
        expect(String(resp['message'])).toContain('read-only');
      } else {
        expect(resp['message']).toBe('Split step 2 first.');
        expect(lastPlanner).toMatchObject({ planner: { phase: 'planning', planReady: false } });
      }
    }
  });

  it('sends Plan-mode research sub-agent shell commands to an approval card instead of denying them', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const emitted: ParsedAgentStreamPayload[] = [];

    const summaryPromise = runClaudeCliTurnWithSummary({
      conversationId: 'child-research',
      userMessageId: 'turn-1',
      message: 'Task from the main agent:\nFind fetch callers',
      provider,
      applyMode: false,
      autoApplyMode: false,
      composerMode: 'ask',
      allowWebAccess: false,
      subagentsEnabled: false,
      subagent: { parentConversationId: 'parent-1', parentTurnId: 'turn-1', name: 'Scout', role: null, planResearch: true },
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => {
        emitted.push(p);
        if (p.type === 'accept_command') {
          resolveClaudeCliApproval('parent-1', p.acceptCommand.requestId, 'confirm', '');
        }
      },
    });

    await spawned;
    for (const [id, tool, input] of [
      ['req-bash', 'Bash', { command: 'git log -5' }],
      ['req-edit', 'Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }],
    ] as const) {
      fake.stdout.write(
        `${JSON.stringify({
          type: 'control_request',
          request_id: id,
          request: { subtype: 'can_use_tool', tool_name: tool, input },
        })}\n`,
      );
    }
    await new Promise((r) => setTimeout(r, 15));
    fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Report.', is_error: false })}\n`);
    fake.finish(0);
    const summary = await summaryPromise;
    expect(summary.outcome).toBe('completed');

    const behaviorFor = (id: string): unknown => controlDecision(fake.stdinLines, id)['behavior'];
    expect(emitted.some((e) => e.type === 'accept_command' && e.acceptCommand.requestId === 'req-bash')).toBe(true);
    expect(behaviorFor('req-bash')).toBe('allow');
    expect(behaviorFor('req-edit')).toBe('deny');
  });

  it('ends the turn when Claude Code lingers after its final reply, and Stop then does not mark it interrupted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const runLingeringTurn = async (conversationId: string, stopAfterReply: boolean) => {
        const fake = createFakeChildProcess();
        // No pid: killProcessTree falls back to child.kill() instead of a real taskkill/SIGTERM.
        const kill = vi.fn(() => true);
        Object.assign(fake.child, { pid: undefined, kill });
        configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
        const spawned = attachFakeSpawn(fake);
        const provider = createPinnedClaudeCliProvider();
        provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
        const controller = new AbortController();
        let settled = false;
        const turn = runClaudeCliChatTurn({
          conversationId,
          message: 'Hi',
          provider,
          applyMode: true,
          autoApplyMode: false,
          composerMode: 'agent',
          allowWebAccess: false,
          workspaceRoot: null,
          workspaceNotes: [],
          signal: controller.signal,
          emit: () => {},
        }).finally(() => {
          settled = true;
        });
        await spawned;
        fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Done.', is_error: false })}
`);
        await vi.advanceTimersByTimeAsync(10);
        expect(fake.child.stdin!.writableEnded).toBe(true);
        // The process (or a descendant holding its pipes) never closes.
        expect(settled).toBe(false);
        if (stopAfterReply) {
          controller.abort();
          (fake.child as unknown as EventEmitter).emit('close', null);
        } else {
          await vi.advanceTimersByTimeAsync(10_000);
          expect(kill).toHaveBeenCalled();
        }
        return turn;
      };

      expect(await runLingeringTurn('conv-linger-exit', false)).toBe('completed');
      expect(await runLingeringTurn('conv-linger-stop', true)).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends promptly for ambient watchers and ignores late control requests after the final result', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fake = createFakeChildProcess();
      const kill = vi.fn(() => true);
      Object.assign(fake.child, { pid: undefined, kill });
      configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
      const spawned = attachFakeSpawn(fake);
      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
      const emitted: ParsedAgentStreamPayload[] = [];

      const turn = runClaudeCliChatTurn({
        conversationId: 'conv-bg-shell-linger',
        message: 'Start dev server',
        provider,
        applyMode: true,
        autoApplyMode: false,
        composerMode: 'agent',
        allowWebAccess: false,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: (p) => emitted.push(p),
      });
      await spawned;
      const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
      write({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'b_srv', task_type: 'local_bash', ambient: true }],
      });
      write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Dev server started.' }] } });
      write({ type: 'result', result: 'Dev server started.', is_error: false });
      // A fast background task finishes right after result and tries to start a follow-up turn
      // with a permission prompt while stdin is already closed: it must neither leak nor deadlock.
      write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Should be ignored.' }] } });
      write({
        type: 'control_request',
        request_id: 'req-late',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo late' } },
      });
      await vi.advanceTimersByTimeAsync(5_500);
      expect(fake.child.stdin!.writableEnded).toBe(true);
      expect(kill).toHaveBeenCalled();
      expect(await turn).toBe('completed');
      expect(emitted.some((e) => e.type === 'accept_command')).toBe(false);
      expect(emitted.filter((e) => e.type === 'chunk').map((e) => (e.type === 'chunk' ? e.delta : '')).join('')).toBe(
        'Dev server started.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  async function startBackgroundTurn(extra: Partial<Parameters<typeof runClaudeCliTurnWithSummary>[0]> = {}) {
    const fake = createFakeChildProcess();
    const kill = vi.fn(() => true);
    Object.assign(fake.child, { pid: undefined, kill });
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const emitted: ParsedAgentStreamPayload[] = [];
    const relayed: ParsedAgentStreamPayload[] = [];
    const controller = new AbortController();
    const turn = runClaudeCliTurnWithSummary({
      conversationId: 'conv-background',
      message: 'Run the tests',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: controller.signal,
      emit: (p) => emitted.push(p),
      relaySubagent: (p) => relayed.push(p),
      ...extra,
    });
    await spawned;
    const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
    const tasks = (...ids: string[]) => write({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: ids.map((task_id) => ({ task_id, task_type: task_id === 'mcp' ? 'mcp_task' : 'local_bash' })),
    });
    const result = (text: string) => write({ type: 'result', result: text, is_error: false });
    return { fake, kill, turn, controller, emitted, relayed, write, tasks, result };
  }

  describe('messages into a running agent', () => {
    const agent = { parentConversationId: 'assistant', parentTurnId: 't', name: 'Scout', role: null, agentKind: 'solo' as const };

    async function startAgent(extra: Parameters<typeof startBackgroundTurn>[0] = {}) {
      let say!: (messageId: string, text: string) => boolean;
      const turn = await startBackgroundTurn({ subagent: agent, onInputOpen: (write) => void (say = write), ...extra });
      const sent = () => turn.fake.stdinLines.map((l) => JSON.parse(l) as { uuid?: string; message?: { content: unknown } });
      /** Claude Code says it read the line it was sent last. */
      const read = () => turn.write({ type: 'user', isReplay: true, uuid: sent().at(-1)!.uuid, message: {} });
      return { ...turn, say, sent, read };
    }

    it('is part of the reply when Claude Code read it before the reply ended', async () => {
      const { fake, turn, say, sent, read, result } = await startAgent();
      expect(say('m1', '  Also *this*\n')).toBe(true);
      expect(sent().at(-1)).toMatchObject({ type: 'user', message: { role: 'user', content: '  Also *this*\n' } });
      read();
      result('Did both.');
      await vi.waitFor(() => expect(fake.child.stdin!.writableEnded).toBe(true));
      expect(say('m2', 'Too late')).toBe(false);
      fake.finish();
      expect(await turn).toMatchObject({ outcome: 'completed', finalText: 'Did both.', undelivered: [] });
    });

    it('gets its own reply otherwise, and the run ends only after that, with both', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { fake, turn, say, read, write, result } = await startAgent();
        write({ type: 'user', isReplay: true, uuid: 'the-task', message: {} });
        say('m1', 'Also this');
        result('The report.');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fake.child.stdin!.writableEnded).toBe(false);
        write({ type: 'system', subtype: 'init', session_id: 's' });
        read();
        // Longer than an idle process is left open.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fake.child.stdin!.writableEnded).toBe(false);
        result('And this.');
        await vi.advanceTimersByTimeAsync(10);
        expect(fake.child.stdin!.writableEnded).toBe(true);
        fake.finish();
        expect(await turn).toMatchObject({ finalText: 'The report.\n\nAnd this.', undelivered: [] });
      } finally {
        vi.useRealTimers();
      }
    });

    it('comes back when Claude Code never read it: it stalled, was stopped, or died', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const stalled = await startAgent();
        stalled.write({ type: 'user', isReplay: true, uuid: 'the-task', message: {} });
        stalled.say('m1', 'Hello?');
        stalled.result('The report.');
        await vi.advanceTimersByTimeAsync(21_000);
        expect(stalled.fake.child.stdin!.writableEnded).toBe(true);
        stalled.fake.finish();
        expect(await stalled.turn).toMatchObject({ outcome: 'completed', finalText: 'The report.', undelivered: ['m1'] });
      } finally {
        vi.useRealTimers();
      }
      const stopped = await startAgent();
      stopped.say('m2', 'Hello?');
      stopped.controller.abort();
      expect(stopped.say('m3', 'Anyone?')).toBe(false);
      stopped.fake.finish();
      expect(await stopped.turn).toMatchObject({ outcome: 'aborted', undelivered: ['m2'] });
      const died = await startAgent();
      died.say('m4', 'Hello?');
      died.fake.finish(1);
      expect(await died.turn).toMatchObject({ outcome: 'error', undelivered: ['m4'] });
    });

    it('shows what an agent changed while it still works', async () => {
      const ws = await fs.mkdtemp(path.join(tmpdir(), 'valkade-agent-ws-'));
      const file = path.join(ws, 'a.txt');
      await fs.writeFile(file, 'before');
      const { fake, turn, emitted, write, result } = await startAgent({ workspaceRoot: ws });
      write({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: file } }] } });
      await vi.waitFor(() => expect(emitted.some((e) => e.type === 'status')).toBe(true));
      await fs.writeFile(file, 'after');
      write({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } });
      const journal = () => emitted.flatMap((e) => (e.type === 'file_journal' ? [e.fileJournal] : []));
      await vi.waitFor(() => expect(journal()).toMatchObject([{ relativePath: 'a.txt', beforeContent: 'before' }]));
      result('Done.');
      fake.finish();
      expect(await turn).toMatchObject({ touchedPaths: ['a.txt'] });
      expect(journal()).toHaveLength(1);
      await fs.rm(ws, { recursive: true, force: true });
    });

    it('lets what an agent asks through once Auto Run is on, but not what a rule or a safety check asks', async () => {
      const { fake, turn, write, result, emitted } = await startAgent();
      const ask = (request_id: string, extra = {}) =>
        write({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, ...extra } });
      const cards = () => emitted.flatMap((e) => (e.type === 'accept_command' ? [e.acceptCommand.requestId] : []));
      try {
        ask('before');
        await vi.waitFor(() => expect(cards()).toEqual(['before']));
        resolveClaudeCliApproval('conv-background', 'before', 'cancel');
        setClaudeCliLiveAutoApply('assistant', true);
        ask('after');
        await vi.waitFor(() => expect(controlDecision(fake.stdinLines, 'after')['behavior']).toBe('allow'));
        ask('rule', { decision_reason_type: 'rule' });
        await vi.waitFor(() => expect(cards()).toEqual(['before', 'rule']));
        resolveClaudeCliApproval('conv-background', 'rule', 'cancel');
        ask('unsafe', { decision_reason_type: 'safetyCheck' });
        await vi.waitFor(() => expect(cards()).toEqual(['before', 'rule', 'unsafe']));
        resolveClaudeCliApproval('conv-background', 'unsafe', 'cancel');
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        clearClaudeCliConversationState('assistant');
      }
      result('Done.');
      fake.finish();
      await turn;
    });
  });

  it('gives an agent a session of its own to come back to, its prompt and its tools', () => {
    const args = (subagent: Partial<Parameters<typeof buildClaudeCliArgs>[0]['subagent']> & object, applyMode = true, sessionId: string | null = null) =>
      buildClaudeCliArgs({
        modelId: 'claude-sonnet-4-6',
        effort: 'high',
        sessionId,
        applyMode,
        autoApplyMode: false,
        composerMode: applyMode ? 'agent' : 'ask',
        allowWebAccess: true,
        settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS },
        workspaceNotes: [],
        mcpConfigPath: '/tmp/mcp.json',
        subagent: { parentConversationId: 'p', parentTurnId: 't', name: 'Scout', role: null, ...subagent },
      });
    const list = (a: string[], flag: string) => (a[a.indexOf(flag) + 1] ?? '').split(',');
    const lead = args({ agentKind: 'lead', agentPrompt: 'You lead a team.' }, false, 'sess-9');
    expect(lead).not.toContain('--no-session-persistence');
    expect(lead[lead.indexOf('--resume') + 1]).toBe('sess-9');
    expect(lead).toContain('--replay-user-messages');
    expect(lead[lead.indexOf('--append-system-prompt') + 1]).toMatch(/^You lead a team\./);
    expect(lead[lead.indexOf('--append-system-prompt') + 1]).not.toContain('single delegated task');
    expect(list(lead, '--allowedTools')).toEqual(expect.arrayContaining(['mcp__valkade__start_agent', 'mcp__valkade__wait_for_agents']));
    expect(list(lead, '--disallowedTools')).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Agent', 'mcp__valkade__spawn_subagent']));
    const member = args({ agentKind: 'member', agentPrompt: 'You are Scout.' });
    expect(list(member, '--allowedTools')).toEqual(expect.arrayContaining(['mcp__valkade__message_agent', 'mcp__valkade__list_agents']));
    expect(list(member, '--allowedTools')).not.toContain('mcp__valkade__start_agent');
    expect(list(member, '--disallowedTools')).not.toContain('Bash');
    const ordinary = args({});
    expect(ordinary).toContain('--no-session-persistence');
    expect(ordinary).not.toContain('--replay-user-messages');
    expect(ordinary.join(' ')).not.toContain('message_agent');
  });

  it('runs the front agent on the least thinking, with tools to look and to hand work on only', async () => {
    const tmpWs = await fs.mkdtemp(path.join(tmpdir(), 'valkade-front-ws-'));
    let configFile = '';
    let argv: string[] = [];
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    setClaudeCliBridgeForTests({ sidecarToken: 'token', bridgeUrl: 'http://127.0.0.1/mcp', drainEvents: async () => [], forwardedMcpServers: async () => [{ id: 'l', name: 'Linear', key: 'valkade-linear' }] });
    setClaudeCliSpawnForTests(((_exe: string, args: string[]) => {
      argv = args;
      configFile = readFileSync(args[args.indexOf('--mcp-config') + 1]!, 'utf-8');
      // An agent changes a file while the front agent talks.
      void fs.writeFile(path.join(tmpWs, 'by-an-agent.txt'), 'x').then(() => {
        fake.stdout.write(`${JSON.stringify({ type: 'control_request', request_id: 'start', request: { subtype: 'can_use_tool', tool_name: 'mcp__valkade__start_agent', input: {} } })}\n`);
        fake.stdout.write(`${JSON.stringify({ type: 'control_request', request_id: 'bash', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } })}\n`);
        fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Handed on.', is_error: false })}\n`);
        fake.finish();
      });
      return fake.child;
    }) as never);
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, useValkadeSubagents: true };
    provider.models[0]!.model = 'claude-sonnet-4-6';
    provider.models[0]!.reasoningEffort = 'high';
    const dbDir = await fs.mkdtemp(path.join(tmpdir(), 'valkade-front-db-'));
    openConversationsDbForTests(path.join(dbDir, 'c.sqlite'));
    try {
      const turn = (frontAgent?: { prompt: string }) =>
        runClaudeCliChatTurn({
          conversationId: 'valkade-assistant',
          userMessageId: 'u1',
          message: 'Fix it',
          provider,
          applyMode: true,
          autoApplyMode: true,
          composerMode: 'agent',
          allowWebAccess: true,
          subagentsEnabled: true,
          frontAgent,
          workspaceRoot: tmpWs,
          workspaceNotes: [],
          signal: new AbortController().signal,
          emit: () => undefined,
        });
      expect(await turn({ prompt: 'You hand work on.' })).toBe('completed');
      expect(argv[argv.indexOf('--effort') + 1]).toBe('low');
      expect(argv[argv.indexOf('--append-system-prompt') + 1]).toMatch(/^You hand work on\./);
      expect(argv[argv.indexOf('--append-system-prompt') + 1]).not.toMatch(/spawn_subagent|run_in_background|propose_theme/);
      expect(argv).toContain('--strict-mcp-config');
      const allowed = argv[argv.indexOf('--allowedTools') + 1]!.split(',');
      expect(allowed).toEqual(expect.arrayContaining(['mcp__valkade__start_agent', 'mcp__valkade__stop_agent', 'mcp__valkade__search_memory']));
      expect(allowed).not.toContain('mcp__valkade__wait_for_agents');
      const disallowed = argv[argv.indexOf('--disallowedTools') + 1]!.split(',');
      expect(disallowed).toEqual(expect.arrayContaining(['Bash', 'PowerShell', 'Edit', 'Write', 'Agent', 'EnterPlanMode', 'mcp__valkade__spawn_subagent']));
      for (const tool of ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch']) {
        expect(disallowed).not.toContain(tool);
      }
      const { mcpServers } = JSON.parse(configFile) as { mcpServers: Record<string, { headers: Record<string, string> }> };
      expect(Object.keys(mcpServers)).toEqual(['valkade']);
      // The agents it starts think as the user set it, not as it does.
      expect(mcpServers['valkade']!.headers).toMatchObject({ 'X-Valkade-Front-Agent': '1', 'X-Valkade-Effort': 'high', 'X-Valkade-Subagent-Tools': '0' });
      expect(controlDecision(fake.stdinLines, 'start')['behavior']).toBe('allow');
      expect(controlDecision(fake.stdinLines, 'bash')['behavior']).toBe('deny');
      expect(listConversationFileJournal('valkade-assistant')).toEqual([]);
    } finally {
      closeConversationsDbForTests();
      await fs.rm(dbDir, { recursive: true, force: true });
      await fs.rm(tmpWs, { recursive: true, force: true });
    }
  });

  it('keeps waiting when an agent approval is identified by its tool call alone', async () => {
    const { fake, turn, emitted, relayed, write, result } = await startBackgroundTurn();
    write({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'agent', name: 'Agent', input: { run_in_background: true } }] },
    });
    write({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a1', task_type: 'local_agent' }] });
    result('Started.');
    write({
      type: 'assistant',
      parent_tool_use_id: 'agent',
      message: { content: [{ type: 'tool_use', id: 'check', name: 'Bash', input: { command: 'npm test' } }] },
    });
    write({
      type: 'control_request',
      request_id: 'req-check',
      request: { subtype: 'can_use_tool', tool_use_id: 'check', tool_name: 'Bash', input: { command: 'npm test' } },
    });
    await vi.waitFor(() => expect(emitted.some((event) => event.type === 'accept_command')).toBe(true));
    const waits = emitted.filter((event) => event.type === 'background_wait');
    fake.finish(1);
    expect(await turn).toMatchObject({ outcome: 'error' });
    expect(waits).toEqual([{ type: 'background_wait', waiting: true }]);
    expect(relayed).toContainEqual(expect.objectContaining({ type: 'subagent_finished', outcome: 'error' }));
  });

  it('lets the CLI wake repeatedly, request approval and return result-only replies without another prompt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { fake, kill, turn, emitted, write, tasks, result } = await startBackgroundTurn();
      tasks('shell', 'mcp');
      result('Started.');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.child.stdin!.writableEnded).toBe(false);
      expect(kill).not.toHaveBeenCalled();
      write({ type: 'system', subtype: 'task_notification', task_id: 'shell', status: 'failed' });
      tasks('mcp');
      write({ type: 'system', subtype: 'init' });
      result('Tests failed.');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.child.stdin!.writableEnded).toBe(false);
      tasks();
      write({ type: 'system', subtype: 'status', status: 'requesting' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.child.stdin!.writableEnded).toBe(false);
      write({
        type: 'control_request',
        request_id: 'req-wake',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' } },
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(hasPendingClaudeCliApproval('conv-background', 'req-wake')).toBe(true);
      resolveClaudeCliApproval('conv-background', 'req-wake', 'confirm', '');
      result('Retried.');
      await vi.advanceTimersByTimeAsync(10);
      expect(controlDecision(fake.stdinLines, 'req-wake')['behavior']).toBe('allow');
      expect(fake.stdinLines.map((line) => JSON.parse(line).type)).toEqual(['user', 'control_response']);
      expect(fake.child.stdin!.writableEnded).toBe(true);
      fake.finish();
      expect(await turn).toMatchObject({ outcome: 'completed', finalText: 'Retried.' });
      expect(emitted.flatMap((e) => e.type === 'background_wait' ? [e.waiting] : [])).toEqual([true, false, true, false]);
      expect(emitted.flatMap((e) => e.type === 'chunk' ? [e.delta] : []).join('')).toBe('Started.\n\nTests failed.\n\nRetried.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a queued follow-up when a fast shell finishes before the first result', async () => {
    const { fake, turn, write, tasks, result } = await startBackgroundTurn();
    tasks('fast');
    write({ type: 'system', subtype: 'task_notification', task_id: 'fast', status: 'completed' });
    tasks();
    write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Started.' }] } });
    result('Started.');
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.child.stdin!.writableEnded).toBe(false);
    write({ type: 'system', subtype: 'init' });
    result('Passed.');
    fake.finish();
    expect(await turn).toMatchObject({ outcome: 'completed', finalText: 'Passed.', partialText: 'Started.\n\nPassed.' });
  });

  it('honors Stop while a shell is still running after an intermediate result', async () => {
    const { fake, kill, turn, controller, tasks, result, emitted } = await startBackgroundTurn();
    tasks('server');
    result('Server started.');
    await vi.waitFor(() => expect(emitted).toContainEqual({ type: 'background_wait', waiting: true }));
    controller.abort();
    expect(kill).toHaveBeenCalled();
    fake.finish();
    expect(await turn).toMatchObject({ outcome: 'aborted', partialText: 'Server started.' });
  });

  it('keeps Stop authoritative when a late result arrives during shutdown and the pipes stay open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { fake, turn, controller, tasks, result } = await startBackgroundTurn();
      tasks('shell');
      result('Started.');
      tasks();
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      result('Late reply.');
      await vi.advanceTimersByTimeAsync(5_500);
      expect(await turn).toMatchObject({ outcome: 'aborted', partialText: 'Started.' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the follow-up text for the summary when its result omits the answer', async () => {
    const { fake, turn, write, tasks, result } = await startBackgroundTurn();
    tasks('shell');
    result('Started.');
    tasks();
    write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Tests passed.' }] } });
    write({ type: 'result', is_error: false });
    fake.finish();
    expect(await turn).toMatchObject({
      outcome: 'completed',
      finalText: 'Tests passed.',
      partialText: 'Started.\n\nTests passed.',
    });
  });

  it('cancels idle shutdown when new work starts and reports an unexpected CLI failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { fake, turn, tasks, result } = await startBackgroundTurn();
      tasks('first');
      result('Started.');
      tasks();
      tasks('second');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.child.stdin!.writableEnded).toBe(false);
      fake.stderr.write('CLI failed during background work');
      // A surviving descendant holds the pipes open, so no close event follows exit.
      fake.child.emit('exit', 1, null);
      await vi.advanceTimersByTimeAsync(5_500);
      expect(await turn).toMatchObject({ outcome: 'error', errorDetail: 'CLI failed during background work' });
      expect(fake.stdout.destroyed).toBe(true);
      expect(fake.stderr.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not re-arm idleCloseTimer when background shells change during a follow-up reply', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fake = createFakeChildProcess();
      configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
      const spawned = attachFakeSpawn(fake);
      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
      const emitted: ParsedAgentStreamPayload[] = [];
      let questionRequestId = '';

      const turn = runClaudeCliChatTurn({
        conversationId: 'conv-bg-agent-and-shell',
        message: 'Explore and run dev server',
        provider,
        applyMode: true,
        autoApplyMode: true,
        composerMode: 'agent',
        allowWebAccess: false,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: (p) => {
          emitted.push(p);
          if (p.type === 'agent_question') {
            questionRequestId = p.agentQuestion.requestId;
          }
        },
      });
      await spawned;
      const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
      const tick = () => vi.advanceTimersByTimeAsync(10);

      write({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'a1', task_type: 'local_agent' },
          { task_id: 'b1', task_type: 'local_bash' },
        ],
      });
      write({ type: 'result', result: 'Working in background.', is_error: false });
      await tick();

      // Background agent finishes while the background shell is still running.
      write({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'b1', task_type: 'local_bash' }],
      });
      await tick();

      // Claude starts its follow-up reply with a question card.
      write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Need input.' }] } });
      write({
        type: 'control_request',
        request_id: 'req-shell-q',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          input: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
        },
      });
      await tick();
      expect(questionRequestId).toBe('req-shell-q');

      // While the user is still reading the question card, the background shell exits.
      // This must not re-arm idleCloseTimer or emit a duplicate background_wait: false.
      write({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.child.stdin!.writableEnded).toBe(false);
      expect(emitted.filter((e) => e.type === 'background_wait')).toEqual([
        { type: 'background_wait', waiting: true },
        { type: 'background_wait', waiting: false },
      ]);

      resolveClaudeCliQuestion('conv-bg-agent-and-shell', 'req-shell-q', 'submit', [
        { questionId: 'cc-q-1', optionId: 'cc-q-1-opt-1' },
      ]);
      await tick();
      write({ type: 'result', result: 'Done.', is_error: false });
      await tick();
      expect(fake.child.stdin!.writableEnded).toBe(true);
      fake.finish(0);
      expect(await turn).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores trailing sub-agent frames when waiting for a follow-up reply after background agents finish', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fake = createFakeChildProcess();
      const kill = vi.fn(() => true);
      Object.assign(fake.child, { pid: undefined, kill });
      configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
      const spawned = attachFakeSpawn(fake);
      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };

      const turn = runClaudeCliChatTurn({
        conversationId: 'conv-bg-subagent-trailing',
        message: 'Explore in background',
        provider,
        applyMode: true,
        autoApplyMode: true,
        composerMode: 'agent',
        allowWebAccess: false,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: () => {},
      });
      await spawned;
      const write = (line: Record<string, unknown>): void => void fake.stdout.write(`${JSON.stringify(line)}\n`);
      const tick = () => vi.advanceTimersByTimeAsync(10);

      write({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a1', task_type: 'local_agent' }] });
      write({ type: 'result', result: 'Started.', is_error: false });
      await tick();
      write({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      await tick();
      // A late sub-agent frame arrives after background_tasks_changed; it must not cancel idleCloseTimer.
      write({
        type: 'assistant',
        parent_tool_use_id: 'tu-agent',
        message: { content: [{ type: 'text', text: 'Late sub-agent output.' }] },
      });
      await vi.advanceTimersByTimeAsync(25_500);
      expect(fake.child.stdin!.writableEnded).toBe(true);
      expect(kill).toHaveBeenCalled();
      expect(await turn).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('exits cleanly without plan-revising side effects if Claude exits while ExitPlanMode is pending', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const emitted: ParsedAgentStreamPayload[] = [];

    const turn = runClaudeCliChatTurn({
      conversationId: 'conv-plan-child-exit',
      message: 'Plan this',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'plan',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => emitted.push(p),
    });
    await spawned;
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-plan-crash',
        request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Step 1' } },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(emitted.some((e) => e.type === 'plan_confirm')).toBe(true);

    // Child crashes while the user has not responded yet: turn must settle cleanly with no control_response.
    fake.finish(1);
    expect(await turn).toBe('error');
    expect(fake.stdinLines.some((line) => line.includes('req-plan-crash'))).toBe(false);
    const stages = emitted
      .filter((e): e is Extract<ParsedAgentStreamPayload, { type: 'plan_progress' }> => e.type === 'plan_progress')
      .map((e) => e.progress.stage);
    expect(stages).not.toContain('planning');
  });

  it('uses per-step message.usage instead of cumulative result.usage for context window token_usage', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);

    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const emitted: ParsedAgentStreamPayload[] = [];

    const turnPromise = runClaudeCliChatTurn({
      conversationId: 'conv-multi-step-usage',
      userMessageId: 'msg-1',
      message: 'Do multi-step work',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => emitted.push(p),
    });

    await spawned;
    // Step 1: 50,083 prompt tokens
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'Working...' }],
          usage: { input_tokens: 2, cache_creation_input_tokens: 703, cache_read_input_tokens: 49_378, output_tokens: 87 },
        },
      })}\n`,
    );
    // Final step: 69,943 prompt tokens
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'All done.' }],
          usage: { input_tokens: 4, cache_creation_input_tokens: 10_691, cache_read_input_tokens: 59_248, output_tokens: 46 },
        },
      })}\n`,
    );
    // Cumulative result.usage across 21 API calls sums to >1M tokens (would falsely show 99–100%!)
    fake.stdout.write(
      `${JSON.stringify({
        type: 'result',
        result: 'All done.',
        is_error: false,
        duration_ms: 12_345,
        usage: { input_tokens: 46, cache_creation_input_tokens: 69_939, cache_read_input_tokens: 993_869, output_tokens: 9_124 },
      })}\n`,
    );
    fake.finish(0);

    const outcome = await turnPromise;
    expect(outcome).toBe('completed');
    const usageEvents = emitted.filter((e): e is Extract<ParsedAgentStreamPayload, { type: 'token_usage' }> => e.type === 'token_usage');
    expect(usageEvents.map((u) => u.inputTokens)).toEqual([50_083, 69_943, 69_943]);
    expect(usageEvents[usageEvents.length - 1]).toMatchObject({
      inputTokens: 69_943,
      outputTokens: 9_124,
      generationMs: 12_345,
    });
  });

  it('skips unchanged and never-created files in sub-agent file tracker when edits fail or are denied', async () => {
    const tmpWs = await fs.mkdtemp(path.join(tmpdir(), 'valkade-subagent-unchanged-'));
    const untouchedFile = path.join(tmpWs, 'untouched.txt');
    const neverCreatedFile = path.join(tmpWs, 'never-created.txt');
    await fs.writeFile(untouchedFile, 'same\n', 'utf-8');

    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);

    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: false };
    const emitted: ParsedAgentStreamPayload[] = [];

    const summaryPromise = runClaudeCliTurnWithSummary({
      conversationId: 'child-sub-denied',
      userMessageId: 'parent-turn-10',
      message: 'Try editing files',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      subagent: {
        parentConversationId: 'parent-10',
        parentTurnId: 'parent-turn-10',
        name: 'Editor',
        role: { name: 'Editor', readOnly: false, tools: ['read', 'edit'], instructions: '' },
      },
      workspaceRoot: tmpWs,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => emitted.push(p),
    });

    await spawned;
    // Sub-agent requests Edit on untouched.txt and Write on never-created.txt, neither writes to disk.
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: untouchedFile, old_string: 'x', new_string: 'y' } },
            { type: 'tool_use', id: 'tu-2', name: 'Write', input: { file_path: neverCreatedFile, content: 'new' } },
          ],
        },
      })}\n`,
    );
    // Defense-in-depth: out-of-group LSP bridge tool is denied immediately even though it is read-only.
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-lsp-denied',
        request: { subtype: 'can_use_tool', tool_name: 'mcp__valkade__lsp_hover', input: {} },
      })}\n`,
    );
    // Approval card for Edit can be resolved using the parent conversation id as well as the child id.
    fake.stdout.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: 'req-edit-parent',
        request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: untouchedFile } },
      })}\n`,
    );
    await waitForCondition(() => hasPendingClaudeCliApproval('parent-10', 'req-edit-parent'));
    expect(hasPendingClaudeCliApproval('parent-10', 'req-edit-parent')).toBe(true);
    expect(resolveClaudeCliApproval('parent-10', 'req-edit-parent', 'deny', 'no')).toBe(true);

    fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Stopped.', is_error: false })}\n`);
    fake.finish(0);

    const summary = await summaryPromise;
    expect(summary.outcome).toBe('completed');
    expect(summary.touchedPaths).toEqual([]);
    expect(emitted.some((e) => e.type === 'file_journal')).toBe(false);
    expect(controlDecision(fake.stdinLines, 'req-lsp-denied')['behavior']).toBe('deny');
    expect(controlDecision(fake.stdinLines, 'req-edit-parent')['behavior']).toBe('deny');
    await fs.rm(tmpWs, { recursive: true, force: true });
  });

  it('matches parallel mcp__valkade__spawn_subagent pills to their own subagent refs', async () => {
    const fake = createFakeChildProcess();
    configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
    const spawned = attachFakeSpawn(fake);
    let drainCall = 0;
    setClaudeCliBridgeForTests({
      bridgeUrl: 'http://127.0.0.1:5124/claude-bridge/mcp',
      sidecarToken: 'tok-parallel',
      drainEvents: async () => {
        drainCall += 1;
        return drainCall === 1
          ? [
              { type: 'subagent_spawned', subagent: { conversationId: 'child-alpha-1111', name: 'Alpha' } },
              { type: 'subagent_spawned', subagent: { conversationId: 'child-beta-2222', name: 'Beta' } },
            ]
          : [];
      },
    });

    const provider = createPinnedClaudeCliProvider();
    provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: true };
    const emitted: ParsedAgentStreamPayload[] = [];

    const turnPromise = runClaudeCliChatTurn({
      conversationId: 'parent-parallel',
      userMessageId: 'msg-p',
      message: 'Run two sub-agents',
      provider,
      applyMode: true,
      autoApplyMode: false,
      composerMode: 'agent',
      allowWebAccess: false,
      subagentsEnabled: true,
      workspaceRoot: null,
      workspaceNotes: [],
      signal: new AbortController().signal,
      emit: (p) => emitted.push(p),
    });

    await spawned;
    fake.stdout.write(
      `${JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'tu-a', name: 'mcp__valkade__spawn_subagent', input: { name: 'Alpha', task: 'A' } },
            { type: 'tool_use', id: 'tu-b', name: 'mcp__valkade__spawn_subagent', input: { name: 'Beta', task: 'B' } },
          ],
        },
      })}\n`,
    );
    fake.stdout.write(
      `${JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu-a', content: 'Started sub-agent `Alpha` in the background (id child-alpha-1111).', is_error: false },
            { type: 'tool_result', tool_use_id: 'tu-b', content: 'Started sub-agent `Beta` in the background (id child-beta-2222).', is_error: false },
          ],
        },
      })}\n`,
    );
    fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Both started.', is_error: false })}\n`);
    fake.finish(0);

    expect(await turnPromise).toBe('completed');
    const pillA = emitted.find((e) => e.type === 'status' && e.status.id === 'tu-a' && e.status.state === 'complete');
    const pillB = emitted.find((e) => e.type === 'status' && e.status.id === 'tu-b' && e.status.state === 'complete');
    expect(pillA).toMatchObject({ status: { subagent: { conversationId: 'child-alpha-1111', name: 'Alpha' } } });
    expect(pillB).toMatchObject({ status: { subagent: { conversationId: 'child-beta-2222', name: 'Beta' } } });
  });

  it('infers 200K for Claude 4.5 models and 1M for Claude 4.6+ and 5.x models', async () => {
    const { inferContextWindowTokens } = await import('../shared');
    expect(inferContextWindowTokens('claude-haiku-4-5-20251001', 'anthropic')).toBe(200_000);
    expect(inferContextWindowTokens('claude-sonnet-4-5-20250929', 'anthropic')).toBe(200_000);
    expect(inferContextWindowTokens('claude-opus-4-5-20251101', 'anthropic')).toBe(200_000);
    expect(inferContextWindowTokens('claude-opus-4-6', 'anthropic')).toBe(1_000_000);
    expect(inferContextWindowTokens('claude-sonnet-4.6', 'anthropic')).toBe(1_000_000);
    expect(inferContextWindowTokens('claude-opus-5-5', 'claude-cli')).toBe(1_000_000);
    expect(inferContextWindowTokens('claude-haiku-5-5', 'claude-cli')).toBe(1_000_000);
    expect(inferContextWindowTokens('claude-fable-5-2', 'claude-cli')).toBe(1_000_000);
  });
  describe('Settings → MCP servers forwarded through the bridge', () => {
    const linear = { id: 'srv-lin', name: 'Linear MCP', key: 'valkade-linear-mcp' };

    it('attaches each forwarded server with the bridge headers', () => {
      const cfg = buildValkadeMcpConfig({
        url: 'http://127.0.0.1:5124/claude-bridge/mcp',
        token: 'tok',
        sessionId: 'conv-1',
        workspaceRoot: null,
        applyMode: true,
        forwardedServers: [
          { key: 'valkade-linear-mcp', url: 'http://127.0.0.1:5124/claude-bridge/servers/srv-lin/mcp' },
          { key: 'valkade', url: 'http://ignored' },
        ],
      });
      expect(Object.keys(cfg.mcpServers)).toEqual(['valkade', 'valkade-linear-mcp']);
      const fwd = cfg.mcpServers['valkade-linear-mcp'];
      expect(fwd?.url).toBe('http://127.0.0.1:5124/claude-bridge/servers/srv-lin/mcp');
      expect(fwd?.headers['Authorization']).toBe('Bearer tok');
      expect(fwd?.headers['X-Valkade-Session-Id']).toBe('conv-1');
      expect(fwd?.headers['X-Valkade-Apply-Mode']).toBe('1');
      expect(cfg.mcpServers['valkade']?.url).toBe('http://127.0.0.1:5124/claude-bridge/mcp');
    });

    it('adds an ask rule per forwarded server on main turns only, merged with fastMode', () => {
      const base = {
        modelId: 'claude-sonnet-4-6',
        effort: 'high',
        sessionId: null,
        applyMode: true,
        autoApplyMode: true,
        composerMode: 'agent',
        allowWebAccess: true,
        workspaceNotes: [],
        mcpConfigPath: '/tmp/mcp.json',
        mcpBridgeAttached: true,
        forwardedMcpServerKeys: ['valkade-linear-mcp', 'valkade-github'],
      };
      const settingsOf = (args: string[]): Record<string, unknown> | null =>
        args.includes('--settings') ? (JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}') as Record<string, unknown>) : null;

      const main = buildClaudeCliArgs({ ...base, settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS, fastMode: true } });
      expect(main.filter((a) => a === '--settings')).toHaveLength(1);
      expect(settingsOf(main)).toEqual({
        fastMode: true,
        permissions: { ask: ['mcp__valkade-linear-mcp', 'mcp__valkade-github'] },
      });
      // Auto Run still bypasses Claude Code's prompts; the ask rule keeps these tools routed to ValkAde.
      expect(main[main.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');

      const sub = buildClaudeCliArgs({
        ...base,
        settings: DEFAULT_CLAUDE_CLI_SETTINGS,
        subagent: { parentConversationId: 'p', parentTurnId: 't', name: 'helper', role: null },
      });
      expect(settingsOf(sub)).toBeNull();

      const detached = buildClaudeCliArgs({ ...base, settings: DEFAULT_CLAUDE_CLI_SETTINGS, mcpBridgeAttached: false });
      expect(settingsOf(detached)).toBeNull();
    });

    it('matches forwarded tool names and builds the MCP card', () => {
      const servers = [linear, { id: 'srv-2', name: 'Linear 2', key: 'valkade-linear-mcp-2' }];
      expect(matchForwardedMcpTool('mcp__valkade-linear-mcp__list_issues', servers)).toEqual({
        server: linear,
        tool: 'list_issues',
      });
      expect(matchForwardedMcpTool('mcp__valkade-linear-mcp-2__get_issue', servers)?.server.id).toBe('srv-2');
      expect(matchForwardedMcpTool('mcp__valkade__lsp_hover', servers)).toBeNull();
      expect(matchForwardedMcpTool('mcp__valkade-linear-mcp__', servers)).toBeNull();
      expect(matchForwardedMcpTool('Bash', servers)).toBeNull();

      const card = buildForwardedMcpAcceptCard('req-1', 'srv-lin', { name: 'Linear MCP', tool: 'create.issue' }, { title: 'x' });
      expect(card).toMatchObject({
        requestId: 'req-1',
        kind: 'mcp_tool',
        mcpServerId: 'srv-lin',
        mcpToolName: 'create.issue',
        confirmSessionLabel: 'Allow all tools from this server',
        cancelLabel: 'Deny',
        commandText: '{"title":"x"}',
      });
    });

    it('decides forwarded tool calls from ValkAde trust and asks with the MCP card', async () => {
      const fake = createFakeChildProcess();
      configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
      let mcpConfig: { mcpServers: Record<string, { url: string }> } | null = null;
      let spawnArgs: readonly string[] = [];
      const spawned = attachFakeSpawn(fake, (args) => {
        spawnArgs = args;
        const cfgPath = args[args.indexOf('--mcp-config') + 1] ?? '';
        mcpConfig = JSON.parse(readFileSync(cfgPath, 'utf-8'));
      });
      const trustAsked: string[] = [];
      setClaudeCliBridgeForTests({
        bridgeUrl: 'http://127.0.0.1:5124/claude-bridge/mcp',
        sidecarToken: 'tok-fwd',
        drainEvents: async () => [],
        forwardedMcpServers: async () => [linear],
        mcpTrust: async (serverId, tool) => {
          trustAsked.push(`${serverId}:${tool}`);
          if (tool === 'list_issues') return { decision: 'allow', name: 'Linear MCP', tool };
          if (tool === 'delete_issue') return { decision: 'deny', name: 'Linear MCP', tool };
          if (tool === 'create_issue') return { decision: 'ask', name: 'Linear MCP', tool: 'create.issue' };
          return null;
        },
      });

      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: true };
      const emitted: ParsedAgentStreamPayload[] = [];
      const turnPromise = runClaudeCliChatTurn({
        conversationId: 'conv-fwd',
        userMessageId: 'msg-1',
        message: 'File an issue',
        provider,
        applyMode: true,
        autoApplyMode: true,
        composerMode: 'agent',
        allowWebAccess: false,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: (p) => {
          emitted.push(p);
          if (p.type === 'accept_command') {
            resolveClaudeCliApproval('conv-fwd', p.acceptCommand.requestId, 'confirm_session', '');
          }
        },
      });

      await spawned;
      expect(mcpConfig!.mcpServers['valkade-linear-mcp']?.url).toBe('http://127.0.0.1:5124/claude-bridge/servers/srv-lin/mcp');
      const cliSettings = JSON.parse(spawnArgs[spawnArgs.indexOf('--settings') + 1] ?? '{}') as Record<string, unknown>;
      expect(cliSettings['permissions']).toEqual({ ask: ['mcp__valkade-linear-mcp'] });

      const control = (id: string, tool: string): void => {
        fake.stdout.write(
          `${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input: { team: 'ENG' } } })}\n`,
        );
      };
      control('req-allow', 'mcp__valkade-linear-mcp__list_issues');
      control('req-deny', 'mcp__valkade-linear-mcp__delete_issue');
      control('req-ask', 'mcp__valkade-linear-mcp__create_issue');
      control('req-ask-again', 'mcp__valkade-linear-mcp__create_issue');
      control('req-missing', 'mcp__valkade-linear-mcp__unknown');
      await new Promise((r) => setTimeout(r, 30));
      fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Done.', is_error: false })}\n`);
      fake.finish(0);
      expect(await turnPromise).toBe('completed');

      const responseFor = (id: string): Record<string, unknown> => controlDecision(fake.stdinLines, id);
      expect(responseFor('req-allow')['behavior']).toBe('allow');
      expect(responseFor('req-deny')).toMatchObject({ behavior: 'deny', message: expect.stringContaining('is denied') });
      expect(responseFor('req-ask')['behavior']).toBe('allow');
      expect(responseFor('req-missing')).toMatchObject({ behavior: 'deny', message: expect.stringContaining('not available') });

      // Both asks showed ValkAde's MCP card: "Allow all" is stored on the server by the card, not
      // remembered by tool name for the session, so the stored trust stays the only source.
      const cards = emitted.flatMap((e) => (e.type === 'accept_command' ? [e.acceptCommand] : []));
      expect(cards.map((c) => c.requestId)).toEqual(['req-ask', 'req-ask-again']);
      expect(cards[0]).toMatchObject({ kind: 'mcp_tool', mcpServerId: 'srv-lin', mcpToolName: 'create.issue' });
      expect(trustAsked).toContain('srv-lin:create_issue');
    });

    it('does not forward servers on read-only turns', async () => {
      const fake = createFakeChildProcess();
      configureClaudeCliStatusForTests({ resolveExe: async () => '/usr/local/bin/claude' });
      let mcpConfig: { mcpServers: Record<string, unknown> } | null = null;
      const spawned = attachFakeSpawn(fake, (args) => {
        const cfgPath = args[args.indexOf('--mcp-config') + 1] ?? '';
        mcpConfig = JSON.parse(readFileSync(cfgPath, 'utf-8'));
      });
      const listed = vi.fn(async () => [linear]);
      setClaudeCliBridgeForTests({
        bridgeUrl: 'http://127.0.0.1:5124/claude-bridge/mcp',
        sidecarToken: 'tok-ro',
        drainEvents: async () => [],
        forwardedMcpServers: listed,
      });
      const provider = createPinnedClaudeCliProvider();
      provider.claudeCli = { ...DEFAULT_CLAUDE_CLI_SETTINGS, captureTurnDiffs: false, bridgeWorkspaceTools: true };
      const turnPromise = runClaudeCliChatTurn({
        conversationId: 'conv-ro',
        userMessageId: 'msg-1',
        message: 'What is open?',
        provider,
        applyMode: true,
        autoApplyMode: false,
        composerMode: 'ask',
        allowWebAccess: false,
        workspaceRoot: null,
        workspaceNotes: [],
        signal: new AbortController().signal,
        emit: () => {},
      });
      await spawned;
      fake.stdout.write(`${JSON.stringify({ type: 'result', result: 'Done.', is_error: false })}\n`);
      fake.finish(0);
      expect(await turnPromise).toBe('completed');
      expect(listed).not.toHaveBeenCalled();
      expect(Object.keys(mcpConfig!.mcpServers)).toEqual(['valkade']);
    });
  });
});

describe('integrated browser tools on the Claude Code bridge', () => {
  const base = {
    modelId: 'claude-opus-5-5',
    effort: 'high',
    sessionId: null,
    autoApplyMode: false,
    allowWebAccess: false,
    settings: { ...DEFAULT_CLAUDE_CLI_SETTINGS, bridgeWorkspaceTools: true },
    workspaceNotes: [],
    mcpConfigPath: '/tmp/valkade-mcp.json',
  };
  const listAfter = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1]!.split(',') : []);

  it('sends the browser header only on main turns that enable it', () => {
    const on = buildValkadeMcpConfig({ url: 'http://x', token: 't', sessionId: 's', workspaceRoot: null, applyMode: true, allowBrowserControl: true });
    expect(on.mcpServers['valkade']?.headers['X-Valkade-Allow-Browser']).toBe('1');
    const off = buildValkadeMcpConfig({ url: 'http://x', token: 't', sessionId: 's', workspaceRoot: null, applyMode: true });
    expect(off.mcpServers['valkade']?.headers['X-Valkade-Allow-Browser']).toBeUndefined();
    const sub = buildValkadeMcpConfig({ url: 'http://x', token: 't', sessionId: 's', workspaceRoot: null, applyMode: true, allowBrowserControl: true, isSubagent: true });
    expect(sub.mcpServers['valkade']?.headers['X-Valkade-Allow-Browser']).toBeUndefined();
  });

  it('auto-allows reads, leaves actions to the approval card, and hides actions in Ask mode', () => {
    const editor = buildClaudeCliArgs({ ...base, applyMode: true, composerMode: 'agent', allowBrowserControl: true });
    expect(listAfter(editor, '--allowedTools')).toEqual(
      expect.arrayContaining(['mcp__valkade__browser_tabs', 'mcp__valkade__browser_snapshot', 'mcp__valkade__browser_screenshot', 'mcp__valkade__browser_wait', 'mcp__valkade__browser_video_state', 'mcp__valkade__browser_video_overlays']),
    );
    expect(listAfter(editor, '--allowedTools')).not.toContain('mcp__valkade__browser_click');
    expect(listAfter(editor, '--allowedTools')).not.toContain('mcp__valkade__browser_scroll');
    expect(listAfter(editor, '--allowedTools')).not.toContain('mcp__valkade__browser_video_control');
    expect(listAfter(editor, '--disallowedTools')).not.toContain('mcp__valkade__browser_click');
    expect(listAfter(editor, '--disallowedTools')).not.toContain('mcp__valkade__browser_press_key');
    expect(listAfter(editor, '--disallowedTools')).not.toContain('mcp__valkade__browser_video_control');
    expect(editor.join('\n')).toContain('browser_snapshot');

    const ask = buildClaudeCliArgs({ ...base, applyMode: false, composerMode: 'ask', allowBrowserControl: true });
    expect(listAfter(ask, '--allowedTools')).toEqual(
      expect.arrayContaining(['mcp__valkade__browser_snapshot', 'mcp__valkade__browser_screenshot', 'mcp__valkade__browser_wait', 'mcp__valkade__browser_video_state', 'mcp__valkade__browser_video_overlays']),
    );
    expect(listAfter(ask, '--disallowedTools')).toEqual(
      expect.arrayContaining([
        'mcp__valkade__browser_navigate',
        'mcp__valkade__browser_hover',
        'mcp__valkade__browser_type',
        'mcp__valkade__browser_scroll',
        'mcp__valkade__browser_press_key',
        'mcp__valkade__browser_history',
        'mcp__valkade__browser_video_control',
      ]),
    );

    const off = buildClaudeCliArgs({ ...base, applyMode: true, composerMode: 'agent' });
    expect(listAfter(off, '--disallowedTools')).toEqual(
      expect.arrayContaining(['mcp__valkade__browser_tabs', 'mcp__valkade__browser_wait', 'mcp__valkade__browser_video_state', 'mcp__valkade__browser_video_overlays', 'mcp__valkade__browser_click', 'mcp__valkade__browser_history', 'mcp__valkade__browser_video_control']),
    );
  });

  it('labels browser tools and treats only reads as read-only', () => {
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_snapshot')).toBe(true);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_wait')).toBe(true);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_screenshot')).toBe(true);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_video_state')).toBe(true);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_video_overlays')).toBe(true);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_click')).toBe(false);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_hover')).toBe(false);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_scroll')).toBe(false);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_press_key')).toBe(false);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_history')).toBe(false);
    expect(isReadOnlyValkadeBridgeTool('mcp__valkade__browser_video_control')).toBe(false);
    expect(formatClaudeToolLabel('mcp__valkade__browser_navigate')).toBe('Open page in browser');
    expect(formatClaudeToolLabel('mcp__valkade__browser_wait')).toBe('Wait for browser page');
    expect(formatClaudeToolLabel('mcp__valkade__browser_screenshot')).toBe('Screenshot browser page');
    expect(formatClaudeToolLabel('mcp__valkade__browser_video_state')).toBe('Inspect browser video');
    expect(formatClaudeToolLabel('mcp__valkade__browser_video_overlays')).toBe('Inspect video skip/ad overlays');
    expect(formatClaudeToolLabel('mcp__valkade__browser_video_control')).toBe('Control browser video');
    expect(formatClaudeToolLabel('mcp__valkade__browser_scroll')).toBe('Scroll in browser');
    expect(toolPillLabel({ streamTag: 'tool-trail:1', label: 'mcp__valkade__browser_click', text: '', toolTarget: '' }).verb).toBe('Click');
    expect(toolPillLabel({ streamTag: 'tool-trail:1', label: 'mcp__valkade__browser_hover', text: '', toolTarget: '' }).verb).toBe('Hover');
    expect(toolPillLabel({ streamTag: 'tool-trail:1', label: 'mcp__valkade__browser_history', text: '', toolTarget: '' }).verb).toBe('History');
    expect(toolPillLabel({ streamTag: 'tool-trail:1', label: 'mcp__valkade__browser_screenshot', text: '', toolTarget: '' }).verb).toBe('Screenshot page');
    expect(toolPillLabel({ streamTag: 'tool-trail:1', label: 'mcp__valkade__browser_video_state', text: '', toolTarget: '' }).verb).toBe('Inspect video');
    expect(toolPillLabel({ streamTag: 'tool-trail:1', label: 'mcp__valkade__browser_video_overlays', text: '', toolTarget: '' }).verb).toBe('Inspect video overlays');
    expect(toolPillLabel({ streamTag: 'tool-trail:1', label: 'mcp__valkade__browser_video_control', text: '', toolTarget: '' }).verb).toBe('Control video');
  });
});
