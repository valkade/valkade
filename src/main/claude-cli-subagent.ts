/**
 * Electron-hosted runner for ValkAde sub-agents assigned to the Claude Code (Subscription) source.
 *
 * Python's sub-agent orchestrator (`subagents.py`) still owns lifecycle, concurrency semaphores,
 * report queuing, and teardown. When a sub-agent resolves to `provider == 'claude-cli'`, Python
 * publishes `subagent_claude_cli_run` on `SUBAGENT_BUS`, Electron executes the turn locally via
 * `runClaudeCliTurnWithSummary` (reusing the billing guard, NDJSON translator, approval cards,
 * and rate-limit tracker), streams events directly through `SubagentRelay`, and posts completion
 * back to `POST /subagents/claude-cli/complete`.
 */
import type { ParsedAgentStreamPayload } from '../shared';
import { DEFAULT_CLAUDE_CLI_MODEL_ID } from '../shared';
import { lowestClaudeCliEffort, runClaudeCliTurnWithSummary, type ClaudeCliTurnInput } from './claude-cli-runner';
import { loadConfig } from './config/load-save';
import { getClaudeCliSessionId, getConversationById } from './conversations-db';
import { conversationRecord } from './engine-handoff';
import type { SubagentRelay } from './ipc/handlers/chat-subagent-relay';
import { pythonControlFetch } from './python/http-client';

export type ClaudeCliSubagentRunRequest = Extract<ParsedAgentStreamPayload, { type: 'subagent_claude_cli_run' }>;

type ClaudeCliSubagentMessage = Extract<ParsedAgentStreamPayload, { type: 'subagent_claude_cli_message' }>;

const activeSubagentControllers = new Map<string, AbortController>();

/** One of the assistant's agents while its process runs, up to and including its completion report. */
interface AgentProcess {
  parentConversationId: string;
  autoApplyMode: boolean;
  /** Null until the process reads its input. */
  write: ClaudeCliTurnInput | null;
  /** Messages that came before that. */
  early: ClaudeCliSubagentMessage[];
  /** The next run of the agent was asked for already: Python no longer waits for this one. */
  superseded: boolean;
  done: Promise<void>;
}

const agentProcesses = new Map<string, AgentProcess>();
/** Where each agent's Claude session was started: Claude Code finds it only from there. */
const agentFolders = new Map<string, string>();

/** An agent of `parentConversationId` was started to run everything without asking, and still runs. */
export function hasUnaskedClaudeCliAgent(parentConversationId: string): boolean {
  return [...agentProcesses.values()].some((p) => p.autoApplyMode && p.parentConversationId === parentConversationId);
}

async function reportUndelivered(conversationId: string, messageId: string): Promise<void> {
  try {
    await pythonControlFetch('/subagents/claude-cli/undelivered', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_id: conversationId, message_id: messageId }),
    });
  } catch (err) {
    console.warn('[claude-cli-subagent] Failed to return a message to Python:', err);
  }
}

/** Hand a message to the agent's running process; Python gets it back when there is none to take it. */
export function deliverClaudeCliAgentMessage(message: ClaudeCliSubagentMessage): void {
  const id = message.conversationId.trim();
  const run = agentProcesses.get(id);
  if (run && activeSubagentControllers.has(id)) {
    if (!run.write) {
      run.early.push(message);
      return;
    }
    if (run.write(message.messageId, message.text)) {
      return;
    }
  }
  void reportUndelivered(id, message.messageId);
}

/** Abort one running Electron-hosted Claude CLI sub-agent, if active. */
export function abortClaudeCliSubagent(conversationId: string): boolean {
  const id = (conversationId || '').trim();
  const controller = activeSubagentControllers.get(id);
  if (!controller) {
    return false;
  }
  activeSubagentControllers.delete(id);
  controller.abort();
  return true;
}

/** Abort every running Electron-hosted Claude CLI sub-agent (sidecar restart or shutdown). */
export function abortAllClaudeCliSubagents(): void {
  for (const controller of activeSubagentControllers.values()) {
    controller.abort();
  }
  activeSubagentControllers.clear();
  agentFolders.clear();
}

/** Number of currently executing Electron-hosted Claude CLI sub-agents (diagnostics/tests). */
export function runningClaudeCliSubagentCount(): number {
  return activeSubagentControllers.size;
}

function resolveSubagentEffort(
  modelId: string,
  requestedEffort: string | undefined,
  thinkingMode: string | undefined,
  defaultEffort: string | undefined,
): string {
  const lowestEffort = lowestClaudeCliEffort(modelId);
  if ((thinkingMode ?? '').trim().toLowerCase() === 'off') {
    return lowestEffort;
  }
  const effort = (requestedEffort ?? defaultEffort ?? 'high').trim();
  if (effort.toLowerCase() === 'minimal') {
    return lowestEffort;
  }
  return effort;
}

async function reportSubagentCompletion(body: {
  conversationId: string;
  outcome: 'completed' | 'aborted' | 'error';
  finalText: string;
  partialText: string;
  errorDetail: string;
  touchedPaths: string[];
}): Promise<void> {
  try {
    await pythonControlFetch('/subagents/claude-cli/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversation_id: body.conversationId,
        outcome: body.outcome,
        final_text: body.finalText,
        partial_text: body.partialText,
        error_detail: body.errorDetail,
        touched_paths: body.touchedPaths,
      }),
    });
  } catch (err) {
    console.warn('[claude-cli-subagent] Failed to report completion to Python:', err);
  }
}

/** Launch one Electron-hosted Claude CLI sub-agent in the background and stream its events via `relay`. */
export function startClaudeCliSubagent(request: ClaudeCliSubagentRunRequest, relay: SubagentRelay): void {
  const childId = request.conversationId.trim();
  if (!childId || activeSubagentControllers.has(childId)) {
    return;
  }
  const controller = new AbortController();
  activeSubagentControllers.set(childId, controller);
  const { agentKind } = request;
  // The process before this one may still be shutting down (it was stopped): one at a time per session.
  const before = agentProcesses.get(childId);
  if (before) {
    before.superseded = true;
  }
  const run: AgentProcess = {
    parentConversationId: request.parentConversationId,
    // A lead changes nothing itself, so there is nothing it would ask about.
    autoApplyMode: request.autoApplyMode && agentKind !== 'lead',
    write: null,
    early: [],
    superseded: false,
    done: Promise.resolve(),
  };
  if (agentKind) {
    agentProcesses.set(childId, run);
  }

  run.done = (async () => {
    let outcome: 'completed' | 'aborted' | 'error' = 'error';
    let finalText = '';
    let partialText = '';
    let errorDetail = '';
    let touchedPaths: string[] = [];
    let undelivered: string[] = [];

    try {
      await before?.done;
      const config = await loadConfig();
      if (controller.signal.aborted) {
        outcome = 'aborted';
        return;
      }
      const provider = config.llmProviders.find((p) => p.provider === 'claude-cli') ?? null;
      if (!provider) {
        errorDetail = 'Claude Code (Subscription) source is not configured in Settings.';
        relay.handle({
          type: 'subagent_event',
          conversationId: childId,
          payload: { type: 'chunk', delta: `Error: ${errorDetail}` },
        });
        return;
      }

      const profile = provider.models[0];
      const modelId = (request.model || profile?.model || DEFAULT_CLAUDE_CLI_MODEL_ID).trim();
      const effort = resolveSubagentEffort(modelId, request.effort, request.thinkingMode, profile?.reasoningEffort);
      const role = request.role
        ? {
            name: request.role.name,
            readOnly: request.role.readOnly,
            tools: request.role.tools,
            instructions: request.role.instructions,
          }
        : null;

      const applyMode = request.applyMode && role?.readOnly !== true && agentKind !== 'lead';
      let workspaceRoot = request.workspaceRoot?.trim() || null;
      // Without its session (Claude Code deletes old ones) a continued agent is told what was said so far.
      let conversationSoFar = '';
      if (agentKind && request.resume) {
        workspaceRoot = (agentFolders.get(childId) ?? workspaceRoot) || null;
        if (!getClaudeCliSessionId(childId)) {
          const messages = getConversationById(childId)?.messages ?? [];
          const last = messages[messages.length - 1];
          conversationSoFar = conversationRecord(last?.role === 'user' ? messages.slice(0, -1) : messages);
        }
      } else if (agentKind) {
        agentFolders.set(childId, workspaceRoot ?? '');
      }
      if (agentKind) {
        // It has its slot: from here on it works, before Claude Code says anything.
        relay.handle({
          type: 'subagent_event',
          conversationId: childId,
          payload: { type: 'background_wait', waiting: false },
        });
      }
      let wroteText = false;

      const summary = await runClaudeCliTurnWithSummary({
        conversationId: childId,
        userMessageId: request.parentTurnId ?? '',
        message: request.resume ? request.task : `Task from the main agent:\n${request.task}`,
        ...(conversationSoFar ? { conversationRecord: conversationSoFar } : {}),
        provider,
        modelOverride: modelId,
        effortOverride: effort,
        applyMode,
        autoApplyMode: request.autoApplyMode,
        composerMode: applyMode ? 'agent' : 'ask',
        allowWebAccess: config.workspaceTools?.allowWebAccess === true,
        subagentsEnabled: false,
        subagent: {
          parentConversationId: request.parentConversationId,
          // An agent's edits are kept under itself; the id only has to be there for them to be kept.
          parentTurnId: request.parentTurnId ?? (agentKind ? childId : ''),
          name: request.name,
          role,
          ...(request.planResearch ? { planResearch: true } : {}),
          ...(agentKind
            ? { agentKind, agentPrompt: request.agentPrompt ?? '', resume: request.resume === true }
            : {}),
        },
        ...(agentKind
          ? {
              onInputOpen: (write: ClaudeCliTurnInput) => {
                run.write = write;
                run.early.splice(0).forEach(deliverClaudeCliAgentMessage);
              },
            }
          : {}),
        workspaceId: request.workspaceId ?? null,
        workspaceRoot,
        workspaceNotes: [],
        signal: controller.signal,
        emit: (payload) => {
          if (agentKind && request.resume && !wroteText && payload.type === 'chunk' && !payload.streamTag) {
            // A lead's next process goes on in the same reply.
            wroteText = true;
            payload = { ...payload, delta: `\n\n${payload.delta}` };
          }
          relay.handle({ type: 'subagent_event', conversationId: childId, payload });
        },
      });

      outcome = summary.outcome;
      finalText = summary.finalText;
      partialText = summary.partialText;
      errorDetail = summary.errorDetail;
      touchedPaths = summary.touchedPaths;
      undelivered = summary.undelivered ?? [];
    } catch (err) {
      if (controller.signal.aborted) {
        outcome = 'aborted';
      } else {
        outcome = 'error';
        errorDetail = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (activeSubagentControllers.get(childId) === controller) {
        activeSubagentControllers.delete(childId);
      }
      for (const messageId of [...undelivered, ...run.early.map((m) => m.messageId)]) {
        await reportUndelivered(childId, messageId);
      }
      if (!run.superseded) {
        await reportSubagentCompletion({
          conversationId: childId,
          outcome,
          finalText,
          partialText,
          errorDetail,
          touchedPaths,
        });
      }
      if (agentProcesses.get(childId) === run) {
        agentProcesses.delete(childId);
      }
    }
  })();
}
