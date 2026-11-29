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
import { DEFAULT_CLAUDE_CLI_MODEL_ID, findClaudeCliModel } from '../shared';
import { runClaudeCliTurnWithSummary } from './claude-cli-runner';
import { getCachedClaudeCliModels } from './claude-cli-status';
import { loadConfig } from './config/load-save';
import type { SubagentRelay } from './ipc/handlers/chat-subagent-relay';
import { pythonControlFetch } from './python/http-client';

export type ClaudeCliSubagentRunRequest = Extract<ParsedAgentStreamPayload, { type: 'subagent_claude_cli_run' }>;

const activeSubagentControllers = new Map<string, AbortController>();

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
  const modelMeta = findClaudeCliModel(modelId, getCachedClaudeCliModels());
  const lowestEffort = modelMeta && modelMeta.effortLevels.length > 0 ? modelMeta.effortLevels[0]! : 'low';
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

  void (async () => {
    let outcome: 'completed' | 'aborted' | 'error' = 'error';
    let finalText = '';
    let partialText = '';
    let errorDetail = '';
    let touchedPaths: string[] = [];

    try {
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

      const summary = await runClaudeCliTurnWithSummary({
        conversationId: childId,
        userMessageId: request.parentTurnId ?? '',
        message: `Task from the main agent:\n${request.task}`,
        provider,
        modelOverride: modelId,
        effortOverride: effort,
        applyMode: request.applyMode && !(role?.readOnly === true),
        autoApplyMode: request.autoApplyMode,
        composerMode: request.applyMode && !(role?.readOnly === true) ? 'agent' : 'ask',
        allowWebAccess: config.workspaceTools?.allowWebAccess === true,
        subagentsEnabled: false,
        subagent: {
          parentConversationId: request.parentConversationId,
          parentTurnId: request.parentTurnId ?? '',
          name: request.name,
          role,
          ...(request.planResearch ? { planResearch: true } : {}),
        },
        workspaceId: request.workspaceId ?? null,
        workspaceRoot: request.workspaceRoot?.trim() || null,
        workspaceNotes: [],
        signal: controller.signal,
        emit: (payload) => {
          relay.handle({ type: 'subagent_event', conversationId: childId, payload });
        },
      });

      outcome = summary.outcome;
      finalText = summary.finalText;
      partialText = summary.partialText;
      errorDetail = summary.errorDetail;
      touchedPaths = summary.touchedPaths;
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
      await reportSubagentCompletion({
        conversationId: childId,
        outcome,
        finalText,
        partialText,
        errorDetail,
        touchedPaths,
      });
    }
  })();
}
