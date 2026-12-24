import type { AcceptCommandPayload } from './accept-command';
import type { AgentQuestionPayload } from './agent-question';
import type { DeleteConfirmPayload } from './delete-confirm';
import type { PlanConfirmPayload } from './plan-confirm';

/**
 * The one durable assistant conversation. It belongs to Electron main, not to a window: main runs its
 * turns, stores its replies and keeps its log, and the assistant window only shows them.
 * Its conversation row always has `workspaceId: null` (removing a project must not delete it) and is
 * left out of the main window's conversation lists.
 */
export const ASSISTANT_CONVERSATION_ID = 'valkade-assistant';

/** What the assistant is doing. */
export type AssistantPhase =
  /** The Python backend is still starting. */
  | 'starting'
  /** The backend is not running: turns cannot be sent. */
  | 'offline'
  | 'idle'
  /** A turn is running and no reply text has arrived yet, or tools run after some text. */
  | 'thinking'
  /** Reply text is streaming. */
  | 'replying'
  /** Something waits for the user's answer (see {@link AssistantSnapshot.approval}). */
  | 'waiting';

export interface AssistantProject {
  id: string;
  name: string;
}

export interface AssistantEditedFile {
  relativePath: string;
  additions: number;
  deletions: number;
}

/** Something the component can expand to show, and shelve again. */
export type AssistantShown =
  /** A reply too long for the one-line row (markdown). */
  | { kind: 'reply'; id: string; title: string; turnId: string; markdown: string }
  /** Files the turn changed. */
  | { kind: 'edits'; id: string; title: string; turnId: string; files: AssistantEditedFile[] };

/** One moment in the rolling log. */
export interface AssistantLogEntry {
  id: string;
  /** ISO time. */
  at: string;
  /** `work`: something that finished in the background (a sub-agent, another conversation's turn). */
  who: 'you' | 'assistant' | 'work';
  text: string;
  turnId: string;
  projectName?: string;
  /** What the turn left to show (assistant entries only), newest reply first. */
  shown?: AssistantShown[];
}

/**
 * A question an agent is blocked on. It is the assistant's own, or another conversation's while the
 * main window is closed (nothing else could show it then).
 */
export type AssistantApproval = {
  conversationId: string;
  requestId: string;
  /** Title of the conversation that asks, when it is not the assistant. */
  fromTitle?: string;
} & (
  | { kind: 'command'; payload: AcceptCommandPayload }
  | { kind: 'delete'; payload: DeleteConfirmPayload }
  | { kind: 'plan'; payload: PlanConfirmPayload }
  | { kind: 'question'; payload: AgentQuestionPayload }
);

export type AssistantApprovalAnswer = { conversationId: string; requestId: string } & (
  | { kind: 'command'; action: 'confirm' | 'confirm_session' | 'cancel' }
  | { kind: 'delete'; action: 'confirm' | 'cancel' }
  | { kind: 'plan'; action: 'confirm' | 'cancel' }
  | {
      kind: 'question';
      action: 'submit' | 'cancel';
      answers: { questionId: string; optionId?: string; optionIds?: string[]; otherText?: string }[];
    }
);

/**
 * `open`: visible. `finishing`: the user closed it while its agents were running, so it is hidden
 * until they finish and their replies are saved, then closes for real. `closed`: gone.
 */
export type MainWindowPresence = 'open' | 'finishing' | 'closed';

/** Everything the assistant window draws from; pushed whole on every change. */
export interface AssistantSnapshot {
  /** Grows with every push: drop a snapshot older than the one shown. */
  revision: number;
  phase: AssistantPhase;
  /** Short present-tense label of the running step ("Reading src/format.ts"); empty when none. */
  activity: string;
  /** Turn running now, else the last one. */
  turnId: string | null;
  /** What the user last said. */
  lastYou: string;
  /** Reply text of {@link turnId} so far (markdown). */
  reply: string;
  /** Why the last turn failed; null once a new one starts. */
  error: string | null;
  /** What the last finished turn left to show. */
  shown: AssistantShown[];
  /** The project turns run in; null when none is chosen. */
  project: AssistantProject | null;
  projects: AssistantProject[];
  /** The oldest unanswered question, and how many wait in all. */
  approval: AssistantApproval | null;
  approvalCount: number;
  /** Commands, web requests and MCP tools run without asking. */
  autoRun: boolean;
  /** Agents running outside this conversation. */
  otherAgents: number;
  mainWindow: MainWindowPresence;
}

export interface AssistantSendOptions {
  /** The user spoke and will hear the reply: the model answers in speech-friendly text. */
  spoken: boolean;
}

/** One thing the assistant remembers between conversations. */
export interface AssistantMemoryItem {
  id: string;
  text: string;
  /** Null: about the user in general. */
  project: AssistantProject | null;
  /** ISO time it was saved, or last changed. */
  at: string;
  /** The turn it came from. */
  turnId: string;
}

export type AssistantMemories =
  | { ok: true; on: boolean; /** Oldest first. */ items: AssistantMemoryItem[] }
  | { ok: false; error: string };

export type AssistantResult = { ok: true } | { ok: false; error: string };

/** Main to assistant window pushes. */
export const ASSISTANT_CHANGED_CHANNEL = 'assistant-changed';
export const ASSISTANT_LOG_ENTRY_CHANNEL = 'assistant-log-entry';
