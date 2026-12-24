import type { WaitingCard } from '../ipc/handlers/chat-stream-state';

/**
 * Approval cards of sub-agents. They outlive the turn that started them, so a conversation's live
 * turn does not hold them (see `listWaitingCards`): they are kept here until answered, or until the
 * sub-agent ends.
 */
const cards = new Map<string, { parentConversationId: string; subagentId: string; card: WaitingCard }>();

export function noteSubagentCard(parentConversationId: string, subagentId: string, card: WaitingCard): void {
  if (card.payload.requestId) {
    cards.set(card.payload.requestId, { parentConversationId, subagentId, card });
  }
}

export function forgetSubagentCard(requestId: string | undefined): void {
  if (requestId) {
    cards.delete(requestId);
  }
}

/** The sub-agent ended: nobody waits for its cards. */
export function forgetCardsOfSubagent(subagentId: string): void {
  for (const [requestId, entry] of cards) {
    if (entry.subagentId === subagentId) {
      cards.delete(requestId);
    }
  }
}

/** Sub-agents that wait for the user's answer. */
export function subagentsWithCards(): Set<string> {
  return new Set([...cards.values()].map((entry) => entry.subagentId));
}

export function listSubagentCards(): { conversationId: string; card: WaitingCard }[] {
  return [...cards.values()].map(({ parentConversationId, card }) => ({ conversationId: parentConversationId, card }));
}
