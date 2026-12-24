import { ipcMain } from 'electron';
import {
  ASSISTANT_CONVERSATION_ID,
  findLlmModelLocation,
  normalizeClaudeCliSettings,
  normalizeConversationComposer,
  type LlmStatusPayload,
  type TurnEditedFile,
} from '../../../shared';
import { loadConfig } from '../../config/load-save';
import {
  claudeCliApprovalConversation,
  hasPendingClaudeCliApproval,
  hasPendingClaudeCliQuestion,
  resolveClaudeCliApproval,
  resolveClaudeCliQuestion,
  runClaudeCliChatTurn,
  setClaudeCliLiveAutoApply,
} from '../../claude-cli-runner';
import { pythonControlFetch, pythonLongFetch, pythonSsePost } from '../../python/http-client';
import { ensurePythonReady } from '../../python/server';
import {
  assertTrustedAppRenderer,
  assertTrustedMainRenderer,
  assertTrustedMainRendererOrThrow,
  isTrustedMainRenderer,
} from '../assert-trusted-renderer';
import { mainState } from '../../state';
import { createSettingsWindow, notifySettingsRendererReady, parseSettingsWindowTab } from '../../windows/settings-window';
import { getConversationMetaById, setClaudeCliCoverage } from '../../conversations-db';
import {
  catchUpPython,
  claudeCliHandoff,
  forgetPythonHas,
  notePythonHas,
  noteTurnStarted,
} from '../../engine-handoff';
import { ensureActiveLmStudioModelLoaded } from '../../lm-studio-runtime';
import { forgetSubagentCard } from '../../assistant/subagent-cards';
import { finalizeTurnEdits } from '../../turn-edits';
import type { ConversationFileMessage, ParsedAgentStreamPayload } from '../../../shared';
import { dispatchParsedPayload, parseStreamPayload, type RendererSend } from './chat-stream-payload';
import { rememberConversationRenderer } from './conversation-renderers';
import { relaySubagentPayload } from './subagent-events';
import {
  abortChatStream,
  beginChatStream,
  endChatStream,
  forgetWaitingCard,
  getLiveTurn,
  getPendingStreamIdsForWorkspace,
  rememberBackgroundWait,
  rememberWaitingCard,
  wasChatStreamSuperseded,
  type WaitingCard,
} from './chat-stream-state';
import { workspacePathForWorkspaceId } from './conversation-timeline';

export { parseStreamPayload, sendParsedPayload } from './chat-stream-payload';

export type ChatStreamOutcome = 'completed' | 'aborted' | 'error';

/** Turn identity needed to snapshot the turn's edited files when the stream ends. */
interface ChatTurnRef {
  userMessageId: string;
  workspaceId: string | null;
}

/**
 * Snapshot the turn's edited files (journal "before" vs disk "after"), then signal done with
 * the summary so the renderer can attach it to the assistant message it creates.
 */
async function finalizeTurnEditsSafe(conversationId: string, turn: ChatTurnRef): Promise<TurnEditedFile[]> {
  const root = workspacePathForWorkspaceId(turn.workspaceId);
  if (!turn.userMessageId || !root) {
    return [];
  }
  try {
    return await finalizeTurnEdits(conversationId, turn.userMessageId, root);
  } catch (err) {
    console.error('[Chat] finalizeTurnEdits failed:', err);
    return [];
  }
}

/**
 * `message-done` carries the turn's user message id so the renderer can tell a late done of an
 * interrupted turn from the done of the turn it is showing now.
 */
async function replyMessageDone(
  send: RendererSend,
  conversationId: string,
  outcome: ChatStreamOutcome,
  turn: ChatTurnRef,
  controller: AbortController,
): Promise<void> {
  const editedFiles = await finalizeTurnEditsSafe(conversationId, turn);
  if (wasChatStreamSuperseded(controller)) {
    // A newer stream replaced this one while its edits were being snapshotted: this done would
    // settle the newer turn the renderer is now showing.
    return;
  }
  send('message-done', conversationId, outcome, editedFiles, turn.userMessageId);
}

/** The approval card a stream payload carries (the turn blocks until it is answered), if any. */
export function waitingCardOf(parsed: ParsedAgentStreamPayload): WaitingCard | null {
  switch (parsed.type) {
    case 'accept_command':
      return { channel: 'message-accept-command', payload: parsed.acceptCommand };
    case 'delete_confirm':
      return { channel: 'message-delete-confirm', payload: parsed.deleteConfirm };
    case 'plan_confirm':
      return { channel: 'message-plan-confirm', payload: parsed.planConfirm };
    case 'agent_question':
      return { channel: 'message-agent-question', payload: parsed.agentQuestion };
    default:
      return null;
  }
}

function workspaceNotesFromIpc(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((n): n is string => typeof n === 'string' && n.trim().length > 0).map((n) => n.trim());
}

/** The `/chat/stream` fields for a conversation's own model and thinking. */
export interface TurnSettingsBody {
  connection_id?: string;
  model?: string;
  thinking_mode?: string;
  reasoning_effort?: string;
}

/**
 * The conversation's own model and thinking as `/chat/stream` fields. A field the conversation never
 * set (or an unknown value) is left out, and the turn uses the app's: its active model, and the
 * source's thinking from Settings.
 */
export function turnSettingsBodyFromIpc(raw: unknown): TurnSettingsBody {
  const state = normalizeConversationComposer(raw && typeof raw === 'object' ? { ...raw } : null);
  const body: TurnSettingsBody = {};
  if (state?.modelId) {
    body.connection_id = state.modelId;
    if (state.claudeModel) {
      body.model = state.claudeModel;
    }
  }
  if (state?.thinkingMode !== undefined) {
    body.thinking_mode = state.thinkingMode;
  }
  if (state?.reasoningEffort !== undefined) {
    body.reasoning_effort = state.reasoningEffort;
  }
  return body;
}

/** Streams the main window may ask about or stop: the assistant's turns are not tied to its workspace. */
function mainWindowStreamIds(workspaceId: string | null): string[] {
  return getPendingStreamIdsForWorkspace(workspaceId).filter((id) => id !== ASSISTANT_CONVERSATION_ID);
}

/** One chat turn, whoever sends it: the main window's composer, or the assistant in main. */
export interface ChatTurnRequest {
  conversationId: string;
  message: string;
  applyMode: boolean;
  autoApplyMode: boolean;
  structuredContent?: unknown;
  workspaceId: string | null;
  composerMode: string;
  speechEnabled: boolean;
  ttsProvider: string;
  userMessageId: string;
  adminElevationGranted: boolean;
  workspaceNotes: string[];
  continueWithSubagentResults: boolean;
  /** The conversation's own model and thinking (see {@link turnSettingsBodyFromIpc}). */
  turnSettings: unknown;
  /** Shortens a past that Python can only be given as text (its checkpoint is gone). */
  cutBackHistory?: (messages: readonly ConversationFileMessage[]) => readonly ConversationFileMessage[];
  /** The assistant as a front agent that hands its work to agents, which run in its project (null: in none). */
  frontAgent?: { project: { id: string; name: string; context: Record<string, unknown> } | null };
}

/**
 * Run one turn to its end, delivering its events through `send` (`message-chunk`, `message-status`, …,
 * then `message-done`). A turn replaced by a newer one for the same conversation sends no done.
 */
export async function runChatTurn(request: ChatTurnRequest, send: RendererSend): Promise<void> {
  const {
    conversationId,
    message,
    applyMode,
    autoApplyMode,
    structuredContent,
    workspaceId,
    composerMode,
    speechEnabled,
    ttsProvider,
    userMessageId,
    adminElevationGranted,
    workspaceNotes,
    continueWithSubagentResults,
    turnSettings,
    cutBackHistory,
    frontAgent,
  } = request;
  const turn: ChatTurnRef = {
    userMessageId: userMessageId.trim(),
    workspaceId,
  };
  const abortController = beginChatStream(conversationId, workspaceId, turn.userMessageId);
  const { previous: previousTurn, current: currentTurn } = noteTurnStarted(conversationId, turn.userMessageId);

  const body: Record<string, unknown> = {
    session_id: conversationId,
    message,
    apply_mode: applyMode,
    auto_apply_mode: autoApplyMode,
    admin_elevation_granted: adminElevationGranted,
    composer_mode: composerMode,
    speech_enabled: speechEnabled,
    tts_provider: ttsProvider === 'openai-compatible' ? 'openai-compatible' : 'kokoro',
  };
  if (turn.userMessageId) {
    body.user_message_id = turn.userMessageId;
  }
  const notes = workspaceNotes;
  if (notes.length > 0) {
    body.workspace_notes = notes;
  }
  const conversationSettings = turnSettingsBodyFromIpc(turnSettings);
  Object.assign(body, conversationSettings);
  if (continueWithSubagentResults) {
    // The turn hands the main agent the reports of sub-agents that finished with no turn running.
    body.continue_with_subagent_results = true;
  }
  if (frontAgent) {
    body.front_agent = true;
    body.project = frontAgent.project;
  }
  if (Array.isArray(structuredContent) && structuredContent.length > 0) {
    const ok = structuredContent.every((p) => p !== null && typeof p === 'object' && !Array.isArray(p));
    if (ok) {
      body.structuredContent = structuredContent;
    } else {
      console.warn('[Chat] Ignoring structuredContent: expected array of objects');
    }
  }

  let reportedError = false;
  const forwardParsed = (parsed: ParsedAgentStreamPayload): void => {
    if (parsed.type === 'chunk' || parsed.type === 'final_text') {
      currentTurn.replied = true;
    } else if (parsed.type === 'status' && parsed.status.state === 'error' && parsed.status.source !== 'tool') {
      reportedError = true;
    }
    if (parsed.type === 'background_wait') {
      if (abortController.signal.aborted) return;
      rememberBackgroundWait(conversationId, parsed.waiting);
    }
    const card = waitingCardOf(parsed);
    if (card) {
      rememberWaitingCard(conversationId, card);
    }
    dispatchParsedPayload(send, conversationId, parsed);
  };
  // Sub-agents' own events arrive on their channel (`subagent-events.ts`), not on this stream.
  const forward = (payload: string): void => {
    forwardParsed(parseStreamPayload(payload));
  };
  /** Python was given the conversation before this turn, or had it. */
  let pythonCaughtUp = false;
  let pythonFinished = false;
  const completeTurn = (): Promise<void> => {
    // Python forgets a turn that failed, so it is given the conversation again before the next one.
    pythonFinished = pythonCaughtUp && !reportedError;
    if (pythonFinished && turn.userMessageId) {
      notePythonHas(conversationId, turn.userMessageId);
    }
    return replyMessageDone(send, conversationId, 'completed', turn, abortController);
  };

  // Route Claude Code (Subscription) turns to the local `claude` CLI instead of Python.
  let appConfig: Awaited<ReturnType<typeof loadConfig>> | null = null;
  try {
    appConfig = await loadConfig();
  } catch {
    appConfig = null;
  }
  const targetModelId = conversationSettings.connection_id || appConfig?.activeLlmModelId || '';
  const targetLoc =
    appConfig && targetModelId ? findLlmModelLocation(appConfig.llmProviders, targetModelId) : null;
  if (appConfig && targetLoc?.provider.provider === 'claude-cli') {
    const workspaceRoot = workspacePathForWorkspaceId(turn.workspaceId) ?? null;
    const subagentsEnabled = appConfig.subagents?.enabled !== false;
    let turnBeganInPython = false;
    let drainedNormalReports = false;
    // The agent tools come through the bridge.
    const asksForFront = !!frontAgent && normalizeClaudeCliSettings(targetLoc.provider.claudeCli).bridgeWorkspaceTools;
    let front: { prompt: string } | undefined;
    let outcome: ChatStreamOutcome = 'error';
    try {
      const handoff = await claudeCliHandoff(conversationId, turn.userMessageId, previousTurn, abortController.signal);
      // Track live-turn state in Python so background sub-agents wait until this turn finishes
      // before announcing `subagent_results_ready`, and inherit workspace + turn metadata.
      try {
        const beginRes = await pythonControlFetch('/claude-bridge/turn/begin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: conversationId,
            user_message_id: turn.userMessageId,
            workspace_root: workspaceRoot ?? '',
            workspace_id: turn.workspaceId ?? '',
            apply_mode: applyMode && composerMode !== 'ask' && composerMode !== 'plan',
            auto_apply_mode: autoApplyMode,
            ...(asksForFront
              ? {
                  front_agent: true,
                  project: frontAgent.project,
                  // What the user said goes with every task that is handed on.
                  user_text: continueWithSubagentResults ? '' : message,
                }
              : {}),
          }),
        });
        turnBeganInPython = beginRes.ok;
        if (asksForFront && beginRes.ok) {
          const began = (await beginRes.json()) as { front_agent?: unknown; agent_prompt?: unknown };
          if (began?.front_agent === true) {
            front = { prompt: typeof began.agent_prompt === 'string' ? began.agent_prompt : '' };
          }
        }
      } catch {
        // Sidecar may not be running; turn can still proceed without bridge sub-agent tracking.
      }

      let effectiveMessage = message;
      let effectiveStructured = Array.isArray(body.structuredContent)
        ? (body.structuredContent as Record<string, unknown>[])
        : undefined;
      if (continueWithSubagentResults) {
        effectiveStructured = undefined;
        try {
          const drainRes = await pythonControlFetch('/claude-bridge/subagent-reports/drain', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session_id: conversationId, include_closing: true }),
          });
          if (drainRes.ok) {
            const drained = (await drainRes.json()) as { text?: unknown };
            if (typeof drained?.text === 'string' && drained.text.trim()) {
              effectiveMessage = drained.text;
            }
          }
        } catch (err) {
          console.warn('[Chat] Failed to drain sub-agent reports for Claude CLI turn:', err);
        }
      } else if (turnBeganInPython) {
        try {
          const drainRes = await pythonControlFetch('/claude-bridge/subagent-reports/drain', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session_id: conversationId, include_closing: false }),
          });
          if (drainRes.ok) {
            const drained = (await drainRes.json()) as { count?: unknown; text?: unknown };
            if (
              typeof drained?.count === 'number' &&
              drained.count > 0 &&
              typeof drained?.text === 'string' &&
              drained.text.trim()
            ) {
              drainedNormalReports = true;
              const reportHeader = drained.text.trim();
              if (effectiveStructured) {
                effectiveStructured = [{ type: 'text', text: reportHeader }, ...effectiveStructured];
              } else {
                effectiveMessage = effectiveMessage.trim()
                  ? `${reportHeader}\n\n${effectiveMessage}`
                  : reportHeader;
              }
            }
          }
        } catch (err) {
          console.warn('[Chat] Failed to drain pending sub-agent reports for Claude CLI turn:', err);
        }
      }

      outcome = await runClaudeCliChatTurn({
        conversationId,
        userMessageId: turn.userMessageId,
        message: effectiveMessage,
        structuredContent: effectiveStructured,
        conversationRecord: handoff?.record,
        // It has read the record. This turn counts only once it is done: the session does not keep the
        // text of a reply that was cut off.
        onModelReply: () => {
          if (handoff) {
            setClaudeCliCoverage(conversationId, handoff.through);
          }
        },
        provider: targetLoc.provider,
        modelOverride: conversationSettings.model,
        effortOverride: conversationSettings.reasoning_effort,
        applyMode,
        autoApplyMode,
        composerMode,
        allowWebAccess: appConfig.workspaceTools?.allowWebAccess === true,
        allowBrowserControl: appConfig.workspaceTools?.allowBrowserControl === true,
        subagentsEnabled,
        frontAgent: front,
        relaySubagent: (payload) => {
          relaySubagentPayload(payload);
        },
        workspaceId: turn.workspaceId,
        workspaceRoot,
        workspaceNotes: notes,
        signal: abortController.signal,
        emit: forwardParsed,
      });
      if (outcome === 'completed' && handoff && turn.userMessageId) {
        setClaudeCliCoverage(conversationId, turn.userMessageId);
      }
      if (outcome === 'aborted' && wasChatStreamSuperseded(abortController)) {
        await finalizeTurnEditsSafe(conversationId, turn);
        return;
      }
      await replyMessageDone(send, conversationId, outcome, turn, abortController);
    } catch (err) {
      outcome = 'error';
      console.error('[Chat] Claude Code CLI turn failed:', err);
      send('message-chunk', conversationId, `Error: ${err instanceof Error ? err.message : String(err)}`);
      await replyMessageDone(send, conversationId, 'error', turn, abortController);
    } finally {
      // Clear active stream state BEFORE notifying Python so a resulting `subagent_results_ready`
      // follow-up turn never races with this turn's still-registered abortController.
      endChatStream(conversationId, abortController);
      if (turnBeganInPython) {
        try {
          await pythonControlFetch('/claude-bridge/turn/end', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              session_id: conversationId,
              requeue_reports:
                (continueWithSubagentResults && outcome !== 'completed') ||
                (drainedNormalReports && outcome === 'error'),
              failed: outcome === 'error',
            }),
          });
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    return;
  }

  try {
    // A model load can take a while, and Stop must not have to wait for it.
    if (!abortController.signal.aborted) {
      await Promise.race([
        ensureActiveLmStudioModelLoaded(conversationSettings.connection_id).then(async () => {
          pythonCaughtUp = await catchUpPython(
            conversationId,
            turn.userMessageId,
            previousTurn,
            abortController.signal,
            cutBackHistory,
          );
        }),
        new Promise((resolve) => abortController.signal.addEventListener('abort', resolve, { once: true })),
      ]);
    }
    if (abortController.signal.aborted) {
      throw new Error('Aborted');
    }
    const res = await pythonSsePost('/chat/stream', body, abortController.signal);

    if (!res.ok || !res.body) {
      throw new Error(`Stream request failed: ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const payload = line.slice(6);
        if (payload === '[DONE]') {
          await completeTurn();
        } else {
          forward(payload);
        }
      }
    }

    if (buffer.startsWith('data: ')) {
      const payload = buffer.slice(6);
      if (payload === '[DONE]') {
        await completeTurn();
      } else if (payload) {
        forward(payload);
        await completeTurn();
      }
    }
  } catch (err) {
    if (abortController.signal.aborted) {
      // Stopped or replaced. Its sub-agents keep running and report on their own channel.
      if (wasChatStreamSuperseded(abortController)) {
        // A newer message for this conversation replaced this stream; the renderer already
        // shows that turn, so only settle this turn's edits and stay silent.
        console.log('Stream superseded for', conversationId);
        await finalizeTurnEditsSafe(conversationId, turn);
        return;
      }
      console.log('Stream aborted for', conversationId);
      await replyMessageDone(send, conversationId, 'aborted', turn, abortController);
      return;
    }
    console.error('Failed to reach Python server:', err);
    send('message-status', conversationId, {
      id: 'fatal',
      label: 'Backend request failed',
      detail: 'ValkAde could not reach the LangChain backend.',
      state: 'error',
      source: 'agent',
    } as LlmStatusPayload);
    send('message-chunk', conversationId, 'Error: could not reach the AI backend.');
    await replyMessageDone(send, conversationId, 'error', turn, abortController);
  } finally {
    if (!pythonFinished) {
      forgetPythonHas(conversationId, reportedError ? turn.userMessageId : undefined);
    }
    endChatStream(conversationId, abortController);
  }
}

/** An answer to one approval card; exactly one of the three action / request id pairs is set. */
export interface AgentContinueRequest {
  conversationId: string;
  note?: string;
  deleteAction?: 'confirm' | 'cancel';
  deleteRequestId?: string;
  acceptCommandAction?: 'confirm' | 'confirm_session' | 'cancel' | 'deny';
  acceptCommandRequestId?: string;
  planConfirmAction?: 'confirm' | 'cancel';
  planConfirmRequestId?: string;
}

/** Answer the approval card a turn (or sub-agent) of `conversationId` waits on. */
export async function continueAgent(
  request: AgentContinueRequest,
): Promise<{ ok: boolean; error?: string; batchComplete?: boolean }> {
  const {
    conversationId,
    note,
    deleteAction,
    deleteRequestId,
    acceptCommandAction,
    acceptCommandRequestId,
    planConfirmAction,
    planConfirmRequestId,
  } = request;
  if (
    acceptCommandRequestId &&
    acceptCommandAction &&
    hasPendingClaudeCliApproval(conversationId, acceptCommandRequestId)
  ) {
    // A Claude Code sub-agent's card answers under the sub-agent; it waits on the main turn.
    const owner = claudeCliApprovalConversation(acceptCommandRequestId);
    const ok = resolveClaudeCliApproval(conversationId, acceptCommandRequestId, acceptCommandAction, note ?? '');
    forgetWaitingCard(conversationId, acceptCommandRequestId);
    forgetSubagentCard(acceptCommandRequestId);
    if (owner && owner !== conversationId) {
      forgetWaitingCard(owner, acceptCommandRequestId);
    }
    return { ok, batchComplete: true };
  }
  // Claude Code `ExitPlanMode` approvals wait in the CLI runner, not in Python.
  if (
    planConfirmRequestId &&
    planConfirmAction &&
    hasPendingClaudeCliApproval(conversationId, planConfirmRequestId)
  ) {
    const ok = resolveClaudeCliApproval(conversationId, planConfirmRequestId, planConfirmAction, note ?? '');
    forgetWaitingCard(conversationId, planConfirmRequestId);
    return { ok, batchComplete: true };
  }
  try {
    const res = await pythonControlFetch('/chat/agent-continue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: conversationId,
        note: note ?? '',
        delete_action: deleteAction ?? null,
        delete_request_id: deleteRequestId ?? '',
        accept_command_action: acceptCommandAction ?? null,
        accept_command_request_id: acceptCommandRequestId ?? '',
        plan_confirm_action: planConfirmAction ?? null,
        plan_confirm_request_id: planConfirmRequestId ?? '',
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, error: text || `HTTP ${res.status}` };
    }
    for (const requestId of [deleteRequestId, acceptCommandRequestId, planConfirmRequestId]) {
      forgetWaitingCard(conversationId, requestId);
      forgetSubagentCard(requestId);
    }
    const data = (await res.json()) as { ok?: boolean; batchComplete?: boolean; detail?: string };
    if (data.ok === false && data.detail) {
      // e.g. a stale answer for a card that is no longer waiting.
      return { ok: false, batchComplete: data.batchComplete !== false, error: data.detail };
    }
    return { ok: data.ok !== false, batchComplete: data.batchComplete !== false };
  } catch (err) {
    console.error('agent-continue failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** One answer of a question card, as the renderers send it. */
export interface AgentQuestionAnswer {
  questionId: string;
  optionId?: string;
  optionIds?: string[];
  otherText?: string;
}

/** Answer (or dismiss) the question card a turn of `conversationId` waits on. */
export async function answerAgentQuestions(
  conversationId: string,
  action: 'submit' | 'cancel',
  requestId: string,
  answers: AgentQuestionAnswer[] = [],
): Promise<{ ok: boolean; error?: string }> {
  if (requestId && hasPendingClaudeCliQuestion(conversationId, requestId)) {
    const ok = resolveClaudeCliQuestion(conversationId, requestId, action ?? 'submit', answers ?? []);
    forgetWaitingCard(conversationId, requestId);
    return { ok };
  }
  try {
    const res = await pythonControlFetch('/chat/agent-question-answers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: conversationId,
        request_id: requestId ?? '',
        action: action ?? 'submit',
        answers: (answers ?? []).map((a) => ({
          question_id: a.questionId ?? '',
          option_id: a.optionId ?? '',
          other_text: a.otherText ?? '',
        })),
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, error: text || `HTTP ${res.status}` };
    }
    forgetWaitingCard(conversationId, requestId);
    const data = (await res.json()) as { ok?: boolean };
    return { ok: data.ok !== false };
  } catch (err) {
    console.error('agent-question-answers failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Auto Run for a conversation, also while its turn (or a sub-agent of it) runs. */
export async function syncAutoApplyMode(
  conversationId: string,
  autoApplyMode: boolean,
): Promise<{ ok: boolean; error?: string }> {
  // A Claude Code plan approved mid-turn runs with Auto Run as it is now.
  setClaudeCliLiveAutoApply(conversationId, autoApplyMode);
  try {
    await ensurePythonReady();
    const res = await pythonControlFetch('/session/auto-apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: conversationId, auto_apply_mode: autoApplyMode }),
    });
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, error: text || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    console.error('sync-auto-apply-mode failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Grant or revoke elevated commands for one session; a grant shows the system's own prompt first. */
export async function syncAdminElevation(
  conversationId: string,
  granted: boolean,
): Promise<{ ok: boolean; error?: string }> {
  try {
    await ensurePythonReady();
    const res = await pythonLongFetch('/session/admin-elevation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: conversationId, granted }),
    });
    const text = await res.text();
    let body: { ok?: boolean; granted?: boolean; error?: string } = {};
    if (text) {
      try {
        body = JSON.parse(text) as { ok?: boolean; granted?: boolean; error?: string };
      } catch {
        body = {};
      }
    }
    if (!res.ok || body.ok === false) {
      return { ok: false, error: body.error || text || `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    console.error('sync-admin-elevation failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * - `ready` — renderer finished boot (log only).
 * - `open-settings-window` / `close-settings-window` / `settings-window-ready` — settings BrowserWindow.
 * - `message` — POST to Python `/chat/stream`, forward SSE lines to `message-chunk` / `message-done` / `message-status`.
 */
export function registerChatIpc(): void {
  ipcMain.on('ready', (event) => {
    if (!isTrustedMainRenderer(event.sender)) {
      return;
    }
    console.log('Renderer is ready');
  });

  ipcMain.on('open-settings-window', (event, tab?: unknown) => {
    if (!isTrustedMainRenderer(event.sender)) {
      return;
    }
    createSettingsWindow(parseSettingsWindowTab(tab));
  });

  ipcMain.on('close-settings-window', (event) => {
    try {
      assertTrustedAppRenderer(event);
    } catch {
      return;
    }
    const sw = mainState.settingsWindow;
    if (sw && !sw.isDestroyed()) {
      sw.close();
    }
  });

  ipcMain.on('settings-window-ready', (event) => {
    try {
      assertTrustedAppRenderer(event);
    } catch {
      return;
    }
    notifySettingsRendererReady(event.sender);
  });

  ipcMain.on(
    'message',
    async (
      event,
      conversationId: string,
      msg: string,
      applyMode = true,
      autoApplyMode = false,
      structuredContent?: unknown,
      workspaceId?: string | null,
      composerMode = 'agent',
      speechEnabled = false,
      ttsProvider = 'kokoro',
      userMessageId = '',
      adminElevationGranted = false,
      workspaceNotes: unknown = [],
      continueWithSubagentResults = false,
      turnSettings: unknown = {},
    ) => {
      if (!isTrustedMainRenderer(event.sender)) {
        return;
      }
      console.log('Received message for', conversationId, ':', msg);
      if (getConversationMetaById(conversationId)?.parentConversationId) {
        // Sub-agent conversations are read-only: only the main agent prompts them.
        event.reply('message-done', conversationId, 'error', [], typeof userMessageId === 'string' ? userMessageId : '');
        return;
      }

      // Its sub-agents' events (which outlive this stream) go back to this same renderer, and so
      // does the stream itself, even after that renderer reloads.
      const send = rememberConversationRenderer(conversationId, event);
      await runChatTurn(
        {
          conversationId,
          message: msg,
          applyMode,
          autoApplyMode,
          structuredContent,
          workspaceId: workspaceId ?? null,
          composerMode,
          speechEnabled: !!speechEnabled,
          ttsProvider,
          userMessageId: typeof userMessageId === 'string' ? userMessageId : '',
          adminElevationGranted: !!adminElevationGranted,
          workspaceNotes: workspaceNotesFromIpc(workspaceNotes),
          continueWithSubagentResults: continueWithSubagentResults === true,
          turnSettings,
        },
        send,
      );
    },
  );

  ipcMain.handle(
    'agent-continue',
    async (
      event,
      conversationId: string,
      note: string,
      deleteAction?: 'confirm' | 'cancel',
      deleteRequestId?: string,
      acceptCommandAction?: 'confirm' | 'confirm_session' | 'cancel' | 'deny',
      acceptCommandRequestId?: string,
      planConfirmAction?: 'confirm' | 'cancel',
      planConfirmRequestId?: string,
    ) => {
      try {
        assertTrustedMainRendererOrThrow(event);
      } catch {
        return { ok: false, error: 'Untrusted IPC sender' };
      }
      return continueAgent({
        conversationId,
        note,
        deleteAction,
        deleteRequestId,
        acceptCommandAction,
        acceptCommandRequestId,
        planConfirmAction,
        planConfirmRequestId,
      });
    },
  );

  ipcMain.handle('abort-message', async (event, conversationId: string) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return { ok: false as const, error: 'Untrusted IPC sender' };
    }
    return abortChatStream(conversationId);
  });

  ipcMain.handle(
    'background-command-terminal-closed',
    async (event, conversationId: string, commandId: string) => {
      try {
        assertTrustedMainRendererOrThrow(event);
      } catch {
        return { ok: false, error: 'Untrusted IPC sender' };
      }
      try {
        const res = await pythonControlFetch('/chat/background-command-terminal-closed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: conversationId,
            command_id: commandId ?? '',
          }),
        });
        if (!res.ok) {
          const text = await res.text();
          return { ok: false, error: text || `HTTP ${res.status}` };
        }
        const data = (await res.json()) as { ok?: boolean; detail?: string };
        return { ok: data.ok !== false, detail: data.detail ?? '' };
      } catch (err) {
        console.error('background-command-terminal-closed failed:', err);
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'agent-question-answers',
    async (
      event,
      conversationId: string,
      action: 'submit' | 'cancel',
      requestId: string,
      answers: AgentQuestionAnswer[] = [],
    ) => {
      try {
        assertTrustedMainRendererOrThrow(event);
      } catch {
        return { ok: false, error: 'Untrusted IPC sender' };
      }
      return answerAgentQuestions(conversationId, action, requestId, answers);
    },
  );

  ipcMain.handle('build-plan-cancel', async (event, conversationId: string, planId: string) => {
    try {
      assertTrustedMainRendererOrThrow(event);
    } catch {
      return { ok: false, error: 'Untrusted IPC sender' };
    }
    try {
      const res = await pythonControlFetch('/build-plan/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: conversationId, plan_id: planId ?? '' }),
      });
      if (!res.ok) {
        const text = await res.text();
        return { ok: false, error: text || `HTTP ${res.status}` };
      }
      const data = (await res.json()) as { ok?: boolean };
      return { ok: data.ok !== false };
    } catch (err) {
      console.error('build-plan-cancel failed:', err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('get-live-turn', (event, conversationId: string) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return null;
    }
    return typeof conversationId === 'string' ? getLiveTurn(conversationId) : null;
  });

  ipcMain.handle('get-pending-stream-ids-for-workspace', (event, workspaceId: string | null) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return [];
    }
    return mainWindowStreamIds(workspaceId);
  });

  ipcMain.handle('abort-pending-streams-for-workspace', async (event, workspaceId: string | null) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return { aborted: [] as string[] };
    }
    const ids = mainWindowStreamIds(workspaceId);
    const aborted: string[] = [];
    for (const id of ids) {
      const result = await abortChatStream(id);
      if (result.ok) {
        aborted.push(id);
      }
    }
    return { aborted };
  });

  ipcMain.handle('sync-auto-apply-mode', async (event, conversationId: string, autoApplyMode: boolean) => {
    try {
      assertTrustedMainRendererOrThrow(event);
    } catch {
      return { ok: false, error: 'Untrusted IPC sender' };
    }
    return syncAutoApplyMode(conversationId, !!autoApplyMode);
  });

  ipcMain.handle('sync-admin-elevation', async (event, conversationId: string, granted: boolean) => {
    try {
      assertTrustedMainRendererOrThrow(event);
    } catch {
      return { ok: false, error: 'Untrusted IPC sender' };
    }
    return syncAdminElevation(conversationId, !!granted);
  });
}
