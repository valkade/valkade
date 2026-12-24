import type { ConversationFileMessage } from '../../shared';

/** What the model is given of the past when its own memory of it (the checkpoint) is gone. */
export const HISTORY_MAX_CHARS = 100_000;
/** Past this the kept messages are cut back even if a checkpoint still covers them. */
export const HISTORY_HARD_MAX_CHARS = 1_000_000;

function chars(message: ConversationFileMessage): number {
  return message.role === 'user' || message.role === 'assistant' ? message.text.length : 0;
}

export function historyChars(messages: readonly ConversationFileMessage[]): number {
  return messages.reduce((sum, m) => sum + chars(m), 0);
}

/**
 * The newest messages that fit in `maxChars`, starting at something the user said so no reply
 * stands without its question. The newest exchange is kept however long it is.
 */
export function recentHistory(
  messages: readonly ConversationFileMessage[],
  maxChars = HISTORY_MAX_CHARS,
): ConversationFileMessage[] {
  let start = messages.length;
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    total += chars(messages[i]!);
    if (total > maxChars && start < messages.length) {
      break;
    }
    if (messages[i]!.role === 'user') {
      start = i;
    }
  }
  return messages.slice(start);
}
