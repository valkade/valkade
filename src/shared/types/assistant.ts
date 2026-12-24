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
  /** Where one of the assistant's agents that asks works. */
  fromProject?: string;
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

/**
 * How an agent the assistant started works: alone (`solo`), as the orchestrator of a team (`lead`), or
 * in one (`member`). Every agent belongs to the assistant's conversation; a team is a lead and the
 * members that name it.
 */
export type AssistantAgentKind = 'solo' | 'lead' | 'member';

/** `queued`: waits for a free slot. `waiting`: waits for the user's answer. The last three have ended. */
export type AssistantAgentState = 'queued' | 'working' | 'waiting' | 'done' | 'stopped' | 'failed';

/** An agent that works in the background, or did since the app started. */
export interface AssistantAgent {
  /** Its conversation id. */
  id: string;
  name: string;
  kind: AssistantAgentKind;
  /** The lead of a member's team; null for the others, which work for the assistant itself. */
  leadId: string | null;
  state: AssistantAgentState;
  /** Short present-tense label of the running step ("Reading src/format.ts"); empty when none. */
  activity: string;
  /** Where it works, which need not be the assistant's project. Null: in no project. */
  project: AssistantProject | null;
  /** ISO time its first task was sent. */
  startedAt: string;
  /** ISO time it last ended; null while it has work. */
  endedAt: string | null;
  /** Grows with everything {@link AssistantAgentDetail} would now show differently. */
  version: number;
}

/** In {@link AssistantAgentExchange}: the assistant itself, next to agent ids. */
export const ASSISTANT_AGENT_ID = 'assistant';

/** Something one agent sent another. The words are in {@link AssistantAgentDetail}. */
export interface AssistantAgentExchange {
  id: string;
  /** ISO time. */
  at: string;
  /** Agent id, or {@link ASSISTANT_AGENT_ID}. */
  from: string;
  to: string;
  /** `task`: what started the agent. `report`: what it came back with. `message`: anything between. */
  kind: 'task' | 'message' | 'report';
  /** The receiver dropped the step it was in for it. */
  interrupts?: true;
}

/** One agent opened up. */
export interface AssistantAgentDetail {
  agent: AssistantAgent;
  /** Everything sent to it and by it, word for word (markdown), oldest first. */
  exchanges: (AssistantAgentExchange & { text: string })[];
  /** What it is writing now (markdown); empty when it writes nothing. */
  writing: string;
  /** Files it changed so far; their diffs come from `assistantAgentDiff`. */
  files: AssistantEditedFile[];
}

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
  /** The assistant's agents, oldest first: all that have work, and the latest of those that ended. */
  agents: AssistantAgent[];
  /** The latest things sent between them and the assistant, oldest first. */
  exchanges: AssistantAgentExchange[];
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
