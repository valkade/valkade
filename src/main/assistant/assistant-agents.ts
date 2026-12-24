import {
  ASSISTANT_AGENT_ID,
  type AssistantAgent,
  type AssistantAgentDetail,
  type AssistantAgentExchange,
  type AssistantAgentKind,
  type AssistantAgentState,
  type AssistantProject,
  type AssistantResult,
  type ConversationFileMessage,
  type SubagentOutcome,
  type TurnEditedFile,
  type Workspace,
} from '../../shared';
import { getConversationById, upsertConversation } from '../conversations-db';
import type { AgentContinuedEvent, AgentMessageEvent, AgentStartedEvent } from '../ipc/handlers/chat-subagent-relay';
import { abortChatStream } from '../ipc/handlers/chat-stream-state';
import { pythonControlFetch } from '../python/http-client';
import { WAITING_FOR_TEAM } from './activity-label';
import { agentFileRecords, keepEditsWithTurn, refreshRunEdits, type AgentRunEdits } from './agent-edits';
import { ReplyAccumulator } from './reply-accumulator';
import { forgetCardsOfSubagent, subagentsWithCards } from './subagent-cards';
import { unifiedDiff } from './unified-diff';

/** Agents that ended and are still listed, and exchanges listed: a snapshot goes out many times a second. */
const LISTED_ENDED = 20;
const LISTED_EXCHANGES = 40;
/** Agents that ended and can still be opened. */
const KEPT_ENDED = 200;
/** How old the file list of a running agent may be when it is opened. */
const FILES_MAX_AGE_MS = 1_000;

const HOW_ENDED: Readonly<Record<SubagentOutcome, string>> = {
  completed: 'finished',
  aborted: 'was stopped',
  error: 'failed',
};
const ENDED_STATE: Readonly<Record<SubagentOutcome, AssistantAgentState>> = {
  completed: 'done',
  aborted: 'stopped',
  error: 'failed',
};

type Exchange = AssistantAgentExchange & { text: string };

/** From one start (or continuation) of an agent to its end. */
interface AgentRun extends AgentRunEdits {
  reply: ReplyAccumulator;
  /** When {@link paths} was looked up; Infinity once that is final. */
  filesAt: number;
  /** The last look at {@link paths}, once it ended. */
  lastLook: Promise<void> | null;
  /** Its changes were offered in a turn of the assistant. */
  offered: boolean;
}

interface AgentRecord {
  id: string;
  name: string;
  kind: AssistantAgentKind;
  leadId: string | null;
  project: AssistantProject | null;
  root: string | null;
  /** The assistant's turn that started it. */
  turnId: string;
  startedAt: string;
  endedAt: string | null;
  outcome: SubagentOutcome | null;
  /** It did something since it was last started: it no longer waits for a free slot. */
  begun: boolean;
  /** Interrupted: what still comes of the step it dropped is not shown. */
  interrupted: boolean;
  version: number;
  /** As last listed, to tell when a card came or went. */
  state: AssistantAgentState;
  runs: AgentRun[];
}

interface AgentsOwner {
  workspace(id: string): Workspace | null;
  log(entry: { text: string; turnId: string; project: AssistantProject | null }): void;
}

/**
 * The assistant's agents: who they are, what they do, what was sent between them, and what they changed.
 * Fed with the events of the assistant's sub-agents; it also writes their conversation rows, which no
 * window does. An ordinary sub-agent of the assistant (no agent kind) is none of its business.
 */
export class AssistantAgents {
  private readonly agents = new Map<string, AgentRecord>();
  private exchanges: Exchange[] = [];
  /** Agents whose report waits for a turn of the assistant to tell of it. */
  private readonly reported = new Set<string>();
  private runsEnded = 0;

  constructor(private readonly owner: AgentsOwner) {}

  /** Take in an event of one of the assistant's sub-agents. False when it is not about an agent. */
  handle(channel: string, args: readonly unknown[]): boolean {
    switch (channel) {
      case 'subagent-started':
        return this.started(args[0] as AgentStartedEvent);
      case 'subagent-continued':
        return this.continued(args[0] as AgentContinuedEvent);
      case 'agent-message':
        this.message(args[0] as AgentMessageEvent);
        return true;
    }
    // A card shows in the assistant's conversation and names who asks.
    const card = args[1] as { subagent?: { conversationId: string } } | undefined;
    const agent = this.agents.get(
      channel === 'message-accept-command' || channel === 'message-delete-confirm'
        ? (card?.subagent?.conversationId ?? '')
        : String(args[0]),
    );
    const run = agent?.runs[agent.runs.length - 1];
    if (!agent || !run) {
      return false;
    }
    if (agent.outcome) {
      // A late word of a run that is over.
      return true;
    }
    if (channel === 'agent-interrupted') {
      agent.interrupted = false;
      // One more may have come while the step wound down.
      forgetCardsOfSubagent(agent.id);
      agent.version++;
      return true;
    }
    if (agent.interrupted && channel !== 'message-done') {
      return true;
    }
    agent.begun = true;
    agent.version++;
    if (channel === 'message-done') {
      this.ended(agent, run, args[1] as SubagentOutcome);
      this.owner.log({ text: `"${agent.name}" ${HOW_ENDED[agent.outcome!]}.`, turnId: agent.turnId, project: agent.project });
    } else {
      run.reply.handle(channel, args.slice(1));
    }
    return true;
  }

  private started({ meta, task, userMessageId, agentKind, leadId, workspaceId }: AgentStartedEvent): boolean {
    if (!agentKind) {
      return false;
    }
    const workspace = workspaceId ? this.owner.workspace(workspaceId) : null;
    const agent: AgentRecord = {
      id: meta.id,
      name: meta.title,
      kind: agentKind,
      leadId: agentKind === 'member' ? (leadId ?? null) : null,
      project: workspace && { id: workspace.id, name: workspace.name },
      root: workspace?.path ?? null,
      turnId: meta.parentTurnId ?? '',
      startedAt: meta.createdAt,
      endedAt: null,
      outcome: null,
      begun: false,
      interrupted: false,
      version: 1,
      state: 'queued',
      runs: [],
    };
    this.agents.set(agent.id, agent);
    this.addRun(agent, userMessageId);
    const from = agent.leadId ?? ASSISTANT_AGENT_ID;
    this.exchanges.push({ id: `${agent.id}:task`, at: agent.startedAt, from, to: agent.id, kind: 'task', text: task });
    const lead = agent.leadId ? this.agents.get(agent.leadId) : undefined;
    const where = agent.project ? ` in ${agent.project.name}` : '';
    this.touch(agent.leadId);
    this.owner.log({
      text: `${lead ? `"${lead.name}" handed` : 'Handed'} "${agent.name}" a task${where}.`,
      turnId: agent.turnId,
      // Named in the text already.
      project: null,
    });
    this.dropOldest();
    return true;
  }

  private continued({ conversationId, userMessageId }: AgentContinuedEvent): boolean {
    const agent = this.agents.get(conversationId);
    if (!agent) {
      return false;
    }
    agent.endedAt = null;
    agent.outcome = null;
    agent.begun = false;
    agent.interrupted = false;
    agent.version++;
    this.addRun(agent, userMessageId);
    return true;
  }

  private addRun(agent: AgentRecord, runId: string): void {
    agent.runs.push({
      agentId: agent.id,
      runId,
      project: agent.project,
      root: agent.root,
      paths: new Set(),
      endedAs: Infinity,
      reply: new ReplyAccumulator(),
      filesAt: 0,
      lastLook: null,
      offered: false,
    });
  }

  private message({ messageId, from, to, kind, text, interrupts }: AgentMessageEvent): void {
    if (this.exchanges.some((e) => e.id === messageId)) {
      return;
    }
    this.exchanges.push({ id: messageId, at: new Date().toISOString(), from, to, kind, text, ...(interrupts ? { interrupts } : {}) });
    this.touch(from);
    this.touch(to);
    if (kind === 'report' && to === ASSISTANT_AGENT_ID) {
      this.reported.add(from);
    }
    const receiver = this.agents.get(to);
    if (receiver && interrupts) {
      this.dropStep(receiver);
    }
    if (receiver) {
      this.saveMessage(to, { role: 'user', id: messageId, text, fromAgent: true });
    }
  }

  /** It was interrupted: keep what it wrote so far, and nobody needs to answer what it asked. */
  private dropStep(agent: AgentRecord): void {
    forgetCardsOfSubagent(agent.id);
    const run = agent.runs[agent.runs.length - 1];
    if (!run || agent.outcome || agent.interrupted) {
      return;
    }
    agent.interrupted = true;
    const { text } = run.reply.finish('aborted');
    run.reply = new ReplyAccumulator();
    if (text) {
      this.saveMessage(agent.id, { role: 'assistant', text, endedEarly: 'interrupted' });
    }
  }

  private touch(agentId: string | null): void {
    const agent = agentId ? this.agents.get(agentId) : undefined;
    if (agent) {
      agent.version++;
    }
  }

  private ended(agent: AgentRecord, run: AgentRun, outcome: SubagentOutcome): void {
    const { text, error } = run.reply.finish(outcome);
    agent.outcome = outcome;
    agent.endedAt = new Date().toISOString();
    run.endedAs = ++this.runsEnded;
    forgetCardsOfSubagent(agent.id);
    this.saveMessage(agent.id, {
      role: 'assistant',
      text: text || (error ?? ''),
      ...(outcome === 'completed' ? {} : { endedEarly: outcome === 'aborted' ? 'stopped' : 'error' }),
    });
    run.lastLook = this.lookAtFiles(agent, run, true);
  }

  /** Its conversation row is its transcript. */
  private saveMessage(agentId: string, message: ConversationFileMessage): void {
    try {
      const conversation = getConversationById(agentId);
      if (conversation) {
        conversation.messages.push(message);
        conversation.updatedAt = new Date().toISOString();
        upsertConversation(conversation);
      }
    } catch (err) {
      console.error('[Assistant] Failed to save an agent’s conversation:', err);
    }
  }

  private async lookAtFiles(agent: AgentRecord, run: AgentRun, final: boolean): Promise<void> {
    try {
      await refreshRunEdits(run);
    } catch (err) {
      console.error('[Assistant] Failed to look at an agent’s changes:', err);
    }
    if (final) {
      run.filesAt = Infinity;
      agent.version++;
    } else if (run.endedAs === Infinity) {
      run.filesAt = Date.now();
    }
  }

  /** Old ones that ended go, with what was sent to and by them. */
  private dropOldest(): void {
    const ended = [...this.agents.values()].filter((a) => a.outcome);
    for (const agent of ended.slice(0, Math.max(0, ended.length - KEPT_ENDED))) {
      this.agents.delete(agent.id);
      this.reported.delete(agent.id);
      this.exchanges = this.exchanges.filter((e) => e.from !== agent.id && e.to !== agent.id);
    }
  }

  // --- For the assistant window ---

  private listed(agent: AgentRecord, waiting: ReadonlySet<string>): AssistantAgent {
    const state = agent.outcome
      ? ENDED_STATE[agent.outcome]
      : waiting.has(agent.id)
        ? 'waiting'
        : agent.begun
          ? 'working'
          : 'queued';
    if (state !== agent.state) {
      agent.state = state;
      agent.version++;
    }
    const { id, name, kind, leadId, project, startedAt, endedAt, version } = agent;
    let activity = state === 'working' ? agent.runs[agent.runs.length - 1]!.reply.activity : '';
    if (!activity && state === 'working' && kind === 'lead' && this.hasWorkingTeam(id)) {
      // Claude Code runs no tool to wait: its turn is over until something comes in.
      activity = WAITING_FOR_TEAM;
    }
    return { id, name, kind, leadId, state, activity, project, startedAt, endedAt, version };
  }

  private hasWorkingTeam(leadId: string): boolean {
    return [...this.agents.values()].some((a) => a.leadId === leadId && !a.outcome);
  }

  /** What a snapshot shows: all that have work and the latest that ended, and the latest words between them. */
  list(): { agents: AssistantAgent[]; exchanges: AssistantAgentExchange[] } {
    if (this.agents.size === 0) {
      return { agents: [], exchanges: [] };
    }
    const all = [...this.agents.values()];
    const ended = all.filter((a) => a.outcome).sort((a, b) => (a.endedAt! < b.endedAt! ? -1 : a.endedAt! > b.endedAt! ? 1 : 0));
    const shown = new Set([...all.filter((a) => !a.outcome), ...ended.slice(-LISTED_ENDED)].map((a) => a.id));
    // A team is shown under its lead.
    for (const agent of all) {
      if (agent.leadId && shown.has(agent.id) && this.agents.has(agent.leadId)) {
        shown.add(agent.leadId);
      }
    }
    const waiting = subagentsWithCards();
    const exchanges: AssistantAgentExchange[] = [];
    for (let i = this.exchanges.length - 1; i >= 0 && exchanges.length < LISTED_EXCHANGES; i--) {
      const { text: _text, ...exchange } = this.exchanges[i]!;
      if ([exchange.from, exchange.to].every((side) => side === ASSISTANT_AGENT_ID || shown.has(side))) {
        exchanges.push(exchange);
      }
    }
    return {
      agents: all.filter((a) => shown.has(a.id)).map((a) => this.listed(a, waiting)),
      exchanges: exchanges.reverse(),
    };
  }

  async detail(agentId: string): Promise<AssistantAgentDetail | null> {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return null;
    }
    await this.freshFiles(agent, FILES_MAX_AGE_MS);
    const run = agent.runs[agent.runs.length - 1]!;
    return {
      agent: this.listed(agent, subagentsWithCards()),
      exchanges: this.exchanges.filter((e) => e.from === agentId || e.to === agentId),
      writing: agent.outcome ? '' : run.reply.reply.trim(),
      files: agentFileRecords(agent.runs).map(({ relativePath, additions, deletions }) => ({
        relativePath,
        additions,
        deletions,
      })),
    };
  }

  async diff(agentId: string, relativePath: string): Promise<string> {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return '';
    }
    await this.freshFiles(agent, 0);
    const wanted = relativePath.replace(/\\/g, '/').trim();
    const file = agentFileRecords(agent.runs).find((r) => r.relativePath === wanted);
    return file
      ? unifiedDiff(file.relativePath, file.beforeContent ?? '', file.afterContent ?? '', {
          existed: file.beforeExisted,
          exists: file.afterExists,
        })
      : '';
  }

  private async freshFiles(agent: AgentRecord, maxAgeMs: number): Promise<void> {
    const run = agent.runs[agent.runs.length - 1]!;
    if (run.lastLook) {
      await run.lastLook;
    } else if (Date.now() - run.filesAt >= maxAgeMs) {
      await this.lookAtFiles(agent, run, false);
    }
  }

  /** Python stops it, and a lead's team with it; it then ends like any other. */
  async stop(agentId: string): Promise<AssistantResult> {
    const agent = this.agents.get(agentId);
    if (!agent || agent.outcome) {
      return { ok: false, error: 'That agent is not working any more.' };
    }
    try {
      const res = await pythonControlFetch('/chat/abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: agentId }),
      });
      if (res.ok) {
        return { ok: true };
      }
    } catch (err) {
      console.error('[Assistant] Failed to stop an agent:', err);
    }
    // Without Python a Claude Code agent can still be stopped here.
    const stopped = await abortChatStream(agentId);
    return stopped.ok ? { ok: true } : { ok: false, error: `ValkAde could not stop "${agent.name}".` };
  }

  // --- For the assistant's turns ---

  /** The agents whose reports the model is given now. */
  takeReported(): string[] {
    const ids = [...this.reported];
    this.reported.clear();
    return ids;
  }

  /** The turn that was given them ended without a word. */
  putBackReported(agentIds: Iterable<string>): void {
    for (const id of agentIds) {
      this.reported.add(id);
    }
  }

  /** Keep what these agents and their teams changed with the turn that tells of it, each change once. */
  editsToldIn(turnId: string, turnProjectId: string | null, agentIds: ReadonlySet<string>): TurnEditedFile[] {
    const runs: AgentRun[] = [];
    for (const agent of this.agents.values()) {
      const told = agentIds.has(agent.id) ? agent.id : agent.leadId && agentIds.has(agent.leadId) ? agent.leadId : '';
      for (const run of told ? agent.runs : []) {
        if (run.filesAt === Infinity && !run.offered) {
          run.offered = true;
          runs.push(run);
        } else if (run.endedAs !== Infinity && !run.offered) {
          // Still being looked up: the next turn has them.
          this.reported.add(told);
        }
      }
    }
    return runs.length ? keepEditsWithTurn(turnId, turnProjectId, runs) : [];
  }

  /** The app is quitting and takes the running ones with it: keep what they wrote. */
  stopForQuit(): void {
    for (const agent of this.agents.values()) {
      if (!agent.outcome) {
        this.ended(agent, agent.runs[agent.runs.length - 1]!, 'aborted');
        this.owner.log({
          text: `"${agent.name}" was stopped when ValkAde closed.`,
          turnId: agent.turnId,
          project: agent.project,
        });
      }
    }
  }
}
