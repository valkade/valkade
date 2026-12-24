import {
  ASSISTANT_CONVERSATION_ID,
  acceptCommandGrantsAdminElevation,
  isAdminElevationKind,
  type AcceptCommandPayload,
  type AgentQuestionPayload,
  type AssistantApproval,
  type AssistantApprovalAnswer,
  type AssistantResult,
  type DeleteConfirmPayload,
  type MainWindowPresence,
  type PlanConfirmPayload,
} from '../../shared';
import { updateConfig } from '../config/load-save';
import { getConversationMetaById } from '../conversations-db';
import { answerAgentQuestions, continueAgent, syncAdminElevation } from '../ipc/handlers/chat';
import { listWaitingCards, type WaitingCard } from '../ipc/handlers/chat-stream-state';
import { conversationRenderer } from '../ipc/handlers/conversation-renderers';
import { broadcastToAppWindows } from '../ipc/handlers/theme-broadcast';
import { getLlamaManagedRuntimeOverrides } from '../llama-server-manager';
import { syncRuntimeConfigToPython } from '../python/workspace-sync';
import { listSubagentCards } from './subagent-cards';

type OwnedCard = { conversationId: string; card: WaitingCard };

/** Order in which cards were first seen: they come from two lists, neither with a time. */
const arrival = new Map<string, number>();
let arrivals = 0;

function approvalOf({ conversationId, card }: OwnedCard): AssistantApproval | null {
  const requestId = card.payload.requestId ?? '';
  const fromTitle =
    conversationId === ASSISTANT_CONVERSATION_ID
      ? (card.payload as AcceptCommandPayload).subagent?.name
      : getConversationMetaById(conversationId)?.title;
  const base = { conversationId, requestId, ...(fromTitle ? { fromTitle } : {}) };
  switch (card.channel) {
    case 'message-accept-command':
      return { ...base, kind: 'command', payload: card.payload as AcceptCommandPayload };
    case 'message-delete-confirm':
      return { ...base, kind: 'delete', payload: card.payload as DeleteConfirmPayload };
    case 'message-plan-confirm':
      return { ...base, kind: 'plan', payload: card.payload as PlanConfirmPayload };
    case 'message-agent-question':
      return { ...base, kind: 'question', payload: card.payload as AgentQuestionPayload };
    default:
      return null;
  }
}

/**
 * The questions the assistant window has to ask, oldest first: its own always, and another
 * conversation's only while the main window is not there to ask it.
 */
export function waitingApprovals(presence: MainWindowPresence): AssistantApproval[] {
  const byRequest = new Map<string, OwnedCard>();
  for (const owned of [...listWaitingCards(), ...listSubagentCards()]) {
    const requestId = owned.card.payload.requestId;
    // A Claude Code sub-agent's card can be in both lists.
    if (requestId && !byRequest.has(requestId)) {
      byRequest.set(requestId, owned);
    }
  }
  for (const requestId of [...arrival.keys()]) {
    if (!byRequest.has(requestId)) {
      arrival.delete(requestId);
    }
  }
  for (const requestId of byRequest.keys()) {
    if (!arrival.has(requestId)) {
      arrival.set(requestId, arrivals++);
    }
  }
  return [...byRequest.entries()]
    .filter(([, owned]) => presence !== 'open' || owned.conversationId === ASSISTANT_CONVERSATION_ID)
    .sort(([a], [b]) => arrival.get(a)! - arrival.get(b)!)
    .map(([, owned]) => approvalOf(owned))
    .filter((approval): approval is AssistantApproval => approval !== null);
}

/** The session blocked on the card: a sub-agent waits in its own, whoever shows the card. */
function sessionOf(approval: AssistantApproval): string {
  const subagent =
    approval.kind === 'command' || approval.kind === 'delete' ? approval.payload.subagent?.conversationId : undefined;
  return subagent ?? approval.conversationId;
}

/** Keep an Allow on an MCP tool, as the main window's card does, so a later Settings save cannot drop it. */
async function rememberMcpAllow(payload: AcceptCommandPayload, wholeServer: boolean): Promise<void> {
  const serverId = payload.mcpServerId?.trim();
  const toolName = payload.mcpToolName?.trim();
  if (!serverId || (!wholeServer && !toolName)) {
    return;
  }
  try {
    const saved = await updateConfig((config) => {
      const server = (config.mcpServers ?? []).find((entry) => entry.id === serverId);
      if (server && wholeServer) {
        server.trust = 'allow-all';
      } else if (server && toolName) {
        server.toolDecisions = { ...(server.toolDecisions ?? {}), [toolName]: 'allow' };
      }
    });
    broadcastToAppWindows('config-updated', saved);
    await syncRuntimeConfigToPython(saved, () => getLlamaManagedRuntimeOverrides(saved));
  } catch (err) {
    // The answer itself still goes through; the backend remembers it until it restarts.
    console.error('[Assistant] Failed to store the MCP decision:', err);
  }
}

interface SentAnswer {
  ok: boolean;
  error?: string;
  /** Elevated commands were allowed for the rest of the assistant's session. */
  grantsAdmin?: boolean;
}

async function sendAnswer(approval: AssistantApproval, answer: AssistantApprovalAnswer): Promise<SentAnswer> {
  const conversationId = sessionOf(approval);
  const requestId = approval.requestId;
  if (approval.kind === 'question' && answer.kind === 'question') {
    return answerAgentQuestions(conversationId, answer.action, requestId, answer.answers);
  }
  if (approval.kind === 'delete' && answer.kind === 'delete') {
    return continueAgent({ conversationId, deleteAction: answer.action, deleteRequestId: requestId });
  }
  if (approval.kind === 'plan' && answer.kind === 'plan') {
    return continueAgent({ conversationId, planConfirmAction: answer.action, planConfirmRequestId: requestId });
  }
  if (approval.kind !== 'command' || answer.kind !== 'command') {
    return { ok: false, error: 'That answer does not fit the question.' };
  }
  const { payload } = approval;
  const reply = (action: 'confirm' | 'confirm_session' | 'cancel') =>
    continueAgent({ conversationId, acceptCommandAction: action, acceptCommandRequestId: requestId });
  if (answer.action === 'cancel') {
    return reply('cancel');
  }
  if (payload.kind === 'mcp_tool') {
    await rememberMcpAllow(payload, answer.action === 'confirm_session');
  }
  if (isAdminElevationKind(payload.kind)) {
    const grant = await syncAdminElevation(conversationId, true);
    if (!grant.ok) {
      await reply('cancel');
      return { ok: false, error: grant.error ?? 'Administrator access was not granted.' };
    }
  }
  const result = await reply(answer.action);
  const grantsAdmin =
    result.ok &&
    conversationId === ASSISTANT_CONVERSATION_ID &&
    answer.action === 'confirm_session' &&
    acceptCommandGrantsAdminElevation({ requestId, status: 'complete', action: answer.action, kind: payload.kind });
  return { ok: result.ok, error: result.error, grantsAdmin };
}

const beingAnswered = new Set<string>();

/** Answer a question the assistant window shows. */
export async function answerApproval(
  answer: AssistantApprovalAnswer,
  presence: MainWindowPresence,
): Promise<{ result: AssistantResult; grantsAdmin: boolean }> {
  const refused = (error: string) => ({ result: { ok: false as const, error }, grantsAdmin: false });
  const approval = waitingApprovals(presence).find(
    (a) => a.requestId === answer.requestId && a.conversationId === answer.conversationId,
  );
  if (!approval || beingAnswered.has(answer.requestId)) {
    return refused('That question is no longer waiting for an answer.');
  }
  beingAnswered.add(answer.requestId);
  try {
    const sent = await sendAnswer(approval, answer);
    if (!sent.ok) {
      return refused(sent.error ?? 'The answer could not be sent.');
    }
    if (approval.conversationId !== ASSISTANT_CONVERSATION_ID) {
      // The hidden main window still has the card as pending, and would save it that way.
      conversationRenderer(approval.conversationId)(
        'hitl-answered-elsewhere',
        approval.conversationId,
        approval.requestId,
        answer.action,
      );
    }
    return { result: { ok: true }, grantsAdmin: sent.grantsAdmin === true };
  } finally {
    beingAnswered.delete(answer.requestId);
  }
}
