import { randomUUID } from 'crypto';
import {
  ASSISTANT_CHANGED_CHANNEL,
  ASSISTANT_CONVERSATION_ID,
  ASSISTANT_LOG_ENTRY_CHANNEL,
  DEFAULT_TTS_PROVIDER,
  findLlmModelLocation,
  type AppConfig,
  type AssistantAgentDetail,
  type AssistantAgent,
  type AssistantApproval,
  type AssistantApprovalAnswer,
  type AssistantLogEntry,
  type AssistantPhase,
  type AssistantProject,
  type AssistantResult,
  type AssistantSendOptions,
  type AssistantShown,
  type AssistantSnapshot,
  type ConversationFileMessage,
  type LlmStatus,
  type SubagentOutcome,
  type SubagentResultsReadyEvent,
  type SubagentStartedEvent,
  type TurnEditedFile,
  type TurnEndedEarly,
  type Workspace,
} from '../../shared';
import { hasUnaskedClaudeCliAgent } from '../claude-cli-subagent';
import { loadConfig, loadConfigSync } from '../config/load-save';
import {
  appendAssistantLog,
  deleteClaudeCliSessionId,
  getAssistantSetting,
  getConversationById,
  getConversationMetaById,
  lastAssistantLogEntry,
  listAssistantLog,
  setAssistantSetting,
  upsertConversation,
} from '../conversations-db';
import { sidecarId } from '../engine-handoff';
import { runChatTurn, syncAutoApplyMode, type ChatTurnRequest } from '../ipc/handlers/chat';
import {
  abortChatStream,
  activeChatStreamCount,
  onChatStreamStateChange,
  type WaitingCard,
} from '../ipc/handlers/chat-stream-state';
import { onConversationEvent, registerConversationRenderer } from '../ipc/handlers/conversation-renderers';
import { runningSubagentCount } from '../ipc/handlers/subagent-events';
import { getSidecarStartupState, onSidecarStartupStateChange } from '../python/sidecar-status';
import { onConfigSaved } from '../config/config-saved';
import { mainState } from '../state';
import { getTurnFileDiff } from '../turn-edits';
import { getMainWindowPresence, onMainWindowPresenceChange } from '../windows/main-window-presence';
import { syncSessionWorkspace, workspaceSyncBody } from '../workspace/watcher';
import { answerApproval, waitingApprovals } from './approvals';
import { AssistantAgents } from './assistant-agents';
import { AssistantMemory, type MemoryTurn } from './assistant-memory';
import { HISTORY_HARD_MAX_CHARS, HISTORY_MAX_CHARS, historyChars, recentHistory } from './history';
import { plainError } from './plain-error';
import { resolveProject } from './projects';
import { ReplyAccumulator } from './reply-accumulator';
import { shownForTurn } from './shown';
import { forgetCardsOfSubagent, noteSubagentCard } from './subagent-cards';
import { unifiedDiff } from './unified-diff';

/** Streaming pushes are held this long and sent as one. */
const PUSH_INTERVAL_MS = 60;
/** How long an interrupted turn may take to wind down before the next one starts anyway. */
const DRAIN_TIMEOUT_MS = 5000;

const SETTING_PROJECT = 'project';
/** 'on' while the user lets commands run without asking. */
const SETTING_AUTO_RUN = 'auto-run';
/** Project of the last turn ('' for none): a different one now means the model has to be told. */
const SETTING_TURN_PROJECT = 'turn-project';

interface TurnStart {
  id: string;
  text: string;
  project: Workspace | null;
  spoken: boolean;
  /** Hands the model the reports of sub-agents that finished with no turn running. */
  subagentResults: boolean;
}

/** One running turn. */
interface AssistantTurn extends TurnStart {
  reply: ReplyAccumulator;
  /** Set once the user stopped or interrupted it: from then on only its done counts. */
  ending: TurnEndedEarly | null;
  settled: boolean;
  /** Agents whose reports the model was given: this turn tells of them. */
  tellsOf: Set<string>;
}

function fail(error: string): AssistantResult {
  return { ok: false, error };
}

/** Wait for `promise`, whatever its outcome, but no longer than `ms`. */
function within(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}

/**
 * The durable assistant: one conversation that never resets and that no window owns. It runs its
 * turns through the same code as the main window's, saves what is said and answered itself, and
 * tells the assistant window about it when there is one.
 */
export class AssistantHost {
  /** What the model is given of the past. The log has everything; this is cut back (see `cutBackHistory`). */
  private messages: ConversationFileMessage[] = [];
  private createdAt = new Date().toISOString();
  private turn: AssistantTurn | null = null;
  /** The last turn's run, which outlasts its reply by a moment. */
  private lastRun: Promise<void> = Promise.resolve();
  /** Sends, stops and follow-up turns happen one after another. */
  private queue: Promise<unknown> = Promise.resolve();

  private lastTurnId: string | null = null;
  private lastYou = '';
  private lastReply = '';
  private lastError: string | null = null;
  private lastSpoken = false;
  private shown: AssistantShown[] = [];

  private workspaces: Workspace[] = [];
  private project: Workspace | null = null;

  /** Python process that was told the workspace; another one starts with none. */
  private workspaceSyncedIn: number | string | null = null;
  /** "Allow for this session" on an elevated command: until the app quits. */
  private adminGranted = false;
  /** Sub-agents whose reports or messages wait for a turn to take them in; null when none do. */
  private waitingResults: Set<string> | null = null;
  private readonly subagents = new Map<string, { name: string; parentId: string; turnId: string }>();

  /** Those that do its work. */
  private readonly agents = new AssistantAgents({
    workspace: (id) => this.workspaces.find((w) => w.id === id) ?? null,
    log: (entry) => this.addLog({ ...entry, who: 'work' }),
  });

  /** What it keeps between conversations. */
  readonly memory = new AssistantMemory({
    busy: () => this.turn !== null,
    logWork: ({ projectId, ...entry }) =>
      this.addLog({ ...entry, who: 'work', project: this.workspaces.find((w) => w.id === projectId) ?? null }),
    entryChanged: (entry) => this.sendToWindow(ASSISTANT_LOG_ENTRY_CHANNEL, entry),
  });

  private revision = 0;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;

  /** Restore the conversation and start listening, once the database is open. Returns how to stop. */
  start(): () => void {
    this.restore();
    this.refreshProjects();
    registerConversationRenderer(ASSISTANT_CONVERSATION_ID, (channel, ...args) => {
      if (channel === 'subagent-results-ready') {
        this.waitingResults ??= new Set();
        for (const name of (args[0] as SubagentResultsReadyEvent).names) {
          this.waitingResults.add(name);
        }
        this.runSubagentResults();
      }
    });
    const refresh = (): void => {
      this.refreshProjects();
      this.schedulePush();
    };
    const stops = [
      onConversationEvent((conversationId, channel, args) => this.onConversationEvent(conversationId, channel, args)),
      onChatStreamStateChange(() => this.schedulePush()),
      onMainWindowPresenceChange(refresh),
      onSidecarStartupStateChange(refresh),
      onConfigSaved(refresh),
      this.memory.start(),
    ];
    return () => {
      stops.forEach((stop) => stop());
      if (this.pushTimer) {
        clearTimeout(this.pushTimer);
      }
    };
  }

  /** The app is quitting: keep what the running turn wrote so far. */
  saveBeforeQuit(): void {
    if (this.turn) {
      this.settle(this.turn, 'aborted', []);
    }
    this.agents.stopForQuit();
    this.memory.stopPass();
  }

  /** For a window that just opened, or lost track. */
  currentSnapshot(): AssistantSnapshot {
    this.refreshProjects();
    this.memory.warm();
    return this.snapshot();
  }

  log(limit: number, before?: string): AssistantLogEntry[] {
    return listAssistantLog(limit, before);
  }

  /** Resolves once the turn started, not when it is answered. A turn still running is interrupted. */
  send(text: string, options: AssistantSendOptions): Promise<AssistantResult> {
    const said = text.trim();
    if (!said) {
      return Promise.resolve(fail('There is nothing to send.'));
    }
    return this.enqueue(async () => {
      const problem = this.backendProblem();
      if (problem) {
        return fail(problem);
      }
      await this.endRunningTurn('interrupted');
      this.refreshProjects();
      if (this.project) {
        // From here on it stays in this project until the user picks another.
        setAssistantSetting(SETTING_PROJECT, this.project.id);
      }
      const id = randomUUID();
      this.lastYou = said;
      this.lastSpoken = options.spoken;
      this.messages.push({ role: 'user', id, text: said });
      this.saveConversation();
      this.addLog({ who: 'you', text: said, turnId: id, project: this.project });
      this.begin({ id, text: said, project: this.project, spoken: options.spoken, subagentResults: false });
      return { ok: true };
    });
  }

  stop(): Promise<AssistantResult> {
    return this.enqueue(async () => {
      await this.endRunningTurn('stopped');
      return { ok: true };
    });
  }

  /** Takes effect with the next turn; one that runs stays where it is. Null: no project. */
  setProject(projectId: string | null): AssistantResult {
    this.refreshProjects();
    if (projectId !== null && !this.workspaces.some((w) => w.id === projectId)) {
      return fail('That project is no longer in ValkAde.');
    }
    setAssistantSetting(SETTING_PROJECT, projectId ?? '');
    this.refreshProjects();
    this.pushNow();
    return { ok: true };
  }

  private usesClaudeCode(): boolean {
    const config = loadConfigSync();
    return findLlmModelLocation(config.llmProviders, config.activeLlmModelId)?.provider.provider === 'claude-cli';
  }

  private autoRun(): boolean {
    return getAssistantSetting(SETTING_AUTO_RUN) === 'on';
  }

  /**
   * Counts from here on, also for a running turn, except one of Claude Code's: that keeps the mode it was
   * started with. A question already asked still waits for its answer.
   */
  async setAutoRun(on: boolean): Promise<AssistantResult> {
    setAssistantSetting(SETTING_AUTO_RUN, on ? 'on' : 'off');
    this.pushNow();
    // Without a backend nothing runs; the next turn is told when it starts.
    if (getSidecarStartupState() !== 'ready') {
      return { ok: true };
    }
    const synced = await syncAutoApplyMode(ASSISTANT_CONVERSATION_ID, on);
    if (synced.ok && !on && hasUnaskedClaudeCliAgent(ASSISTANT_CONVERSATION_ID)) {
      return fail('What starts now will ask first. An agent that is running goes on without asking until it is done.');
    }
    return synced.ok && !(this.turn && this.usesClaudeCode())
      ? { ok: true }
      : fail('Auto Run changes with your next message. What is running now goes on as it started.');
  }

  async answer(answer: AssistantApprovalAnswer): Promise<AssistantResult> {
    const { result, grantsAdmin } = await answerApproval(answer, getMainWindowPresence());
    this.adminGranted ||= grantsAdmin;
    this.schedulePush();
    return result;
  }

  editDiff(turnId: string, relativePath: string): string {
    const diff = getTurnFileDiff(ASSISTANT_CONVERSATION_ID, turnId, relativePath);
    return diff.ok
      ? unifiedDiff(diff.relativePath, diff.before, diff.after, { existed: diff.beforeExisted, exists: diff.afterExists })
      : '';
  }

  /** One of its agents, opened up. */
  agent(agentId: string): Promise<AssistantAgentDetail | null> {
    return this.agents.detail(agentId);
  }

  stopAgent(agentId: string): Promise<AssistantResult> {
    return this.agents.stop(agentId);
  }

  agentDiff(agentId: string, relativePath: string): Promise<string> {
    return this.agents.diff(agentId, relativePath);
  }

  // --- Turns ---

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private backendProblem(): string | null {
    switch (getSidecarStartupState()) {
      case 'starting':
        return 'ValkAde is still starting. Try again in a moment.';
      case 'failed':
        return 'The AI backend is not running. Restart ValkAde and try again.';
      default:
        return null;
    }
  }

  private begin(start: TurnStart): void {
    const turn: AssistantTurn = {
      ...start,
      reply: new ReplyAccumulator(),
      ending: null,
      settled: false,
      tellsOf: new Set(),
    };
    this.turn = turn;
    this.lastTurnId = turn.id;
    this.lastReply = '';
    this.lastError = null;
    this.memory.turnStarted(this.memoryTurn(turn));
    this.pushNow();
    this.lastRun = this.run(turn);
  }

  private async run(turn: AssistantTurn): Promise<void> {
    try {
      const config = await loadConfig();
      const workspaceNotes = await this.prepareSession(turn, config);
      const frontAgent = await this.frontAgent(config);
      if (turn.ending || turn.settled) {
        return;
      }
      // This turn takes in the reports that wait; later ones are announced again.
      this.waitingResults = null;
      this.giveReports(turn);
      await runChatTurn(
        {
          conversationId: ASSISTANT_CONVERSATION_ID,
          message: turn.text,
          applyMode: true,
          autoApplyMode: this.autoRun(),
          workspaceId: turn.project?.id ?? null,
          composerMode: 'agent',
          speechEnabled: turn.spoken,
          ttsProvider: config.audioTranscription?.ttsProvider ?? DEFAULT_TTS_PROVIDER,
          userMessageId: turn.id,
          adminElevationGranted: this.adminGranted,
          workspaceNotes,
          continueWithSubagentResults: turn.subagentResults,
          turnSettings: {},
          cutBackHistory: () => this.cutBackHistory(turn, HISTORY_MAX_CHARS),
          frontAgent,
        },
        (channel, ...args) => this.onTurnEvent(turn, channel, args),
      );
    } catch (err) {
      console.error('[Assistant] Turn failed:', err);
      if (!turn.ending) {
        this.settle(turn, 'error', [], err instanceof Error ? err.message : String(err));
      }
    } finally {
      // The stream can end without a done (the backend died mid-reply).
      this.settle(turn, 'error', []);
      this.runSubagentResults();
    }
  }

  /**
   * What makes it a front agent that hands work on: the projects its agents can work in. Without
   * sub-agents (Settings) it does everything itself, as it does when the backend has no front mode.
   */
  private async frontAgent(config: AppConfig): Promise<ChatTurnRequest['frontAgent']> {
    if (config.subagents?.enabled === false) {
      return undefined;
    }
    const projects = await Promise.all(
      config.workspaces.map(async (w) => {
        try {
          return [{ id: w.id, name: w.name, context: await workspaceSyncBody(w) }];
        } catch (err) {
          // Its folder cannot be read (a drive that is gone): no agent could work there either.
          console.error('[Assistant] Left out a project:', err);
          return [];
        }
      }),
    );
    return { projects: projects.flat() };
  }

  /** The model is given every report that waits by now. */
  private giveReports(turn: AssistantTurn): void {
    for (const agentId of this.agents.takeReported()) {
      turn.tellsOf.add(agentId);
    }
  }

  /** Point the backend at the turn's project (`runChatTurn` gives it the past). Returns notes for the model. */
  private async prepareSession(turn: AssistantTurn, config: AppConfig): Promise<string[]> {
    const notes: string[] = [];
    const sidecar = sidecarId();
    if (this.workspaceSyncedIn !== sidecar) {
      // A new backend knows nothing of the session's workspace.
      mainState.sessionWorkspaceContextSync.delete(ASSISTANT_CONVERSATION_ID);
    }
    const before = getAssistantSetting(SETTING_TURN_PROJECT);
    const now = turn.project?.id ?? '';
    if (before !== null && before !== now) {
      const was = config.workspaces.find((w) => w.id === before)?.name;
      const moved = turn.project
        ? `The user moved this conversation to the project "${turn.project.name}" (${turn.project.path}).`
        : 'The user took this conversation out of its project; there is no project folder now.';
      notes.push(was ? `${moved} What was said before is about "${was}".` : moved);
      // Claude Code finds a session only from the folder it was started in.
      deleteClaudeCliSessionId(ASSISTANT_CONVERSATION_ID);
    }
    try {
      await syncSessionWorkspace(ASSISTANT_CONVERSATION_ID, turn.project?.id ?? null);
    } catch (err) {
      // Going on would run the turn in the project before.
      console.error('[Assistant] Failed to sync the workspace:', err);
      throw new Error(
        turn.project
          ? `ValkAde could not open the project "${turn.project.name}".`
          : 'ValkAde could not reach the AI backend.',
      );
    }
    setAssistantSetting(SETTING_TURN_PROJECT, now);
    this.workspaceSyncedIn = sidecar;
    this.cutBackHistory(turn, HISTORY_HARD_MAX_CHARS);
    const provider = findLlmModelLocation(config.llmProviders, config.activeLlmModelId)?.provider;
    const remembered = await this.memory.noteFor(this.memoryTurn(turn), provider);
    if (remembered) {
      notes.push(remembered);
    }
    return notes;
  }

  private memoryTurn(turn: AssistantTurn): MemoryTurn {
    const { id, text, project, subagentResults } = turn;
    // The reports of sub-agents are nothing the user said.
    return { id, said: subagentResults ? '' : text, project: project && { id: project.id, name: project.name } };
  }

  /**
   * Past `overChars`, keep only the newest of the messages before this turn. The rest is dropped here
   * too, not only for the model, so that its next checkpoint still compares like with like.
   */
  private cutBackHistory(turn: AssistantTurn, overChars: number): ConversationFileMessage[] {
    const at = this.messages.findIndex((m) => m.role === 'user' && m.id === turn.id);
    const past = at < 0 ? this.messages : this.messages.slice(0, at);
    if (historyChars(past) <= overChars) {
      return past;
    }
    const kept = recentHistory(past);
    this.messages = [...kept, ...this.messages.slice(past.length)];
    this.saveConversation();
    return kept;
  }

  private onTurnEvent(turn: AssistantTurn, channel: string, args: readonly unknown[]): void {
    if (turn.settled || args[0] !== ASSISTANT_CONVERSATION_ID) {
      return;
    }
    if (channel === 'message-done') {
      this.settle(turn, args[1] as SubagentOutcome, (args[2] as TurnEditedFile[] | undefined) ?? []);
      return;
    }
    if (!turn.ending) {
      turn.reply.handle(channel, args.slice(1));
      const status = channel === 'message-status' ? (args[1] as LlmStatus) : null;
      if (status?.source === 'tool' && status.state !== 'running' && !this.usesClaudeCode()) {
        // The model goes on with the result, and with what was reported meanwhile. (Claude Code gets
        // reports only at the start of a turn.)
        this.giveReports(turn);
      }
      this.schedulePush();
    }
  }

  /** Stop the running turn, if any, and wait (bounded) until its reply is saved and nothing of it runs. */
  private async endRunningTurn(reason: TurnEndedEarly): Promise<void> {
    const turn = this.turn;
    const run = this.lastRun;
    if (!turn) {
      await within(run, DRAIN_TIMEOUT_MS);
      return;
    }
    turn.ending = reason;
    await within(
      abortChatStream(ASSISTANT_CONVERSATION_ID).then(() => run),
      DRAIN_TIMEOUT_MS,
    );
    this.settle(turn, 'aborted', []);
  }

  /** The turn ended: save its reply, however far it got, and show it. Only the first call counts. */
  private settle(turn: AssistantTurn, outcome: SubagentOutcome, editedFiles: TurnEditedFile[], problem?: string): void {
    if (turn.settled) {
      return;
    }
    turn.settled = true;
    if (this.turn === turn) {
      this.turn = null;
    }
    const finished = turn.reply.finish(turn.ending ? 'aborted' : outcome);
    const error = problem ?? finished.error;
    const endedEarly = turn.ending ?? (error ? 'error' : outcome === 'aborted' ? 'stopped' : undefined);
    const text = finished.text || (endedEarly ? '' : 'Done.');
    this.messages.push({
      role: 'assistant',
      text,
      ...(editedFiles.length ? { editedFiles } : {}),
      ...(endedEarly ? { endedEarly } : {}),
    });
    this.lastReply = text;
    // `problem` is the host's own wording; the turn's failure is the backend's.
    this.lastError = problem ?? (error ? plainError(error) : null);
    this.shown = shownForTurn(turn.id, text, [...editedFiles, ...this.editsToldIn(turn, endedEarly !== undefined && !text)]);
    try {
      this.saveConversation();
      // The backend also streams its raw failure as reply text: log what was said instead.
      const said = error && /^error:/i.test(text) ? '' : text;
      const logged = said || this.lastError || (endedEarly === 'stopped' ? 'Stopped.' : '');
      if (logged || this.shown.length) {
        this.addLog({ who: 'assistant', text: logged, turnId: turn.id, project: turn.project, shown: this.shown });
      }
    } catch (err) {
      console.error('[Assistant] Failed to save the reply:', err);
    }
    this.memory.turnEnded(!endedEarly);
    this.pushNow();
  }

  /** What the agents this turn told of have changed. `nothingSaid`: it told of none after all. */
  private editsToldIn(turn: AssistantTurn, nothingSaid: boolean): TurnEditedFile[] {
    if (nothingSaid) {
      this.agents.putBackReported(turn.tellsOf);
      return [];
    }
    try {
      return this.agents.editsToldIn(turn.id, turn.project?.id ?? null, turn.tellsOf);
    } catch (err) {
      console.error('[Assistant] Failed to keep the agents’ changes:', err);
      return [];
    }
  }

  /** Start the turn that hands waiting reports and messages to the model, unless one is running. */
  private runSubagentResults(): void {
    if (!this.waitingResults) {
      return;
    }
    void this.enqueue(async () => {
      if (!this.turn) {
        await within(this.lastRun, DRAIN_TIMEOUT_MS);
      }
      if (this.turn || !this.waitingResults || this.backendProblem()) {
        // A running turn comes back here when it ends.
        return;
      }
      const names = [...this.waitingResults];
      this.waitingResults = null;
      this.refreshProjects();
      // The reports are about the project they were asked for in, even if the user has moved on.
      const asked = getAssistantSetting(SETTING_TURN_PROJECT);
      const project = asked === '' ? null : (this.workspaces.find((w) => w.id === asked) ?? this.project);
      const id = randomUUID();
      const text = `Reports and messages from agents${names.length ? `: ${names.join(', ')}` : ''}`;
      this.messages.push({ role: 'user', id, text, subagentResults: names });
      this.saveConversation();
      this.begin({ id, text, project, spoken: this.lastSpoken, subagentResults: true });
    }).catch((err) => console.error('[Assistant] Sub-agent results turn failed:', err));
  }

  // --- What happens elsewhere ---

  private onConversationEvent(conversationId: string, channel: string, args: readonly unknown[]): void {
    if (conversationId === ASSISTANT_CONVERSATION_ID) {
      const aboutAgent = this.agents.handle(channel, args);
      if (aboutAgent) {
        this.schedulePush();
      }
      if (aboutAgent && channel !== 'message-accept-command' && channel !== 'message-delete-confirm') {
        return;
      }
    }
    switch (channel) {
      case 'subagent-started': {
        const { meta } = args[0] as SubagentStartedEvent;
        this.subagents.set(meta.id, { name: meta.title, parentId: conversationId, turnId: meta.parentTurnId ?? '' });
        this.schedulePush();
        return;
      }
      case 'message-accept-command':
      case 'message-delete-confirm': {
        const payload = args[1] as WaitingCard['payload'] & { subagent?: { conversationId: string } };
        if (payload.subagent) {
          noteSubagentCard(conversationId, payload.subagent.conversationId, { channel, payload });
          this.schedulePush();
        }
        return;
      }
      case 'message-done':
        this.onOtherDone(conversationId, args[0] as string, args[1] as SubagentOutcome);
        return;
    }
  }

  /** A turn that is not the assistant's ended: a sub-agent's, or another conversation's (`owner` itself). */
  private onOtherDone(owner: string, conversationId: string, outcome: SubagentOutcome): void {
    const how = outcome === 'completed' ? 'finished' : outcome === 'aborted' ? 'was stopped' : 'failed';
    const subagent = this.subagents.get(conversationId);
    if (subagent) {
      this.subagents.delete(conversationId);
      forgetCardsOfSubagent(conversationId);
      if (subagent.parentId === ASSISTANT_CONVERSATION_ID) {
        this.addLog({ who: 'work', text: `Sub-agent "${subagent.name}" ${how}.`, turnId: subagent.turnId, project: null });
      }
    } else if (conversationId === owner && getMainWindowPresence() !== 'open') {
      const meta = getConversationMetaById(conversationId);
      const project = this.workspaces.find((w) => w.id === meta?.workspaceId) ?? null;
      this.addLog({ who: 'work', text: `"${meta?.title ?? 'A conversation'}" ${how}.`, turnId: '', project });
    }
    this.schedulePush();
  }

  // --- State ---

  private restore(): void {
    const stored = getConversationById(ASSISTANT_CONVERSATION_ID);
    if (stored) {
      this.messages = stored.messages;
      this.createdAt = stored.createdAt;
    }
    this.lastYou = lastAssistantLogEntry('you')?.text ?? '';
    const last = lastAssistantLogEntry('assistant');
    if (last) {
      this.lastTurnId = last.turnId;
      this.lastReply = last.text;
      this.shown = last.shown ?? [];
    }
    const unanswered = this.messages[this.messages.length - 1];
    if (unanswered?.role === 'user') {
      // The app went away in the middle of the turn, without a chance to save its reply.
      this.messages.push({ role: 'assistant', text: '', endedEarly: 'error' });
      this.saveConversation();
      this.lastTurnId = unanswered.id ?? null;
      this.lastReply = '';
      this.shown = [];
      this.lastError = 'ValkAde closed before this reply was finished.';
    }
  }

  private saveConversation(): void {
    upsertConversation({
      id: ASSISTANT_CONVERSATION_ID,
      title: 'Assistant',
      createdAt: this.createdAt,
      updatedAt: new Date().toISOString(),
      messages: this.messages,
      // Never its project: removing a project deletes the conversations stored under it.
      workspaceId: null,
      themeId: '',
      customTitle: true,
    });
  }

  private addLog(entry: {
    id?: string;
    who: AssistantLogEntry['who'];
    text: string;
    turnId: string;
    project: AssistantProject | null;
    shown?: AssistantShown[];
  }): void {
    const { project, shown, ...rest } = entry;
    const logged: AssistantLogEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      ...rest,
      ...(project ? { projectName: project.name } : {}),
      ...(shown?.length ? { shown } : {}),
    };
    appendAssistantLog(logged);
    this.sendToWindow(ASSISTANT_LOG_ENTRY_CHANNEL, logged);
  }

  private refreshProjects(): void {
    try {
      const config = loadConfigSync();
      this.workspaces = config.workspaces;
      this.project = resolveProject(config, getAssistantSetting(SETTING_PROJECT));
    } catch (err) {
      console.error('[Assistant] Failed to read the projects:', err);
    }
  }

  private phase(ownQuestion: boolean, anyQuestion: boolean): AssistantPhase {
    if (ownQuestion) {
      return 'waiting';
    }
    if (this.turn) {
      return this.turn.reply.replying ? 'replying' : 'thinking';
    }
    if (anyQuestion) {
      return 'waiting';
    }
    const state = getSidecarStartupState();
    return state === 'starting' ? 'starting' : state === 'failed' ? 'offline' : 'idle';
  }

  private snapshot(): AssistantSnapshot {
    const named = (w: Workspace): AssistantProject => ({ id: w.id, name: w.name });
    const presence = getMainWindowPresence();
    const approvals = waitingApprovals(presence);
    const { agents, exchanges } = this.agents.list();
    const phase = this.phase(
      // An agent that asks does not keep the assistant from going on.
      approvals.some(
        (a) => a.conversationId === ASSISTANT_CONVERSATION_ID && !('subagent' in a.payload && a.payload.subagent),
      ),
      approvals.length > 0,
    );
    return {
      revision: ++this.revision,
      phase,
      activity: phase === 'thinking' && this.turn ? this.turn.reply.activity : '',
      turnId: this.lastTurnId,
      lastYou: this.lastYou,
      reply: this.turn ? this.turn.reply.reply : this.lastReply,
      error: this.lastError,
      shown: this.shown,
      project: this.project ? named(this.project) : null,
      projects: this.workspaces.map(named),
      approval: approvals[0] ? this.withProject(approvals[0], agents) : null,
      approvalCount: approvals.length,
      autoRun: this.autoRun(),
      agents,
      exchanges,
      otherAgents: activeChatStreamCount(ASSISTANT_CONVERSATION_ID) + runningSubagentCount(ASSISTANT_CONVERSATION_ID),
      mainWindow: presence,
    };
  }

  /** An agent need not work in the assistant's project, and what it asks for happens where it works. */
  private withProject(approval: AssistantApproval, agents: readonly AssistantAgent[]): AssistantApproval {
    const askedBy = approval.kind === 'command' || approval.kind === 'delete' ? approval.payload.subagent : undefined;
    const project = agents.find((agent) => agent.id === askedBy?.conversationId)?.project;
    return project ? { ...approval, fromProject: project.name } : approval;
  }

  private sendToWindow(channel: string, payload: unknown): void {
    const win = mainState.assistantWindow;
    if (!win || win.isDestroyed()) {
      return;
    }
    try {
      win.webContents.send(channel, payload);
    } catch {
      // The window can go away between the check and the send.
    }
  }

  private schedulePush(): void {
    this.pushTimer ??= setTimeout(() => this.pushNow(), PUSH_INTERVAL_MS);
  }

  private pushNow(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    if (mainState.assistantWindow) {
      this.sendToWindow(ASSISTANT_CHANGED_CHANNEL, this.snapshot());
    }
  }
}
