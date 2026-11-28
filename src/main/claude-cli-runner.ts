/**
 * Claude Code CLI turn runner for ValkAde.
 *
 * Spawns the user's locally installed `claude` binary in bidirectional NDJSON mode
 * (`--output-format stream-json --input-format stream-json --verbose --include-partial-messages`),
 * strips `ANTHROPIC_API_KEY` (billing guard), translates stream events into ValkAde's
 * `ParsedAgentStreamPayload` contract, maps `control_request` (`can_use_tool`) onto ValkAde's
 * native approval and `AskUserQuestion` cards, and snapshots edits into the file journal.
 */
import { execFile, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { homedir, tmpdir } from 'os';
import path = require('path');
import type {
  AcceptCommandAction,
  AcceptCommandPayload,
  AgentQuestionPayload,
  ClaudeCliSettings,
  LlmProviderConfig,
  ParsedAgentStreamPayload,
  QuestionPrompt,
  SubagentRef,
  ThemeProposalPayload,
} from '../shared';
import {
  CLAUDE_CLI_BRIDGE_LSP_READ_TOOLS,
  CLAUDE_CLI_BRIDGE_READ_TOOLS,
  CLAUDE_CLI_BRIDGE_SUBAGENT_TOOLS,
  DEFAULT_CLAUDE_CLI_MODEL_ID,
  findClaudeCliModel,
  normalizeClaudeCliSettings,
} from '../shared';
import { PYTHON_URL } from './constants';
import {
  buildClaudeCliEnv,
  getCachedClaudeCliModels,
  recordClaudeCliRateLimitEvent,
  recordClaudeCliTurnUsage,
  resolveClaudeCliExecutable,
} from './claude-cli-status';
import {
  captureWorkspacePreTurnSnapshot,
  recordClaudeCliTurnDiffsToJournal,
  type ClaudeCliTurnSnapshot,
} from './claude-cli-turn-snapshot';
import { getClaudeCliSessionId, setClaudeCliSessionId } from './conversations-db';
import { getPythonSidecarToken, pythonControlFetch } from './python/http-client';

import { decodeWorkspaceFileContent } from './utils/workspace-file-encoding';
import { resolveSafeWorkspacePath } from './utils/workspace-safe-path';

export interface ClaudeCliSubagentRoleOptions {
  name: string;
  readOnly: boolean;
  tools: readonly string[];
  instructions: string;
}

export interface ClaudeCliSubagentOptions {
  parentConversationId: string;
  parentTurnId: string;
  name: string;
  role: ClaudeCliSubagentRoleOptions | null;
}

export interface ClaudeCliTurnSummary {
  outcome: 'completed' | 'aborted' | 'error';
  finalText: string;
  partialText: string;
  errorDetail: string;
  touchedPaths: string[];
}

export interface ClaudeCliTurnOptions {
  conversationId: string;
  userMessageId: string;
  message: string;
  structuredContent?: readonly Record<string, unknown>[];
  provider: LlmProviderConfig;
  modelOverride?: string;
  effortOverride?: string;
  applyMode: boolean;
  autoApplyMode: boolean;
  composerMode: string;
  allowWebAccess: boolean;
  /** Whether Settings → Subagents allows the main agent to spawn ValkAde sub-agents. */
  subagentsEnabled?: boolean;
  /** Present when running an ephemeral ValkAde sub-agent turn (no session persistence, role policy). */
  subagent?: ClaudeCliSubagentOptions;
  workspaceId?: string | null;
  workspaceRoot: string | null;
  workspaceNotes: string[];
  signal: AbortSignal;
  emit: (payload: ParsedAgentStreamPayload) => void;
}

interface PendingApproval {
  conversationId: string;
  parentConversationId?: string;
  requestId: string;
  toolName: string;
  resolve: (action: AcceptCommandAction, note: string) => void;
}

interface PendingQuestion {
  conversationId: string;
  requestId: string;
  questions: { id: string; prompt: string; optionLabelById: Map<string, string> }[];
  resolve: (
    action: 'submit' | 'cancel',
    answers: { questionId: string; optionId?: string; otherText?: string }[],
  ) => void;
}

const activeChildren = new Map<string, ChildProcess>();
const pendingApprovals = new Map<string, PendingApproval>();
const pendingQuestions = new Map<string, PendingQuestion>();
/** Tool names allowed for the current session per conversation (`confirm_session`). */
const sessionAllowedTools = new Map<string, Set<string>>();

type SpawnFn = typeof spawn;
let spawnImpl: SpawnFn = spawn;

interface ClaudeCliBridgeTestOverrides {
  bridgeUrl?: string;
  sidecarToken?: string;
  drainEvents?: (
    sessionId: string,
  ) => Promise<Array<{ type?: string; themeProposal?: ThemeProposalPayload; subagent?: SubagentRef }>>;
}

let bridgeTestOverrides: ClaudeCliBridgeTestOverrides | null = null;

/** Test hook: inject a mock `spawn` function. */
export function setClaudeCliSpawnForTests(fn: SpawnFn | null): void {
  spawnImpl = fn ?? spawn;
}

/** Test hook: override the local ValkAde MCP bridge URL/token/event-drain handler. */
export function setClaudeCliBridgeForTests(overrides: ClaudeCliBridgeTestOverrides | null): void {
  bridgeTestOverrides = overrides;
}

const READ_ONLY_BRIDGE_TOOL_SET = new Set<string>(CLAUDE_CLI_BRIDGE_READ_TOOLS);
const SUBAGENT_BRIDGE_TOOL_SET = new Set<string>(CLAUDE_CLI_BRIDGE_SUBAGENT_TOOLS);

export function isReadOnlyValkadeBridgeTool(toolName: string): boolean {
  return READ_ONLY_BRIDGE_TOOL_SET.has(toolName.trim());
}

export function isSubagentValkadeBridgeTool(toolName: string): boolean {
  return SUBAGENT_BRIDGE_TOOL_SET.has(toolName.trim());
}

/** Build the per-turn `--mcp-config` JSON payload pointing Claude Code at ValkAde's local MCP bridge. */
export function buildValkadeMcpConfig(opts: {
  url: string;
  token: string;
  sessionId: string;
  workspaceRoot: string | null;
  workspaceId?: string | null;
  userMessageId?: string;
  modelId?: string;
  effort?: string;
  applyMode: boolean;
  autoApplyMode?: boolean;
  allowWebAccess: boolean;
  isSubagent?: boolean;
  allowedToolGroups?: readonly string[];
}): { mcpServers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> } {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
    'X-Valkade-Session-Id': opts.sessionId,
    'X-Valkade-Apply-Mode': opts.applyMode ? '1' : '0',
    'X-Valkade-Allow-Web': opts.allowWebAccess ? '1' : '0',
  };
  if (opts.workspaceRoot?.trim()) {
    headers['X-Valkade-Workspace-Root'] = opts.workspaceRoot.trim();
  }
  if (opts.workspaceId?.trim()) {
    headers['X-Valkade-Workspace-Id'] = opts.workspaceId.trim();
  }
  if (opts.userMessageId?.trim()) {
    headers['X-Valkade-User-Message-Id'] = opts.userMessageId.trim();
  }
  if (opts.autoApplyMode !== undefined) {
    headers['X-Valkade-Auto-Apply'] = opts.autoApplyMode ? '1' : '0';
  }
  if (opts.isSubagent) {
    headers['X-Valkade-Subagent'] = '1';
    if (opts.allowedToolGroups !== undefined) {
      headers['X-Valkade-Allowed-Tool-Groups'] =
        opts.allowedToolGroups.length > 0 ? opts.allowedToolGroups.join(',') : '__none__';
    }
  } else {
    if (opts.modelId?.trim()) {
      headers['X-Valkade-Model'] = opts.modelId.trim();
    }
    if (opts.effort?.trim()) {
      headers['X-Valkade-Effort'] = opts.effort.trim();
    }
  }
  return {
    mcpServers: {
      valkade: {
        type: 'http',
        url: opts.url,
        headers,
      },
    },
  };
}

async function writeEmptyMcpConfigFile(): Promise<string> {
  const filePath = path.join(tmpdir(), `valkade-claude-mcp-empty-${randomUUID()}.json`);
  await fs.writeFile(filePath, JSON.stringify({ mcpServers: {} }), { encoding: 'utf-8', mode: 0o600 });
  return filePath;
}

async function writeTurnMcpConfigFile(opts: {
  sessionId: string;
  workspaceRoot: string | null;
  workspaceId?: string | null;
  userMessageId?: string;
  modelId?: string;
  effort?: string;
  applyMode: boolean;
  autoApplyMode?: boolean;
  allowWebAccess: boolean;
  isSubagent?: boolean;
  allowedToolGroups?: readonly string[];
}): Promise<string | null> {
  const token = (bridgeTestOverrides?.sidecarToken ?? getPythonSidecarToken()).trim();
  if (!token) {
    return null;
  }
  const base = PYTHON_URL.endsWith('/') ? PYTHON_URL.slice(0, -1) : PYTHON_URL;
  const url = bridgeTestOverrides?.bridgeUrl ?? `${base}/claude-bridge/mcp`;
  const configObj = buildValkadeMcpConfig({
    url,
    token,
    sessionId: opts.sessionId,
    workspaceRoot: opts.workspaceRoot,
    workspaceId: opts.workspaceId,
    userMessageId: opts.userMessageId,
    modelId: opts.modelId,
    effort: opts.effort,
    applyMode: opts.applyMode,
    autoApplyMode: opts.autoApplyMode,
    allowWebAccess: opts.allowWebAccess,
    isSubagent: opts.isSubagent,
    allowedToolGroups: opts.allowedToolGroups,
  });
  const filePath = path.join(tmpdir(), `valkade-claude-mcp-${randomUUID()}.json`);
  await fs.writeFile(filePath, JSON.stringify(configObj), { encoding: 'utf-8', mode: 0o600 });
  return filePath;
}

async function drainValkadeBridgeEvents(
  sessionId: string,
  emit: (payload: ParsedAgentStreamPayload) => void,
): Promise<SubagentRef[]> {
  const spawnedSubagents: SubagentRef[] = [];
  try {
    let events: Array<{ type?: string; themeProposal?: ThemeProposalPayload; subagent?: SubagentRef }> = [];
    if (bridgeTestOverrides?.drainEvents) {
      events = await bridgeTestOverrides.drainEvents(sessionId);
    } else {
      const res = await pythonControlFetch('/claude-bridge/events/drain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId }),
      });
      if (!res.ok) {
        return spawnedSubagents;
      }
      const data = (await res.json()) as { events?: unknown };
      if (Array.isArray(data?.events)) {
        events = data.events as Array<{ type?: string; themeProposal?: ThemeProposalPayload; subagent?: SubagentRef }>;
      }
    }
    for (const ev of events) {
      if (ev?.type === 'theme_proposal' && ev.themeProposal) {
        emit({ type: 'theme_proposal', themeProposal: ev.themeProposal });
      } else if (ev?.type === 'subagent_spawned' && ev.subagent?.conversationId) {
        spawnedSubagents.push(ev.subagent);
      }
    }
  } catch (err) {
    console.warn('[claude-cli] Draining ValkAde bridge events failed:', err);
  }
  return spawnedSubagents;
}

/** Kill a child process and its descendants cleanly on Windows and POSIX. */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

/** Cancel and resolve any pending approval or question cards for a conversation so waiters never hang. */
function cancelConversationPendingCards(conversationId: string): void {
  for (const [reqId, p] of pendingApprovals.entries()) {
    if (p.conversationId === conversationId) {
      pendingApprovals.delete(reqId);
      p.resolve('cancel', '');
    }
  }
  for (const [reqId, q] of pendingQuestions.entries()) {
    if (q.conversationId === conversationId) {
      pendingQuestions.delete(reqId);
      q.resolve('cancel', []);
    }
  }
}

/** Clear in-memory Claude CLI session state for a conversation (called on delete or timeline rewind). */
export function clearClaudeCliConversationState(conversationId: string): void {
  const id = conversationId.trim();
  if (!id) {
    return;
  }
  sessionAllowedTools.delete(id);
  cancelConversationPendingCards(id);
}

/** Kill every active Claude CLI subprocess (called on app quit). */
export function killAllClaudeCliProcesses(): void {
  for (const child of activeChildren.values()) {
    killProcessTree(child);
  }
  activeChildren.clear();
  for (const p of pendingApprovals.values()) {
    p.resolve('cancel', '');
  }
  pendingApprovals.clear();
  for (const q of pendingQuestions.values()) {
    q.resolve('cancel', []);
  }
  pendingQuestions.clear();
}

export function hasPendingClaudeCliApproval(conversationId: string, requestId?: string): boolean {
  if (!requestId) {
    return false;
  }
  const entry = pendingApprovals.get(requestId);
  return (
    !!entry &&
    (entry.conversationId === conversationId || entry.parentConversationId === conversationId)
  );
}

export function resolveClaudeCliApproval(
  conversationId: string,
  requestId: string,
  action: AcceptCommandAction,
  note = '',
): boolean {
  const entry = pendingApprovals.get(requestId);
  if (
    !entry ||
    (entry.conversationId !== conversationId && entry.parentConversationId !== conversationId)
  ) {
    return false;
  }
  pendingApprovals.delete(requestId);
  entry.resolve(action, note);
  return true;
}

export function hasPendingClaudeCliQuestion(conversationId: string, requestId?: string): boolean {
  if (!requestId) {
    return false;
  }
  const entry = pendingQuestions.get(requestId);
  return !!entry && entry.conversationId === conversationId;
}

export function resolveClaudeCliQuestion(
  conversationId: string,
  requestId: string,
  action: 'submit' | 'cancel',
  answers: { questionId: string; optionId?: string; otherText?: string }[],
): boolean {
  const entry = pendingQuestions.get(requestId);
  if (!entry || entry.conversationId !== conversationId) {
    return false;
  }
  pendingQuestions.delete(requestId);
  entry.resolve(action, answers);
  return true;
}

/** Build the CLI arguments enforcing ValkAde's mode, web access, approvals, MCP bridge, sub-agent policy, and session resume. */
export function buildClaudeCliArgs(opts: {
  modelId: string;
  effort: string;
  sessionId: string | null;
  applyMode: boolean;
  autoApplyMode: boolean;
  composerMode: string;
  allowWebAccess: boolean;
  settings: ClaudeCliSettings;
  workspaceNotes: string[];
  mcpConfigPath?: string | null;
  /** True when ValkAde MCP bridge is attached (as opposed to an empty strict MCP config file). */
  mcpBridgeAttached?: boolean;
  /** Whether Settings → Subagents allows the main agent to spawn ValkAde sub-agents. */
  subagentsEnabled?: boolean;
  /** Present when running an ephemeral sub-agent turn (enforces role tools & strict isolation). */
  subagent?: ClaudeCliSubagentOptions;
}): string[] {
  const args: string[] = [
    '-p',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
  ];

  const isSubagent = Boolean(opts.subagent);
  const role = opts.subagent?.role ?? null;
  const allowedGroups = role ? new Set(role.tools) : null;
  const groupAllowed = (group: string): boolean => allowedGroups === null || allowedGroups.has(group);

  const model = opts.modelId.trim() || DEFAULT_CLAUDE_CLI_MODEL_ID;
  if (model) {
    args.push('--model', model);
  }
  const modelMeta = findClaudeCliModel(model, getCachedClaudeCliModels());

  const rawEffort = opts.effort.trim().toLowerCase();
  const validEfforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
  if (validEfforts.has(rawEffort)) {
    if (!modelMeta) {
      args.push('--effort', rawEffort);
    } else if (modelMeta.effortLevels.length > 0) {
      const effectiveEffort = modelMeta.effortLevels.includes(rawEffort)
        ? rawEffort
        : modelMeta.defaultEffort && modelMeta.effortLevels.includes(modelMeta.defaultEffort)
          ? modelMeta.defaultEffort
          : '';
      if (effectiveEffort) {
        args.push('--effort', effectiveEffort);
      }
    }
  }

  const autoCompact = (opts.settings.autoCompact ?? 'auto').trim().toLowerCase();
  if (autoCompact && autoCompact !== 'auto') {
    args.push('--autocompact', autoCompact);
  }

  if (opts.settings.fastMode) {
    if (!modelMeta || modelMeta.supportsFastMode) {
      args.push('--settings', JSON.stringify({ fastMode: true }));
    }
  }

  if (isSubagent) {
    args.push('--no-session-persistence');
  } else if (opts.sessionId?.trim()) {
    args.push('--resume', opts.sessionId.trim());
  }

  const readOnly = !opts.applyMode || opts.composerMode === 'ask' || role?.readOnly === true;
  const strictMcp = isSubagent && (readOnly || !groupAllowed('mcp'));

  // Attach ValkAde's local MCP bridge alongside Claude Code's own `~/.claude` MCP servers
  // (or exclusively via `--strict-mcp-config` when a sub-agent role disallows user MCP servers).
  const hasMcpConfigPath = Boolean(opts.mcpConfigPath?.trim());
  const bridgeActive = hasMcpConfigPath && opts.mcpBridgeAttached !== false;
  if (hasMcpConfigPath && opts.mcpConfigPath) {
    args.push('--mcp-config', opts.mcpConfigPath.trim());
    if (strictMcp) {
      args.push('--strict-mcp-config');
    }
  }

  if (bridgeActive) {
    const allowedBridge: string[] = [];
    if (groupAllowed('lsp')) {
      allowedBridge.push(...CLAUDE_CLI_BRIDGE_LSP_READ_TOOLS);
    }
    if (groupAllowed('commands') && (!isSubagent || !readOnly)) {
      allowedBridge.push('mcp__valkade__check_user_terminals');
    }
    if (groupAllowed('search')) {
      allowedBridge.push('mcp__valkade__retrieve_workspace_semantic');
    }
    if (!isSubagent && opts.subagentsEnabled) {
      allowedBridge.push(...CLAUDE_CLI_BRIDGE_SUBAGENT_TOOLS);
    }
    if (allowedBridge.length > 0) {
      args.push('--allowedTools', allowedBridge.join(','));
    }
  }

  // Tool policy: always disable CronCreate; gate web, write/shell, and sub-agent capabilities.
  const disallowed = new Set<string>(['CronCreate']);
  if (!opts.allowWebAccess || !groupAllowed('web')) {
    disallowed.add('WebSearch');
    disallowed.add('WebFetch');
    if (bridgeActive) {
      disallowed.add('mcp__valkade__screenshot_webpage');
    }
  }

  if (isSubagent) {
    // Sub-agents never spawn nested sub-agents, ask the user questions, enter plan mode, or propose themes.
    disallowed.add('Agent');
    disallowed.add('AskUserQuestion');
    disallowed.add('EnterPlanMode');
    disallowed.add('ExitPlanMode');
    if (bridgeActive) {
      disallowed.add('mcp__valkade__propose_theme');
      for (const tool of CLAUDE_CLI_BRIDGE_SUBAGENT_TOOLS) {
        disallowed.add(tool);
      }
    }
    if (!groupAllowed('read')) {
      disallowed.add('Read');
    }
    if (!groupAllowed('search')) {
      disallowed.add('Glob');
      disallowed.add('Grep');
      if (bridgeActive) {
        disallowed.add('mcp__valkade__retrieve_workspace_semantic');
      }
    }
    if (!groupAllowed('lsp')) {
      disallowed.add('LSP');
      if (bridgeActive) {
        for (const tool of CLAUDE_CLI_BRIDGE_LSP_READ_TOOLS) {
          disallowed.add(tool);
        }
      }
    }
    if (!groupAllowed('commands')) {
      disallowed.add('Bash');
      disallowed.add('PowerShell');
      if (bridgeActive) {
        disallowed.add('mcp__valkade__check_user_terminals');
      }
    }
    if (!groupAllowed('edit')) {
      disallowed.add('Edit');
      disallowed.add('MultiEdit');
      disallowed.add('Write');
      disallowed.add('NotebookEdit');
      if (bridgeActive) {
        disallowed.add('mcp__valkade__lsp_rename_symbol');
      }
    }
  } else if (opts.subagentsEnabled === false || (bridgeActive && opts.subagentsEnabled)) {
    // Either sub-agents are turned off in Settings, or ValkAde's bridged `spawn_subagent` replaces native `Agent`.
    disallowed.add('Agent');
  }

  if (readOnly) {
    args.push('--permission-mode', 'plan');
    disallowed.add('Edit');
    disallowed.add('MultiEdit');
    disallowed.add('Write');
    disallowed.add('NotebookEdit');
    disallowed.add('Bash');
    disallowed.add('PowerShell');
    if (bridgeActive) {
      disallowed.add('mcp__valkade__lsp_rename_symbol');
      if (isSubagent) {
        disallowed.add('mcp__valkade__check_user_terminals');
      }
    }
  } else if (opts.composerMode === 'plan') {
    args.push('--permission-mode', 'plan');
    if (bridgeActive) {
      disallowed.add('mcp__valkade__lsp_rename_symbol');
    }
  } else if (opts.autoApplyMode) {
    args.push('--permission-mode', 'bypassPermissions');
  } else if (opts.settings.routeApprovals) {
    args.push('--permission-mode', 'manual', '--permission-prompts', 'host');
  } else {
    args.push('--permission-mode', 'acceptEdits');
  }

  if (disallowed.size > 0) {
    args.push('--disallowedTools', [...disallowed].join(','));
  }

  const promptSections: string[] = [];
  if (isSubagent) {
    promptSections.push(
      'You are a ValkAde sub-agent executing a single delegated task from the main agent. ' +
        'Work independently with your allowed tools, do not ask the user questions, and conclude with a concise, factual report for the main agent.',
    );
    if (role?.instructions?.trim()) {
      const heading = role.name.trim() ? `Role instructions (${role.name.trim()}):` : 'Role instructions:';
      promptSections.push(`${heading}\n${role.instructions.trim()}`);
    }
  }
  if (bridgeActive) {
    const bridgeLines: string[] = [];
    if (groupAllowed('lsp')) {
      bridgeLines.push(
        '- Use `lsp_get_diagnostics`, `lsp_find_definition`, `lsp_find_references`, `lsp_hover`, `lsp_get_document_symbols`, `lsp_workspace_symbols`, `lsp_find_implementations`, `lsp_call_hierarchy`, `lsp_type_hierarchy`' +
          (!readOnly && opts.composerMode !== 'plan' && groupAllowed('edit') ? ', and `lsp_rename_symbol`' : '') +
          ' for live language-server intelligence.',
      );
    }
    if (groupAllowed('commands') && (!isSubagent || !readOnly)) {
      bridgeLines.push('- Use `check_user_terminals` to inspect output from the user\'s open ValkAde terminal tabs.');
    }
    if (groupAllowed('search')) {
      bridgeLines.push('- Use `retrieve_workspace_semantic` for conceptual / topic search across the indexed workspace.');
    }
    if (!isSubagent) {
      bridgeLines.push('- Use `propose_theme` when the user asks to design or restyle a ValkAde UI theme.');
      if (opts.subagentsEnabled) {
        bridgeLines.push(
          '- Use `spawn_subagent`, `wait_for_subagents`, and `stop_subagent` to delegate independent work to ValkAde sub-agents (including any configured roles described on `spawn_subagent`). If background sub-agents are still running and you have no other work, end your turn instead of polling `wait_for_subagents` in a loop — ValkAde automatically resumes you when their reports arrive.',
        );
      }
    }
    if (opts.allowWebAccess && groupAllowed('web')) {
      bridgeLines.push('- Use `screenshot_webpage` to capture a public HTTP(S) webpage screenshot.');
    }
    if (bridgeLines.length > 0) {
      promptSections.push(
        ['ValkAde workspace tools are attached via the `valkade` MCP server (`mcp__valkade__*`):', ...bridgeLines].join(
          '\n',
        ),
      );
    }
  }
  if (opts.workspaceNotes.length > 0) {
    promptSections.push(['Workspace notes from ValkAde:', ...opts.workspaceNotes.map((n) => `- ${n}`)].join('\n'));
  }
  if (promptSections.length > 0) {
    args.push('--append-system-prompt', promptSections.join('\n\n'));
  }

  return args;
}

/** Short human-readable pill label for a Claude Code built-in or ValkAde MCP bridge tool. */
export function formatClaudeToolLabel(toolName: string): string {
  switch (toolName) {
    case 'Read':
      return 'Read file';
    case 'Write':
      return 'Write file';
    case 'Edit':
    case 'MultiEdit':
      return 'Edit file';
    case 'NotebookEdit':
      return 'Edit notebook';
    case 'Glob':
      return 'Find files';
    case 'Grep':
      return 'Search code';
    case 'Bash':
    case 'PowerShell':
      return 'Run command';
    case 'WebSearch':
      return 'Web search';
    case 'WebFetch':
      return 'Fetch webpage';
    case 'Agent':
      return 'Sub-agent';
    case 'AskUserQuestion':
      return 'Ask question';
    case 'EnterPlanMode':
      return 'Enter plan mode';
    case 'ExitPlanMode':
      return 'Exit plan mode';
    case 'mcp__valkade__lsp_rename_symbol':
      return 'Rename symbol via LSP';
    case 'mcp__valkade__screenshot_webpage':
      return 'Capture webpage screenshot';
    case 'mcp__valkade__propose_theme':
      return 'Propose ValkAde UI theme';
    case 'mcp__valkade__spawn_subagent':
      return 'Sub-agent';
    case 'mcp__valkade__wait_for_subagents':
      return 'Wait for sub-agents';
    case 'mcp__valkade__stop_subagent':
      return 'Stop sub-agent';
    default:
      if (toolName.startsWith('mcp__valkade__')) {
        return toolName.slice('mcp__valkade__'.length).replace(/_/g, ' ');
      }
      return toolName || 'Tool';
  }
}

function relativizeIfInWorkspace(raw: string, workspaceRoot: string | null): string {
  const trimmed = raw.trim();
  if (!trimmed || !workspaceRoot) {
    return trimmed;
  }
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : null;
  if (!abs) {
    return trimmed.replace(/\\/g, '/');
  }
  const rel = path.relative(workspaceRoot, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, '/');
  }
  return trimmed;
}

function summarizeToolInput(toolName: string, input: unknown, workspaceRoot: string | null = null): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return '';
  }
  const rec = input as Record<string, unknown>;
  if ((toolName === 'Bash' || toolName === 'PowerShell') && typeof rec['command'] === 'string') {
    return rec['command'].trim().slice(0, 140);
  }
  if (toolName === 'mcp__valkade__lsp_rename_symbol') {
    const sym = typeof rec['symbol'] === 'string' ? rec['symbol'].trim() : '';
    const next = typeof rec['new_name'] === 'string' ? rec['new_name'].trim() : '';
    const rel = typeof rec['relative_path'] === 'string' ? rec['relative_path'].trim() : '';
    if (sym && next) {
      return `${sym} → ${next}${rel ? ` (${rel})` : ''}`.slice(0, 140);
    }
  }
  if (toolName === 'mcp__valkade__propose_theme') {
    const theme = rec['theme'];
    if (theme && typeof theme === 'object' && !Array.isArray(theme)) {
      const name = typeof (theme as Record<string, unknown>)['name'] === 'string' ? ((theme as Record<string, unknown>)['name'] as string).trim() : '';
      if (name) {
        return name.slice(0, 140);
      }
    }
  }
  if (toolName === 'mcp__valkade__spawn_subagent') {
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
    const role = typeof rec['role'] === 'string' ? rec['role'].trim() : '';
    if (name) {
      return (role ? `${name} (${role})` : name).slice(0, 140);
    }
  }
  if (toolName === 'mcp__valkade__wait_for_subagents') {
    const names = Array.isArray(rec['names'])
      ? rec['names'].filter((n): n is string => typeof n === 'string' && n.trim().length > 0).map((n) => n.trim())
      : [];
    if (names.length > 0) {
      return names.join(', ').slice(0, 140);
    }
  }
  if (toolName === 'mcp__valkade__stop_subagent') {
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
    if (name) {
      return name.slice(0, 140);
    }
  }
  for (const key of ['file_path', 'relative_path', 'notebook_path', 'path']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      return relativizeIfInWorkspace(val, workspaceRoot).slice(0, 140);
    }
  }
  for (const key of ['pattern', 'query', 'url', 'description', 'prompt']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim().slice(0, 140);
    }
  }
  return '';
}

/** Build a compact unified diff for Claude Code `Edit` / `Write` calls so ValkAde renders inline diffs. */
export function buildClaudeEditToolDiff(toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const rec = input as Record<string, unknown>;
  const maxLines = 120;

  if (toolName === 'Edit') {
    const oldStr = typeof rec['old_string'] === 'string' ? rec['old_string'] : '';
    const newStr = typeof rec['new_string'] === 'string' ? rec['new_string'] : '';
    if (!oldStr && !newStr) {
      return undefined;
    }
    const oldLines = oldStr ? oldStr.replace(/\r\n/g, '\n').split('\n') : [];
    const newLines = newStr ? newStr.replace(/\r\n/g, '\n').split('\n') : [];
    const out: string[] = [`@@ -1,${oldLines.length} +1,${newLines.length} @@`];
    let emitted = 0;
    for (const l of oldLines) {
      if (emitted >= maxLines) {
        out.push(`\\ Diff cut: ${oldLines.length + newLines.length - emitted} more lines`);
        return out.join('\n');
      }
      out.push(`-${l}`);
      emitted += 1;
    }
    for (const l of newLines) {
      if (emitted >= maxLines) {
        out.push(`\\ Diff cut: ${oldLines.length + newLines.length - emitted} more lines`);
        return out.join('\n');
      }
      out.push(`+${l}`);
      emitted += 1;
    }
    return out.join('\n');
  }

  if (toolName === 'Write') {
    const content = typeof rec['content'] === 'string' ? rec['content'] : '';
    if (!content) {
      return undefined;
    }
    const newLines = content.replace(/\r\n/g, '\n').split('\n');
    const out: string[] = [`@@ -0,0 +1,${newLines.length} @@`];
    const shown = newLines.slice(0, maxLines);
    for (const l of shown) {
      out.push(`+${l}`);
    }
    if (newLines.length > maxLines) {
      out.push(`\\ Diff cut: ${newLines.length - maxLines} more lines (+${newLines.length - maxLines} -0)`);
    }
    return out.join('\n');
  }

  return undefined;
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)['text'] === 'string') {
        parts.push((item as Record<string, unknown>)['text'] as string);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function buildAcceptCommandFromControl(
  requestId: string,
  toolName: string,
  input: unknown,
): AcceptCommandPayload {
  const rec = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const commandText =
    (toolName === 'Bash' || toolName === 'PowerShell') && typeof rec['command'] === 'string'
      ? rec['command']
      : summarizeToolInput(toolName, input) || JSON.stringify(rec).slice(0, 300);

  const details: string[] = [`Claude Code tool: ${toolName}`];
  if (typeof rec['description'] === 'string' && rec['description'].trim()) {
    details.push(rec['description'].trim());
  }
  if (typeof rec['file_path'] === 'string' && rec['file_path'].trim()) {
    details.push(`Path: ${rec['file_path'].trim()}`);
  }

  return {
    version: 1,
    requestId,
    kind: 'claude_cli_tool',
    title: `Claude Code wants to ${formatClaudeToolLabel(toolName).toLowerCase()}`,
    message: `Approve this ${toolName} action from Claude Code, or deny it to keep working without running it.`,
    confirmLabel: 'Allow',
    confirmSessionLabel: `Allow ${toolName} this session`,
    cancelLabel: 'Deny',
    commandText,
    details,
  };
}

function buildAgentQuestionFromControl(
  requestId: string,
  input: unknown,
): { payload: AgentQuestionPayload; meta: PendingQuestion['questions'] } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  const rec = input as Record<string, unknown>;
  const rawQuestions = Array.isArray(rec['questions']) ? rec['questions'] : [];
  if (rawQuestions.length === 0) {
    return null;
  }

  const prompts: QuestionPrompt[] = [];
  const meta: PendingQuestion['questions'] = [];

  rawQuestions.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return;
    }
    const q = raw as Record<string, unknown>;
    const promptText = typeof q['question'] === 'string' ? q['question'].trim() : '';
    if (!promptText) {
      return;
    }
    const qid = `cc-q-${idx + 1}`;
    const rawOpts = Array.isArray(q['options']) ? q['options'] : [];
    const optionLabelById = new Map<string, string>();
    const options = rawOpts
      .map((opt, oi) => {
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
          return null;
        }
        const o = opt as Record<string, unknown>;
        const label = typeof o['label'] === 'string' ? o['label'].trim() : '';
        if (!label) {
          return null;
        }
        const oid = `${qid}-opt-${oi + 1}`;
        optionLabelById.set(oid, label);
        const description = typeof o['description'] === 'string' && o['description'].trim() ? o['description'].trim() : undefined;
        return { id: oid, label, ...(description ? { description } : {}) };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    prompts.push({
      id: qid,
      prompt: promptText,
      options,
      allowOther: true,
    });
    meta.push({ id: qid, prompt: promptText, optionLabelById });
  });

  if (prompts.length === 0) {
    return null;
  }

  return {
    payload: {
      version: 1,
      requestId,
      title: 'Claude Code has a question',
      message: 'Select an option or enter your own answer so Claude Code can continue.',
      submitLabel: 'Submit answers',
      cancelLabel: 'Cancel',
      questions: prompts,
    },
    meta,
  };
}

/** Detect rate-limit messaging in a Claude Code error result and estimate reset timestamp. */
export function parseClaudeRateLimitReset(text: string, now: number = Date.now()): { limited: boolean; resetAt: number } {
  const lower = text.toLowerCase();
  const isLimited =
    lower.includes('rate limit') ||
    lower.includes('usage limit') ||
    lower.includes('5-hour') ||
    lower.includes('5 hour') ||
    lower.includes('too many requests') ||
    lower.includes('overloaded');
  if (!isLimited) {
    return { limited: false, resetAt: 0 };
  }
  // Avoid mistaking "5-hour" / "5 hour" window descriptions for the actual reset countdown.
  const withoutWindowLabel = lower.replace(/\b5[\s-]+hour\b/g, ' ');
  const parseDurationMs = (src: string): number => {
    const hm = src.match(/(\d+)\s*h(?:ours?|rs?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?/);
    if (hm) {
      const hours = Number.parseInt(hm[1], 10) || 0;
      const mins = Number.parseInt(hm[2] || '0', 10) || 0;
      const ms = (hours * 60 + mins) * 60_000;
      if (ms > 0) {
        return ms;
      }
    }
    const mOnly = src.match(/(\d+)\s*m(?:in(?:ute)?s?)\b/);
    if (mOnly) {
      const mins = Number.parseInt(mOnly[1], 10) || 0;
      if (mins > 0) {
        return mins * 60_000;
      }
    }
    return 0;
  };
  const resetClause = withoutWindowLabel.match(/(?:resets?|try again|retry|wait)\s+(?:in\s+)?(.+)/);
  const ms = (resetClause ? parseDurationMs(resetClause[1]!) : 0) || parseDurationMs(withoutWindowLabel);
  if (ms > 0) {
    return { limited: true, resetAt: now + ms };
  }
  // Default 60-minute backoff indicator when exact reset isn't stated.
  return { limited: true, resetAt: now + 60 * 60_000 };
}

const ATTACHED_IMAGE_HINT_RE = /^Attached image:\s*(.+?)\s*\(use read_workspace_image\b/i;
const DATA_IMAGE_URL_RE = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

function imageMediaTypeForPath(filePath: string): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  switch (path.extname(filePath).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    default:
      return null;
  }
}

function normalizeImageMediaType(raw: string): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  const lower = raw.trim().toLowerCase();
  if (lower === 'image/jpg' || lower === 'image/jpeg') return 'image/jpeg';
  if (lower === 'image/png' || lower === 'image/gif' || lower === 'image/webp') return lower;
  return null;
}

/**
 * Convert ValkAde `message` + `structuredContent` (workspace image attachments, inline `image_url`
 * data URLs, and attached file/folder hints) into Claude Code NDJSON `user` message content.
 */
export async function buildClaudeUserMessageContent(
  message: string,
  structuredContent: readonly Record<string, unknown>[] | undefined,
  workspaceRoot: string | null,
): Promise<string | Array<Record<string, unknown>>> {
  if (!structuredContent || structuredContent.length === 0) {
    return message;
  }

  const blocks: Array<Record<string, unknown>> = [];
  const trimmedMsg = (message || '').trim();
  let sawUserText = false;
  const resolvedRoot = workspaceRoot?.trim() ? path.resolve(workspaceRoot.trim()) : null;

  for (const part of structuredContent) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) {
      continue;
    }
    const kind = typeof part['type'] === 'string' ? part['type'].trim().toLowerCase() : '';

    if (kind === 'image_url') {
      const imgObj =
        part['image_url'] && typeof part['image_url'] === 'object' && !Array.isArray(part['image_url'])
          ? (part['image_url'] as Record<string, unknown>)
          : null;
      const url = typeof imgObj?.['url'] === 'string' ? imgObj['url'].trim() : '';
      const m = DATA_IMAGE_URL_RE.exec(url);
      if (m) {
        const mediaType = normalizeImageMediaType(m[1]!);
        const data = m[2]!.replace(/\s+/g, '');
        if (mediaType && data) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: mediaType, data },
          });
        }
      }
      continue;
    }

    if (kind === 'text') {
      const rawText = typeof part['text'] === 'string' ? part['text'] : '';
      const trimmed = rawText.trim();
      if (!trimmed) {
        continue;
      }
      if (trimmedMsg && trimmed === trimmedMsg) {
        sawUserText = true;
      }

      const imgMatch = ATTACHED_IMAGE_HINT_RE.exec(trimmed);
      if (imgMatch && resolvedRoot) {
        const rel = imgMatch[1]!.trim();
        const candidate = path.resolve(resolvedRoot, rel);
        const relCheck = path.relative(resolvedRoot, candidate);
        const insideWorkspace =
          relCheck === '' || (!relCheck.startsWith('..') && !path.isAbsolute(relCheck));
        const mediaType = insideWorkspace ? imageMediaTypeForPath(candidate) : null;
        if (insideWorkspace && mediaType) {
          try {
            const st = await fs.stat(candidate);
            if (st.isFile() && st.size > 0 && st.size <= MAX_INLINE_IMAGE_BYTES) {
              const buf = await fs.readFile(candidate);
              blocks.push({
                type: 'image',
                source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') },
              });
              blocks.push({ type: 'text', text: `Attached image: ${rel}` });
              continue;
            }
          } catch (err) {
            console.warn('[claude-cli] Failed to read attached workspace image:', rel, err);
          }
        }
        // Fallback when unreadable, oversized, or unsupported format (e.g. .bmp): pass clean path hint.
        blocks.push({ type: 'text', text: `Attached image: ${rel}` });
        continue;
      }

      blocks.push({ type: 'text', text: rawText });
    }
  }

  if (trimmedMsg && !sawUserText) {
    blocks.unshift({ type: 'text', text: message });
  }

  return blocks.length > 0 ? blocks : message;
}

const CLAUDE_TITLE_SYSTEM_PROMPT =
  'You output a single very short title for a chat thread. ' +
  'Rules: maximum 8 words; no quotation marks; no newlines; ' +
  'concise topic label. Output only the title text, nothing else.';

const TITLE_PER_TURN_CHAR_LIMIT = 800;
const TITLE_MAX_TRANSCRIPT_CHARS = 8_000;
const TITLE_TIMEOUT_MS = 20_000;

export function sanitizeClaudeSuggestedTitle(raw: string): string {
  const first = (raw || '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!first) {
    return '';
  }
  const stripped = first.replace(/^["'\[\(]+|["\'\]\)]+$/g, '').trim();
  return stripped.replace(/\s+/g, ' ').slice(0, 120);
}

/** Generate a short conversation title using the user's Claude Code subscription (zero API key). */
export async function suggestClaudeCliConversationTitle(opts: {
  messages: readonly { role: string; text?: string }[];
  provider: LlmProviderConfig;
  modelOverride?: string;
}): Promise<string> {
  const lines: string[] = [];
  let total = 0;
  for (const m of opts.messages) {
    if (m.role !== 'user' && m.role !== 'assistant') {
      continue;
    }
    const body = (m.text ?? '').trim().slice(0, TITLE_PER_TURN_CHAR_LIMIT);
    if (!body) {
      continue;
    }
    const chunk = `${m.role === 'user' ? 'User' : 'Assistant'}: ${body}`;
    if (total + chunk.length + 1 > TITLE_MAX_TRANSCRIPT_CHARS) {
      break;
    }
    lines.push(chunk);
    total += chunk.length + 1;
  }
  if (lines.length === 0) {
    return '';
  }

  const cliPath = await resolveClaudeCliExecutable();
  if (!cliPath) {
    return '';
  }

  const settings = normalizeClaudeCliSettings(opts.provider.claudeCli);
  const catalog = getCachedClaudeCliModels();
  const haiku =
    catalog.find((m) => m.id === 'claude-haiku-5-5') ??
    catalog.find((m) => m.id === 'claude-haiku-4-5-20251001') ??
    catalog.find((m) => /haiku/i.test(m.id));
  const titleModel =
    haiku?.id ??
    (opts.modelOverride || opts.provider.models[0]?.model || DEFAULT_CLAUDE_CLI_MODEL_ID).trim();

  const args = [
    '-p',
    '--output-format',
    'text',
    '--no-session-persistence',
    '--tools',
    '',
    '--model',
    titleModel,
    '--system-prompt',
    CLAUDE_TITLE_SYSTEM_PROMPT,
  ];
  const env = buildClaudeCliEnv(settings.configDir);
  const prompt = `Conversation excerpt:\n\n${lines.join('\n')}`;

  return new Promise<string>((resolve) => {
    let settled = false;
    let out = '';
    const done = (val: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    let child: ChildProcess;
    try {
      child = spawnImpl(cliPath, args, {
        cwd: homedir(),
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      done('');
      return;
    }

    const timer = setTimeout(() => {
      killProcessTree(child);
      done('');
    }, TITLE_TIMEOUT_MS);

    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      if (out.length < 4_096) {
        out += chunk;
      }
    });
    child.once('error', () => done(''));
    child.once('close', (code) => {
      done(code === 0 ? sanitizeClaudeSuggestedTitle(out) : '');
    });

    try {
      child.stdin?.write(prompt);
      child.stdin?.end();
    } catch {
      // ignore
    }
  });
}

function writeJsonLine(child: ChildProcess, obj: Record<string, unknown>): void {
  if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
    return;
  }
  try {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  } catch (err) {
    console.warn('[claude-cli] Failed to write stdin line:', err);
  }
}

const SUBAGENT_MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
const LSP_READ_BRIDGE_TOOL_SET = new Set<string>(CLAUDE_CLI_BRIDGE_LSP_READ_TOOLS);

/** Defense-in-depth check for `can_use_tool` control requests on sub-agent turns. */
function isToolDisallowedForSubagent(
  toolName: string,
  role: ClaudeCliSubagentRoleOptions | null,
  readOnly: boolean,
  allowWebAccess: boolean,
): boolean {
  const name = toolName.trim();
  if (
    name === 'AskUserQuestion' ||
    name === 'EnterPlanMode' ||
    name === 'ExitPlanMode' ||
    name === 'Agent' ||
    name === 'CronCreate' ||
    name === 'mcp__valkade__propose_theme' ||
    isSubagentValkadeBridgeTool(name)
  ) {
    return true;
  }
  const allowedGroups = role ? new Set(role.tools) : null;
  const groupAllowed = (group: string): boolean => allowedGroups === null || allowedGroups.has(group);

  if (name === 'Read') {
    return !groupAllowed('read');
  }
  if (name === 'Glob' || name === 'Grep' || name === 'mcp__valkade__retrieve_workspace_semantic') {
    return !groupAllowed('search');
  }
  if (name === 'LSP' || LSP_READ_BRIDGE_TOOL_SET.has(name)) {
    return !groupAllowed('lsp');
  }
  if (name === 'WebSearch' || name === 'WebFetch' || name === 'mcp__valkade__screenshot_webpage') {
    return !allowWebAccess || !groupAllowed('web');
  }
  if (name === 'Bash' || name === 'PowerShell' || name === 'mcp__valkade__check_user_terminals') {
    return readOnly || !groupAllowed('commands');
  }
  if (
    name === 'Edit' ||
    name === 'MultiEdit' ||
    name === 'Write' ||
    name === 'NotebookEdit' ||
    name === 'mcp__valkade__lsp_rename_symbol'
  ) {
    return readOnly || !groupAllowed('edit');
  }
  if (name.startsWith('mcp__') && !name.startsWith('mcp__valkade__')) {
    return readOnly || !groupAllowed('mcp');
  }
  return false;
}

/** Match one completed `mcp__valkade__spawn_subagent` result to its drained `SubagentRef`. */
function claimSpawnedSubagentRef(queue: SubagentRef[], resultText: string): SubagentRef | undefined {
  if (queue.length === 0) {
    return undefined;
  }
  const idMatch = /\(id\s+([A-Za-z0-9_-]{8,64})\)/.exec(resultText);
  if (idMatch) {
    const idx = queue.findIndex((s) => s.conversationId === idMatch[1]);
    if (idx >= 0) {
      return queue.splice(idx, 1)[0];
    }
  }
  const nameMatch = /`([^`]+)`/.exec(resultText);
  if (nameMatch) {
    const idx = queue.findIndex((s) => s.name === nameMatch[1]);
    if (idx >= 0) {
      return queue.splice(idx, 1)[0];
    }
  }
  return queue.shift();
}

interface SubagentCapturedBefore {
  existed: boolean;
  content: string | null;
  rawBytes: Buffer | null;
  size: number;
  mtimeMs: number;
  newline: 'lf' | 'crlf';
}

function extractEditTargetPaths(toolName: string, input: unknown): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return [];
  }
  const rec = input as Record<string, unknown>;
  const lower = toolName.toLowerCase();
  const out: string[] = [];
  if (lower === 'edit' || lower === 'write' || lower === 'multiedit') {
    if (typeof rec['file_path'] === 'string') out.push(rec['file_path']);
    if (typeof rec['path'] === 'string') out.push(rec['path']);
  } else if (lower === 'notebookedit') {
    if (typeof rec['notebook_path'] === 'string') out.push(rec['notebook_path']);
  }
  return out;
}

/**
 * Per-tool file tracker for concurrent-safe `claude-cli` sub-agents.
 * Unlike main turns' whole-workspace `walkStats`, this only snapshots and journals files
 * explicitly targeted by this sub-agent's own edit/write calls so parallel agents never race.
 */
function createSubagentFileTracker(workspaceRoot: string) {
  const root = path.resolve(workspaceRoot);
  const beforeByPath = new Map<string, SubagentCapturedBefore>();
  const touchedPaths = new Set<string>();
  const journaledPaths = new Set<string>();

  const toRel = (rawPath: string): string | null => {
    const trimmed = rawPath.trim();
    if (!trimmed) return null;
    const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(root, trimmed);
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.replace(/\\/g, '/');
  };

  return {
    async captureBeforeToolEdit(toolName: string, input: unknown): Promise<void> {
      const targets = extractEditTargetPaths(toolName, input);
      for (const raw of targets) {
        const rel = toRel(raw);
        if (!rel) continue;
        touchedPaths.add(rel);
        if (beforeByPath.has(rel)) continue;
        try {
          const abs = resolveSafeWorkspacePath(root, rel);
          const st = await fs.stat(abs);
          if (!st.isFile() || st.size > SUBAGENT_MAX_SNAPSHOT_BYTES) {
            beforeByPath.set(rel, {
              existed: true,
              content: null,
              rawBytes: null,
              size: st.size,
              mtimeMs: st.mtimeMs,
              newline: 'lf',
            });
            continue;
          }
          const buf = await fs.readFile(abs);
          if (buf.includes(0)) {
            beforeByPath.set(rel, {
              existed: true,
              content: null,
              rawBytes: null,
              size: st.size,
              mtimeMs: st.mtimeMs,
              newline: 'lf',
            });
            continue;
          }
          const rawUtf8 = buf.toString('utf8');
          const newline: 'lf' | 'crlf' = rawUtf8.includes('\r\n') ? 'crlf' : 'lf';
          beforeByPath.set(rel, {
            existed: true,
            content: decodeWorkspaceFileContent(buf, 'utf-8'),
            rawBytes: buf,
            size: st.size,
            mtimeMs: st.mtimeMs,
            newline,
          });
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            beforeByPath.set(rel, { existed: false, content: null, rawBytes: null, size: 0, mtimeMs: 0, newline: 'lf' });
          } else {
            beforeByPath.set(rel, { existed: true, content: null, rawBytes: null, size: -1, mtimeMs: -1, newline: 'lf' });
          }
        }
      }
    },

    async emitJournals(parentTurnId: string, emit: (payload: ParsedAgentStreamPayload) => void): Promise<string[]> {
      const verifiedTouched: string[] = [];
      for (const rel of touchedPaths) {
        const before = beforeByPath.get(rel);
        let existsAfter = false;
        let afterStat: { size: number; mtimeMs: number } | null = null;
        let afterBytes: Buffer | null = null;
        try {
          const abs = resolveSafeWorkspacePath(root, rel);
          const st = await fs.stat(abs);
          existsAfter = st.isFile();
          if (existsAfter) {
            afterStat = { size: st.size, mtimeMs: st.mtimeMs };
            if (before?.rawBytes && st.size <= SUBAGENT_MAX_SNAPSHOT_BYTES) {
              afterBytes = await fs.readFile(abs);
            }
          }
        } catch {
          existsAfter = false;
        }
        // Skip files that were never created (e.g., Write was denied or failed).
        if (!before?.existed && !existsAfter) {
          continue;
        }
        // Skip existing files whose content did not change (e.g., Edit was denied or failed).
        if (before?.existed && existsAfter) {
          if (before.rawBytes && afterBytes && before.rawBytes.equals(afterBytes)) {
            continue;
          }
          if (!before.rawBytes && afterStat && before.size >= 0 && before.size === afterStat.size && before.mtimeMs === afterStat.mtimeMs) {
            continue;
          }
        }
        verifiedTouched.push(rel);
        if (journaledPaths.has(rel) || !parentTurnId.trim()) {
          continue;
        }
        journaledPaths.add(rel);
        const op: 'create' | 'modify' | 'delete' = !before?.existed
          ? 'create'
          : !existsAfter
            ? 'delete'
            : 'modify';
        emit({
          type: 'file_journal',
          fileJournal: {
            userMessageId: parentTurnId,
            relativePath: rel,
            op,
            beforeContent: op === 'create' ? null : (before?.content ?? null),
            beforeEncoding: 'utf-8',
            beforeNewline: before?.newline ?? 'lf',
          },
        });
      }
      return verifiedTouched;
    },
  };
}

function parseUsageTokens(raw: unknown): { promptTokens: number; outputTokens: number } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const usage = raw as Record<string, unknown>;
  const inTok = typeof usage['input_tokens'] === 'number' && Number.isFinite(usage['input_tokens']) ? Math.max(0, usage['input_tokens']) : 0;
  const outTok = typeof usage['output_tokens'] === 'number' && Number.isFinite(usage['output_tokens']) ? Math.max(0, usage['output_tokens']) : 0;
  const cacheRead =
    typeof usage['cache_read_input_tokens'] === 'number' && Number.isFinite(usage['cache_read_input_tokens'])
      ? Math.max(0, usage['cache_read_input_tokens'])
      : 0;
  const cacheCreate =
    typeof usage['cache_creation_input_tokens'] === 'number' && Number.isFinite(usage['cache_creation_input_tokens'])
      ? Math.max(0, usage['cache_creation_input_tokens'])
      : 0;
  const promptTokens = inTok + cacheRead + cacheCreate;
  if (promptTokens <= 0 && outTok <= 0) {
    return null;
  }
  return { promptTokens, outputTokens: outTok };
}

/** Execute one chat or sub-agent turn through the local Claude Code CLI and return a full summary. */
export async function runClaudeCliTurnWithSummary(opts: ClaudeCliTurnOptions): Promise<ClaudeCliTurnSummary> {
  const isSubagent = Boolean(opts.subagent);
  const role = opts.subagent?.role ?? null;
  const settings = normalizeClaudeCliSettings(opts.provider.claudeCli);
  const cliPath = await resolveClaudeCliExecutable();
  if (!cliPath) {
    const missingMsg =
      'Claude Code CLI (`claude`) was not found on PATH. Install Claude Code and re-check in Settings.';
    opts.emit({
      type: 'status',
      status: {
        id: 'claude-cli-missing',
        label: 'Claude Code CLI not found',
        detail: 'Install `claude` and sign in via Settings → Sources → Claude Code.',
        state: 'error',
        source: 'agent',
      },
    });
    opts.emit({
      type: 'chunk',
      delta: `Error: ${missingMsg}`,
    });
    return { outcome: 'error', finalText: '', partialText: '', errorDetail: missingMsg, touchedPaths: [] };
  }

  const profile = opts.provider.models[0];
  const modelId = (opts.modelOverride ?? profile?.model ?? DEFAULT_CLAUDE_CLI_MODEL_ID).trim();
  const effort = (opts.effortOverride ?? profile?.reasoningEffort ?? 'high').trim();
  const existingSessionId = isSubagent ? null : getClaudeCliSessionId(opts.conversationId);

  const effectiveReadOnly = !opts.applyMode || opts.composerMode === 'ask' || role?.readOnly === true;
  const needsStrictMcp = isSubagent && (effectiveReadOnly || (role !== null && !role.tools.includes('mcp')));

  let mcpConfigPath: string | null = null;
  let mcpBridgeAttached = false;
  if (settings.bridgeWorkspaceTools) {
    try {
      mcpConfigPath = await writeTurnMcpConfigFile({
        sessionId: opts.conversationId,
        workspaceRoot: opts.workspaceRoot,
        workspaceId: opts.workspaceId,
        userMessageId: opts.userMessageId,
        modelId,
        effort,
        applyMode: opts.applyMode && opts.composerMode !== 'ask' && opts.composerMode !== 'plan' && !role?.readOnly,
        autoApplyMode: opts.autoApplyMode,
        allowWebAccess: opts.allowWebAccess && (!role || role.tools.includes('web')),
        isSubagent,
        ...(isSubagent && role ? { allowedToolGroups: role.tools } : {}),
      });
      mcpBridgeAttached = Boolean(mcpConfigPath);
    } catch (err) {
      console.warn('[claude-cli] Failed to prepare ValkAde MCP bridge config:', err);
    }
  }
  if (!mcpConfigPath && needsStrictMcp) {
    try {
      mcpConfigPath = await writeEmptyMcpConfigFile();
      mcpBridgeAttached = false;
    } catch (err) {
      console.warn('[claude-cli] Failed to prepare strict empty MCP config:', err);
    }
  }

  const cleanupMcpConfig = async (): Promise<void> => {
    if (!mcpConfigPath) {
      return;
    }
    const target = mcpConfigPath;
    mcpConfigPath = null;
    await fs.unlink(target).catch(() => {});
  };

  const args = buildClaudeCliArgs({
    modelId,
    effort,
    sessionId: existingSessionId,
    applyMode: opts.applyMode,
    autoApplyMode: opts.autoApplyMode,
    composerMode: opts.composerMode,
    allowWebAccess: opts.allowWebAccess,
    settings,
    workspaceNotes: opts.workspaceNotes,
    mcpConfigPath,
    mcpBridgeAttached,
    subagentsEnabled: opts.subagentsEnabled,
    subagent: opts.subagent,
  });

  const env = buildClaudeCliEnv(settings.configDir);
  const cwd = opts.workspaceRoot?.trim() || homedir();

  let snapshot: ClaudeCliTurnSnapshot | null = null;
  const subagentTracker =
    isSubagent && opts.workspaceRoot?.trim() && !effectiveReadOnly
      ? createSubagentFileTracker(opts.workspaceRoot)
      : null;
  let child: ChildProcess | null = null;
  let onAbort: (() => void) | null = null;

  let accumulatedText = '';
  let lastResultText = '';
  let errorDetail = '';
  let touchedPaths: string[] = [];

  try {
    if (
      !isSubagent &&
      settings.captureTurnDiffs &&
      opts.workspaceRoot?.trim() &&
      opts.applyMode &&
      opts.composerMode !== 'ask'
    ) {
      try {
        snapshot = await captureWorkspacePreTurnSnapshot(opts.workspaceRoot);
      } catch (err) {
        console.warn('[claude-cli] Pre-turn snapshot failed:', err);
      }
    }

    if (opts.signal.aborted) {
      return { outcome: 'aborted', finalText: '', partialText: '', errorDetail: '', touchedPaths: [] };
    }

    // Prepare user content (including reading attached workspace images) BEFORE spawning so
    // child error/close listeners are attached synchronously with zero await window.
    const userContent = await buildClaudeUserMessageContent(
      opts.message,
      opts.structuredContent,
      opts.workspaceRoot,
    );

    if (opts.signal.aborted) {
      return { outcome: 'aborted', finalText: '', partialText: '', errorDetail: '', touchedPaths: [] };
    }

    child = spawnImpl(cliPath, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const spawnedChild = child;
    activeChildren.set(opts.conversationId, spawnedChild);

    let stderrBuf = '';
    let stdoutBuf = '';
    let streamedAnyText = false;
    let streamedTextInCurrentMessage = false;
    let sawResult = false;
    let turnFailed = false;
    let batchSeq = 0;
    let currentBatchId = '';
    // Claude Code `result.usage` is a cumulative sum across every API call in the turn.
    // Track per-step `message.usage` so ValkAde's context meter reflects actual context window size.
    let lastStepPromptTokens = 0;
    let lastStepOutputTokens = 0;
    const pendingSpawnedSubagents: SubagentRef[] = [];
    const toolInfoById = new Map<
      string,
      { name: string; detail: string; startedAt: number; toolBatch: string; toolDiff?: string }
    >();

    // Attach error/close listeners synchronously before any await so fast exits or spawn errors are never missed.
    const exitCodePromise = new Promise<number | null>((resolve) => {
      let resolved = false;
      const settle = (code: number | null): void => {
        if (resolved) {
          return;
        }
        resolved = true;
        cancelConversationPendingCards(opts.conversationId);
        resolve(code);
      };
      spawnedChild.once('error', (err) => {
        stderrBuf += err.message;
        settle(1);
      });
      spawnedChild.once('close', (code) => {
        settle(code);
      });
    });

    onAbort = (): void => {
      cancelConversationPendingCards(opts.conversationId);
      killProcessTree(spawnedChild);
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });

    const handleControlRequest = async (msg: Record<string, unknown>): Promise<void> => {
      const requestId = typeof msg['request_id'] === 'string' ? msg['request_id'] : '';
      const req =
        msg['request'] && typeof msg['request'] === 'object' && !Array.isArray(msg['request'])
          ? (msg['request'] as Record<string, unknown>)
          : null;
      if (!requestId || !req) {
        return;
      }

      const subtype = typeof req['subtype'] === 'string' ? req['subtype'] : '';
      if (subtype !== 'can_use_tool') {
        writeJsonLine(spawnedChild, {
          type: 'control_response',
          request_id: requestId,
          response: { subtype: 'success' },
        });
        return;
      }

      const toolName = typeof req['tool_name'] === 'string' ? req['tool_name'] : 'Tool';
      const input = req['input'];

      if (snapshot) {
        await snapshot.captureBeforeToolEdit(toolName, input);
      }
      if (subagentTracker) {
        await subagentTracker.captureBeforeToolEdit(toolName, input);
      }

      // Sub-agents obey their role's tool groups and read-only policy as defense-in-depth.
      if (isSubagent && isToolDisallowedForSubagent(toolName, role, effectiveReadOnly, opts.allowWebAccess)) {
        writeJsonLine(spawnedChild, {
          type: 'control_response',
          request_id: requestId,
          response: {
            subtype: 'success',
            behavior: 'deny',
            message: `${toolName} is not available to this sub-agent.`,
          },
        });
        return;
      }

      // Special case: AskUserQuestion maps to ValkAde's native agent_question card.
      if (toolName === 'AskUserQuestion') {
        const built = buildAgentQuestionFromControl(requestId, input);
        if (built) {
          const result = await new Promise<{
            action: 'submit' | 'cancel';
            answers: { questionId: string; optionId?: string; otherText?: string }[];
          }>((resolve) => {
            if (opts.signal.aborted) {
              resolve({ action: 'cancel', answers: [] });
              return;
            }
            pendingQuestions.set(requestId, {
              conversationId: opts.conversationId,
              requestId,
              questions: built.meta,
              resolve: (action, answers) => resolve({ action, answers }),
            });
            opts.emit({ type: 'agent_question', agentQuestion: built.payload });
          });

          if (result.action === 'cancel' || opts.signal.aborted) {
            writeJsonLine(spawnedChild, {
              type: 'control_response',
              request_id: requestId,
              response: { subtype: 'success', behavior: 'deny', message: 'User cancelled the question prompt.' },
            });
            return;
          }

          const answersMap: Record<string, string> = {};
          for (const q of built.meta) {
            const ans = result.answers.find((a) => a.questionId === q.id);
            if (!ans) {
              continue;
            }
            const picked =
              (ans.otherText && ans.otherText.trim()) ||
              (ans.optionId ? q.optionLabelById.get(ans.optionId) : '') ||
              '';
            if (picked) {
              answersMap[q.prompt] = picked;
            }
          }
          const updatedInput =
            input && typeof input === 'object' && !Array.isArray(input)
              ? { ...(input as Record<string, unknown>), answers: answersMap }
              : { answers: answersMap };
          writeJsonLine(spawnedChild, {
            type: 'control_response',
            request_id: requestId,
            response: { subtype: 'success', behavior: 'allow', updatedInput },
          });
          return;
        }
      }

      // Read-only ValkAde MCP bridge tools (and main-turn sub-agent orchestration tools) are always auto-allowed.
      if (isReadOnlyValkadeBridgeTool(toolName) || (!isSubagent && isSubagentValkadeBridgeTool(toolName))) {
        writeJsonLine(spawnedChild, {
          type: 'control_response',
          request_id: requestId,
          response: { subtype: 'success', behavior: 'allow', updatedInput: input ?? {} },
        });
        return;
      }

      // Session-remembered tool approvals pass straight through.
      const allowedSet = sessionAllowedTools.get(opts.conversationId);
      if (allowedSet?.has(toolName)) {
        writeJsonLine(spawnedChild, {
          type: 'control_response',
          request_id: requestId,
          response: { subtype: 'success', behavior: 'allow', updatedInput: input ?? {} },
        });
        return;
      }

      const card = buildAcceptCommandFromControl(requestId, toolName, input);
      const decision = await new Promise<{ action: AcceptCommandAction; note: string }>((resolve) => {
        if (opts.signal.aborted) {
          resolve({ action: 'cancel', note: '' });
          return;
        }
        pendingApprovals.set(requestId, {
          conversationId: opts.conversationId,
          ...(opts.subagent?.parentConversationId ? { parentConversationId: opts.subagent.parentConversationId } : {}),
          requestId,
          toolName,
          resolve: (action, note) => resolve({ action, note }),
        });
        opts.emit({ type: 'accept_command', acceptCommand: card });
      });

      if (opts.signal.aborted) {
        return;
      }

      if (decision.action === 'confirm' || decision.action === 'confirm_session') {
        if (decision.action === 'confirm_session') {
          let set = sessionAllowedTools.get(opts.conversationId);
          if (!set) {
            set = new Set<string>();
            sessionAllowedTools.set(opts.conversationId, set);
          }
          set.add(toolName);
        }
        writeJsonLine(spawnedChild, {
          type: 'control_response',
          request_id: requestId,
          response: { subtype: 'success', behavior: 'allow', updatedInput: input ?? {} },
        });
      } else {
        const reason = decision.note.trim() || `User denied ${toolName} in ValkAde.`;
        writeJsonLine(spawnedChild, {
          type: 'control_response',
          request_id: requestId,
          response: { subtype: 'success', behavior: 'deny', message: reason },
        });
      }
    };

    const handleLine = async (rawLine: string): Promise<void> => {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        return;
      }
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return;
        }
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const type = typeof msg['type'] === 'string' ? msg['type'] : '';

      if (type === 'system' && msg['subtype'] === 'init') {
        const sid = typeof msg['session_id'] === 'string' ? msg['session_id'].trim() : '';
        if (sid && !isSubagent) {
          setClaudeCliSessionId(opts.conversationId, sid);
        }
        return;
      }

      if (type === 'control_request') {
        await handleControlRequest(msg);
        return;
      }

      if (type === 'rate_limit_event') {
        const info =
          msg['rate_limit_info'] && typeof msg['rate_limit_info'] === 'object' && !Array.isArray(msg['rate_limit_info'])
            ? (msg['rate_limit_info'] as Record<string, unknown>)
            : null;
        if (info) {
          await recordClaudeCliRateLimitEvent({
            rateLimitType: typeof info['rateLimitType'] === 'string' ? info['rateLimitType'] : undefined,
            status: typeof info['status'] === 'string' ? info['status'] : undefined,
            utilization: typeof info['utilization'] === 'number' ? info['utilization'] : undefined,
            resetsAt: typeof info['resetsAt'] === 'number' ? info['resetsAt'] : undefined,
          });
        }
        return;
      }

      if (type === 'stream_event') {
        const ev =
          msg['event'] && typeof msg['event'] === 'object' && !Array.isArray(msg['event'])
            ? (msg['event'] as Record<string, unknown>)
            : null;
        if (!ev) {
          return;
        }
        const evType = typeof ev['type'] === 'string' ? ev['type'] : '';
        if (evType === 'content_block_delta') {
          const delta =
            ev['delta'] && typeof ev['delta'] === 'object' && !Array.isArray(ev['delta'])
              ? (ev['delta'] as Record<string, unknown>)
              : null;
          if (!delta) {
            return;
          }
          if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string' && delta['text']) {
            streamedAnyText = true;
            streamedTextInCurrentMessage = true;
            accumulatedText += delta['text'];
            opts.emit({ type: 'chunk', delta: delta['text'] });
          } else if (delta['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string' && delta['thinking']) {
            opts.emit({ type: 'chunk', delta: delta['thinking'], streamTag: 'thinking' });
          }
        } else if (evType === 'message_start') {
          currentBatchId = `cc-batch-${++batchSeq}`;
          streamedTextInCurrentMessage = false;
          const startMsg =
            ev['message'] && typeof ev['message'] === 'object' && !Array.isArray(ev['message'])
              ? (ev['message'] as Record<string, unknown>)
              : null;
          const stepUsage = parseUsageTokens(startMsg?.['usage']);
          if (stepUsage && stepUsage.promptTokens > 0) {
            lastStepPromptTokens = stepUsage.promptTokens;
            opts.emit({
              type: 'token_usage',
              inputTokens: stepUsage.promptTokens,
            });
          }
        } else if (evType === 'content_block_start') {
          const block =
            ev['content_block'] && typeof ev['content_block'] === 'object' && !Array.isArray(ev['content_block'])
              ? (ev['content_block'] as Record<string, unknown>)
              : null;
          if (block?.['type'] === 'tool_use') {
            const id = typeof block['id'] === 'string' ? block['id'] : `tool-${Date.now()}`;
            const name = typeof block['name'] === 'string' ? block['name'] : 'Tool';
            const toolBatch = currentBatchId || `cc-batch-${++batchSeq}`;
            const prev = toolInfoById.get(id);
            toolInfoById.set(id, {
              name,
              detail: prev?.detail ?? '',
              startedAt: prev?.startedAt ?? Date.now(),
              toolBatch,
            });
            opts.emit({
              type: 'status',
              status: {
                id,
                label: name,
                detail: prev?.detail ?? '',
                state: 'running',
                source: 'tool',
                toolBatch,
              },
            });
          }
        }
        return;
      }

      if (type === 'assistant') {
        const message =
          msg['message'] && typeof msg['message'] === 'object' && !Array.isArray(msg['message'])
            ? (msg['message'] as Record<string, unknown>)
            : null;
        const stepUsage = parseUsageTokens(message?.['usage']);
        if (stepUsage && stepUsage.promptTokens > 0) {
          lastStepPromptTokens = stepUsage.promptTokens;
          if (stepUsage.outputTokens > 0) {
            lastStepOutputTokens = stepUsage.outputTokens;
          }
          opts.emit({
            type: 'token_usage',
            inputTokens: stepUsage.promptTokens,
            outputTokens: stepUsage.outputTokens,
            totalTokens: stepUsage.promptTokens + stepUsage.outputTokens,
          });
        }
        const content = Array.isArray(message?.['content']) ? message!['content'] : [];
        const assistantBatch = currentBatchId || `cc-batch-${++batchSeq}`;
        for (const block of content) {
          if (!block || typeof block !== 'object' || Array.isArray(block)) {
            continue;
          }
          const b = block as Record<string, unknown>;
          if (b['type'] === 'tool_use') {
            const id = typeof b['id'] === 'string' ? b['id'] : `tool-${Date.now()}`;
            const name = typeof b['name'] === 'string' ? b['name'] : 'Tool';
            const detail = summarizeToolInput(name, b['input'], opts.workspaceRoot);
            const toolDiff = buildClaudeEditToolDiff(name, b['input']);
            const prev = toolInfoById.get(id);
            const startedAt = prev?.startedAt ?? Date.now();
            const toolBatch = prev?.toolBatch || assistantBatch;
            toolInfoById.set(id, { name, detail, startedAt, toolBatch, toolDiff });
            if (snapshot) {
              await snapshot.captureBeforeToolEdit(name, b['input']);
            }
            if (subagentTracker) {
              await subagentTracker.captureBeforeToolEdit(name, b['input']);
            }
            opts.emit({
              type: 'status',
              status: {
                id,
                label: name,
                detail,
                state: 'running',
                source: 'tool',
                toolBatch,
              },
            });
          } else if (
            b['type'] === 'text' &&
            typeof b['text'] === 'string' &&
            b['text'] &&
            !streamedTextInCurrentMessage
          ) {
            streamedAnyText = true;
            accumulatedText += b['text'];
            opts.emit({ type: 'chunk', delta: b['text'] });
          }
        }
        streamedTextInCurrentMessage = false;
        return;
      }

      if (type === 'user') {
        const message =
          msg['message'] && typeof msg['message'] === 'object' && !Array.isArray(msg['message'])
            ? (msg['message'] as Record<string, unknown>)
            : null;
        const content = Array.isArray(message?.['content']) ? message!['content'] : [];
        for (const block of content) {
          if (!block || typeof block !== 'object' || Array.isArray(block)) {
            continue;
          }
          const b = block as Record<string, unknown>;
          if (b['type'] === 'tool_result' && typeof b['tool_use_id'] === 'string') {
            const id = b['tool_use_id'];
            const info = toolInfoById.get(id);
            const isErr = b['is_error'] === true;
            const resultText = extractToolResultText(b['content']).trim();
            const durationMs = info ? Math.max(0, Date.now() - info.startedAt) : undefined;
            const detail =
              isErr && resultText
                ? `${info?.detail ? `${info.detail} — ` : ''}${resultText.slice(0, 140)}`
                : info?.detail ?? '';
            if (
              resultText &&
              !isErr &&
              (info?.name === 'Read' ||
                info?.name === 'Grep' ||
                info?.name === 'Glob' ||
                info?.name === 'Bash' ||
                info?.name === 'PowerShell' ||
                info?.name?.startsWith('mcp__valkade__'))
            ) {
              opts.emit({
                type: 'tool_read_chunk',
                statusId: id,
                delta: resultText.slice(0, 4_000),
              });
            }
            let subagentRef: SubagentRef | undefined;
            if (!isErr && (info?.name === 'mcp__valkade__propose_theme' || info?.name === 'mcp__valkade__spawn_subagent')) {
              const spawned = await drainValkadeBridgeEvents(opts.conversationId, opts.emit);
              if (spawned.length > 0) {
                pendingSpawnedSubagents.push(...spawned);
              }
              if (info.name === 'mcp__valkade__spawn_subagent') {
                subagentRef = claimSpawnedSubagentRef(pendingSpawnedSubagents, resultText);
              }
            }
            opts.emit({
              type: 'status',
              status: {
                id,
                label: info?.name ?? 'Tool',
                detail,
                state: isErr ? 'error' : 'complete',
                source: 'tool',
                ...(info?.toolBatch ? { toolBatch: info.toolBatch } : {}),
                ...(!isErr && info?.toolDiff ? { toolDiff: info.toolDiff } : {}),
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(subagentRef ? { subagent: subagentRef } : {}),
              },
            });
          }
        }
        return;
      }

      if (type === 'result') {
        sawResult = true;
        const sid = typeof msg['session_id'] === 'string' ? msg['session_id'].trim() : '';
        if (sid && !isSubagent) {
          setClaudeCliSessionId(opts.conversationId, sid);
        }
        const resultUsage = parseUsageTokens(msg['usage']);
        const durationMs = typeof msg['duration_ms'] === 'number' ? msg['duration_ms'] : undefined;

        // `result.usage` sums tokens across every tool-call round in this CLI turn; prefer the
        // last single-step `message.usage` so ValkAde's context meter shows true window occupancy.
        const finalPromptTokens = lastStepPromptTokens > 0 ? lastStepPromptTokens : (resultUsage?.promptTokens ?? 0);
        const finalOutputTokens = resultUsage?.outputTokens || lastStepOutputTokens;
        if (finalPromptTokens > 0 || finalOutputTokens > 0) {
          opts.emit({
            type: 'token_usage',
            inputTokens: finalPromptTokens,
            outputTokens: finalOutputTokens,
            totalTokens: finalPromptTokens + finalOutputTokens,
            ...(durationMs && durationMs > 0 ? { generationMs: durationMs } : {}),
          });
        }

        const isError = msg['is_error'] === true || msg['subtype'] === 'error_during_execution';
        const resultText = typeof msg['result'] === 'string' ? msg['result'].trim() : '';
        const rateLimit = isError ? parseClaudeRateLimitReset(resultText || stderrBuf) : { limited: false, resetAt: 0 };

        await recordClaudeCliTurnUsage({
          ...(rateLimit.limited
            ? {
                rateLimitedUntil: rateLimit.resetAt,
                rateLimitMessage: resultText || 'Claude subscription rate limit reached.',
              }
            : { clearRateLimit: !isError }),
        });

        if (isError) {
          turnFailed = true;
          const detail = resultText || 'Claude Code returned an error.';
          errorDetail = detail;
          opts.emit({
            type: 'status',
            status: {
              id: 'claude-cli-error',
              label: rateLimit.limited ? 'Claude subscription limit reached' : 'Claude Code error',
              detail,
              state: 'error',
              source: 'agent',
            },
          });
          if (!streamedAnyText) {
            opts.emit({ type: 'chunk', delta: detail });
          }
        } else if (resultText) {
          lastResultText = resultText;
          if (!streamedAnyText) {
            streamedAnyText = true;
            accumulatedText += resultText;
            opts.emit({ type: 'chunk', delta: resultText });
          }
        }

        // Close stdin so the persistent stream-json process terminates cleanly after this turn.
        if (spawnedChild.stdin && !spawnedChild.stdin.destroyed) {
          spawnedChild.stdin.end();
        }
      }
    };

    let chain: Promise<void> = Promise.resolve();
    const enqueueLine = (line: string): void => {
      chain = chain.then(() =>
        handleLine(line).catch((err) => {
          console.warn('[claude-cli] Error handling stream line:', err);
        }),
      );
    };

    spawnedChild.stdout?.setEncoding('utf-8');
    spawnedChild.stdout?.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        enqueueLine(line);
      }
    });

    spawnedChild.stderr?.setEncoding('utf-8');
    spawnedChild.stderr?.on('data', (chunk: string) => {
      if (stderrBuf.length < 16_384) {
        stderrBuf += chunk;
      }
    });

    // Send the user prompt (with any attached images / workspace file blocks) over NDJSON stdin.
    writeJsonLine(spawnedChild, {
      type: 'user',
      message: { role: 'user', content: userContent },
    });

    const exitCode = await exitCodePromise;

    if (stdoutBuf.trim()) {
      enqueueLine(stdoutBuf);
    }
    await chain;

    const hadMcpBridge = mcpBridgeAttached;
    await cleanupMcpConfig();
    if (hadMcpBridge && !isSubagent && !opts.signal.aborted) {
      await drainValkadeBridgeEvents(opts.conversationId, opts.emit);
    }

    if (snapshot) {
      try {
        await recordClaudeCliTurnDiffsToJournal(snapshot, opts.conversationId, opts.userMessageId);
      } catch (err) {
        console.warn('[claude-cli] Post-turn diff journal failed:', err);
      }
    }
    if (subagentTracker && opts.subagent) {
      try {
        touchedPaths = await subagentTracker.emitJournals(opts.subagent.parentTurnId, opts.emit);
      } catch (err) {
        console.warn('[claude-cli] Sub-agent file journal failed:', err);
      }
    }

    if (opts.signal.aborted) {
      return {
        outcome: 'aborted',
        finalText: '',
        partialText: accumulatedText.trim(),
        errorDetail: '',
        touchedPaths,
      };
    }

    if (turnFailed || (!sawResult && exitCode !== 0)) {
      if (!sawResult) {
        const msg = stderrBuf.trim() || `Claude Code exited with code ${exitCode ?? 'unknown'}.`;
        errorDetail = msg;
        const rl = parseClaudeRateLimitReset(msg);
        if (rl.limited) {
          await recordClaudeCliTurnUsage({ rateLimitedUntil: rl.resetAt, rateLimitMessage: msg });
        }
        opts.emit({
          type: 'status',
          status: {
            id: 'claude-cli-exit',
            label: rl.limited ? 'Claude subscription limit reached' : 'Claude Code failed',
            detail: msg,
            state: 'error',
            source: 'agent',
          },
        });
        if (!streamedAnyText) {
          opts.emit({ type: 'chunk', delta: `Error: ${msg}` });
        }
      }
      return {
        outcome: 'error',
        finalText: '',
        partialText: accumulatedText.trim(),
        errorDetail: errorDetail || 'Claude Code failed.',
        touchedPaths,
      };
    }

    const finalText = (lastResultText || accumulatedText).trim();
    return {
      outcome: 'completed',
      finalText,
      partialText: accumulatedText.trim(),
      errorDetail: '',
      touchedPaths,
    };
  } finally {
    if (onAbort) {
      opts.signal.removeEventListener('abort', onAbort);
    }
    if (child && activeChildren.get(opts.conversationId) === child) {
      activeChildren.delete(opts.conversationId);
    }
    if (isSubagent) {
      sessionAllowedTools.delete(opts.conversationId);
    }
    cancelConversationPendingCards(opts.conversationId);
    await cleanupMcpConfig();
  }
}

/** Execute one chat turn through the local Claude Code CLI and stream ValkAde events. */
export async function runClaudeCliChatTurn(opts: ClaudeCliTurnOptions): Promise<'completed' | 'aborted' | 'error'> {
  const summary = await runClaudeCliTurnWithSummary(opts);
  return summary.outcome;
}
