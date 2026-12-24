import { abortClaudeCliSubagent } from '../../claude-cli-subagent';
import { pythonControlFetch } from '../../python/http-client';

/** Per-conversation abort controllers so the renderer can cancel an in-flight stream. */
const streamAbortControllers = new Map<string, AbortController>();
/** Workspace id for each active stream (used by settings window leave guards). */
const streamWorkspaceByConversationId = new Map<string, string | null>();

/** An approval card a live turn is blocked on, as the renderer IPC that delivered it. */
export interface WaitingCard {
  channel: string;
  payload: { requestId?: string };
}

/** What a renderer needs to rejoin a live turn after it reloaded (see {@link getLiveTurn}). */
export interface LiveTurn {
  userMessageId: string;
  waitingCards: WaitingCard[];
  backgroundWaiting?: boolean;
}

/** Keep the state needed to restore a live turn when its renderer reloads. */
const liveTurns = new Map<string, { userMessageId: string; cards: Map<string, WaitingCard>; backgroundWaiting: boolean }>();

const changeListeners = new Set<() => void>();

/** Called after a stream starts or ends, or a waiting card appears or is answered. */
export function onChatStreamStateChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function notifyChange(): void {
  for (const listener of changeListeners) {
    listener();
  }
}

/** Every approval card a live turn waits on, oldest first per conversation. */
export function listWaitingCards(): { conversationId: string; card: WaitingCard }[] {
  return [...liveTurns.entries()].flatMap(([conversationId, turn]) =>
    [...turn.cards.values()].map((card) => ({ conversationId, card })),
  );
}

function conversationWorkspaceMatches(
  conversationWorkspaceId: string | null | undefined,
  workspaceId: string | null,
): boolean {
  return (conversationWorkspaceId ?? null) === workspaceId;
}

export function getPendingStreamIdsForWorkspace(workspaceId: string | null): string[] {
  return [...streamAbortControllers.keys()].filter((conversationId) =>
    conversationWorkspaceMatches(streamWorkspaceByConversationId.get(conversationId), workspaceId),
  );
}

/**
 * Streams cancelled because a newer stream for the same conversation replaced them. Their
 * `message-done` must not reach the renderer: it carries only the conversation id, so it
 * would settle the replacement turn the renderer is now showing.
 */
const supersededControllers = new WeakSet<AbortController>();

export function beginChatStream(
  conversationId: string,
  workspaceId: string | null,
  userMessageId = '',
): AbortController {
  const previous = streamAbortControllers.get(conversationId);
  if (previous) {
    supersededControllers.add(previous);
    previous.abort();
  }
  const abortController = new AbortController();
  streamAbortControllers.set(conversationId, abortController);
  streamWorkspaceByConversationId.set(conversationId, workspaceId);
  liveTurns.set(conversationId, { userMessageId, cards: new Map(), backgroundWaiting: false });
  notifyChange();
  return abortController;
}

/** A reloaded composer must still queue messages while Claude waits for tasks. */
export function rememberBackgroundWait(conversationId: string, waiting: boolean): void {
  const turn = liveTurns.get(conversationId);
  if (turn) turn.backgroundWaiting = waiting;
}

/** Keep a card the live turn now waits on, so a renderer that reloads can show it again. */
export function rememberWaitingCard(conversationId: string, card: WaitingCard): void {
  const requestId = card.payload.requestId ?? '';
  const turn = liveTurns.get(conversationId);
  if (turn && requestId) {
    turn.cards.set(requestId, card);
    notifyChange();
  }
}

/** The card with `requestId` was answered (or its answer was sent): it no longer waits. */
export function forgetWaitingCard(conversationId: string, requestId: string | undefined): void {
  if (requestId) {
    if (liveTurns.get(conversationId)?.cards.delete(requestId)) {
      notifyChange();
    }
  }
}

/** The live turn of `conversationId`, or null when no stream is open for it. */
export function getLiveTurn(conversationId: string): LiveTurn | null {
  const turn = liveTurns.get(conversationId);
  if (!turn || !streamAbortControllers.has(conversationId)) {
    return null;
  }
  return {
    userMessageId: turn.userMessageId,
    waitingCards: [...turn.cards.values()],
    ...(turn.backgroundWaiting ? { backgroundWaiting: true } : {}),
  };
}

/** True while a `/chat/stream` for this conversation is open. */
export function hasActiveChatStream(conversationId: string): boolean {
  return streamAbortControllers.has(conversationId);
}

/** How many `/chat/stream` turns are open, across every conversation and workspace (but `except`). */
export function activeChatStreamCount(except?: string): number {
  return streamAbortControllers.size - (except && streamAbortControllers.has(except) ? 1 : 0);
}

/** True when `controller`'s stream was cancelled by a newer stream for the same conversation. */
export function wasChatStreamSuperseded(controller: AbortController): boolean {
  return supersededControllers.has(controller);
}

export function endChatStream(conversationId: string, controller?: AbortController): void {
  // Only delete the controller we started with. A newer stream may have replaced
  // us in the map; deleting unconditionally would drop the replacement's controller
  // and leave it uncancellable.
  if (controller && streamAbortControllers.get(conversationId) !== controller) {
    return;
  }
  streamAbortControllers.delete(conversationId);
  streamWorkspaceByConversationId.delete(conversationId);
  liveTurns.delete(conversationId);
  notifyChange();
}

export async function abortChatStream(conversationId: string): Promise<{ ok: boolean; error?: string }> {
  const controller = streamAbortControllers.get(conversationId);
  if (controller) {
    controller.abort();
    streamAbortControllers.delete(conversationId);
    streamWorkspaceByConversationId.delete(conversationId);
    liveTurns.delete(conversationId);
    notifyChange();
  }
  const abortedSubagent = abortClaudeCliSubagent(conversationId);
  try {
    await pythonControlFetch('/chat/abort', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: conversationId }),
    });
  } catch {
    // Best-effort: Python abort may fail if stream already ended.
    if (!controller && !abortedSubagent) {
      return { ok: false, error: 'No active stream' };
    }
  }
  return { ok: true };
}
