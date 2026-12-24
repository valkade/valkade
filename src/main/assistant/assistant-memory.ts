import { randomUUID } from 'crypto';
import {
  findLlmModelLocation,
  type AssistantLogEntry,
  type AssistantMemories,
  type AssistantProject,
  type AssistantResult,
  type LlmProviderConfig,
} from '../../shared';
import { loadConfigSync } from '../config/load-save';
import { getAssistantSetting, listAssistantLog, redactAssistantLog, setAssistantSetting } from '../conversations-db';
import { sidecarId } from '../engine-handoff';
import { activeChatStreamCount, onChatStreamStateChange } from '../ipc/handlers/chat-stream-state';
import { runningSubagentCount } from '../ipc/handlers/subagent-events';
import { pythonControlFetch, pythonLongFetch } from '../python/http-client';
import { getSidecarStartupState, onSidecarStartupStateChange } from '../python/sidecar-status';
import { askClaudeOnce, type ClaudeQuestion } from './claude-one-shot';

/** 'off' once the user turned memory off; on otherwise. */
const SETTING_MEMORY = 'memory';
/** JSON list of the turns no pass has gone through yet: what makes a quit lose nothing. */
const SETTING_PENDING = 'memory-pending';

/** The conversation waits for this answer, so it is short; the turn goes on without memories after it. */
const NOTE_TIMEOUT_MS = 400;
/** How long nothing was said before a pass. A local model also has to give up the slot its conversation is cached in. */
const QUIET_MS = 45_000;
const QUIET_LOCAL_MS = 180_000;
/** Notes stay in the history, but a long one gets summarized: say the whole list again now and then. */
const TURNS_PER_LIST = 25;

const PASS_MAX_TURNS = 12;
const PASS_MAX_CHARS = 24_000;
/** Turns kept waiting when no pass can run for a long time. */
const PENDING_MAX = 200;
/** A model that cannot answer in the form asked for gets this many tries with the same turns. */
const MAX_BAD_ANSWERS = 3;
const LOG_PAGE = 200;

/** Sources that may answer one request at a time. */
const LOCAL_PROVIDERS: ReadonlySet<LlmProviderConfig['provider']> = new Set(['lmstudio', 'llamacpp', 'openai-compatible']);

const FAILED: AssistantResult = { ok: false, error: 'The memory could not be reached. Try again.' };

export interface MemoryTurn {
  id: string;
  /** What the user said; empty for a turn they did not start. */
  said: string;
  project: AssistantProject | null;
}

interface PendingTurn {
  turnId: string;
  project: AssistantProject | null;
}

interface Exchange {
  turn_id: string;
  user: string;
  assistant: string;
  at: string;
  project: AssistantProject | Record<string, never>;
}

interface MemoryEvent {
  kind: 'added' | 'replaced' | 'removed';
  id: string;
  text: string;
  turn_id: string;
  project_id: string;
}

interface StoredMemory {
  id: string;
  text: string;
  project_id: string;
  project_name: string;
  turn_id: string;
  at: string;
}

export interface AssistantMemoryHost {
  /** A turn of the assistant is running. */
  busy(): boolean;
  logWork(entry: { id: string; text: string; turnId: string; projectId: string }): void;
  /** An entry of the timeline reads differently now. */
  entryChanged(entry: AssistantLogEntry): void;
}

type PassResult = 'done' | 'cancelled' | 'bad-answer';

function warn(what: string, err: unknown): void {
  console.warn(`[Assistant] Memory: ${what}:`, err instanceof Error ? err.message : err);
}

/**
 * The assistant's memory, seen from main. Python keeps the memories (`valkade_backend/memory`); this gives
 * each turn the ones that matter, goes through what was said once it is quiet, and shows in the timeline
 * what was saved. Nothing here may delay or fail a turn.
 */
export class AssistantMemory {
  /** What the notes in the model's present context told it: memory id to the time it last changed. */
  private known: Record<string, string> = {};
  /** The same with the running turn's note, which counts once that turn is through. */
  private knownAfterTurn: Record<string, string> = {};
  /** The process and model that hold that context. */
  private context = '';
  private turnsSinceList = 0;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private pass: { abort: AbortController; local: boolean } | null = null;
  private badAnswers = 0;
  private warmedIn: number | string | null = null;

  constructor(private readonly host: AssistantMemoryHost) {}

  /** Returns how to stop. */
  start(): () => void {
    const stops = [
      onSidecarStartupStateChange(() => this.schedulePass()),
      onChatStreamStateChange(() => {
        if (this.pass?.local && activeChatStreamCount() > 0) {
          this.pass.abort.abort();
        }
      }),
    ];
    this.schedulePass();
    return () => {
      stops.forEach((stop) => stop());
      this.stopPass();
    };
  }

  isOn(): boolean {
    return getAssistantSetting(SETTING_MEMORY) !== 'off';
  }

  /** The assistant is in sight: have the memories loaded by the first turn. */
  warm(): void {
    const sidecar = sidecarId();
    if (this.warmedIn === sidecar || !this.isOn() || getSidecarStartupState() !== 'ready') {
      return;
    }
    this.warmedIn = sidecar;
    this.post('/memory/warm', {}).catch((err) => warn('could not load it early', err));
  }

  // --- A turn ---

  turnStarted(turn: MemoryTurn): void {
    if (this.pass?.local) {
      this.pass.abort.abort();
    }
    try {
      if (turn.said && this.isOn()) {
        this.savePending([...this.pending(), { turnId: turn.id, project: turn.project }].slice(-PENDING_MAX));
      }
    } catch (err) {
      warn('could not note this turn for later', err);
    }
  }

  /** What the model should know for this turn; empty when it knows already, or when finding out took too long. */
  async noteFor(turn: MemoryTurn, provider: LlmProviderConfig | undefined): Promise<string> {
    const context = `${sidecarId()} ${provider?.id ?? ''}`;
    // Claude Code is given its notes anew with every turn; the others keep them in the conversation.
    if (context !== this.context || this.turnsSinceList >= TURNS_PER_LIST || provider?.provider === 'claude-cli') {
      this.known = {};
    }
    this.context = context;
    this.knownAfterTurn = this.known;
    try {
      const { note, known } = await this.post<{ note: string; known: Record<string, string> }>(
        '/memory/turn',
        {
          enabled: this.isOn(),
          turn_id: turn.id,
          text: turn.said,
          project: turn.project ?? {},
          known: this.known,
        },
        AbortSignal.timeout(NOTE_TIMEOUT_MS),
      );
      if (typeof note !== 'string' || !known) {
        return '';
      }
      this.knownAfterTurn = known;
      this.turnsSinceList = Object.keys(this.known).length === 0 ? 0 : this.turnsSinceList + 1;
      return note;
    } catch (err) {
      warn('this turn goes on without it', err);
      return '';
    }
  }

  /** `completed`: the turn came to its end, so its note is in the model's context now. */
  turnEnded(completed: boolean): void {
    this.known = completed ? this.knownAfterTurn : {};
    void this.showChanges();
    this.schedulePass();
  }

  // --- The pass over what was said ---

  private pending(): PendingTurn[] {
    try {
      const list = JSON.parse(getAssistantSetting(SETTING_PENDING) ?? '[]') as unknown;
      return Array.isArray(list) ? (list as PendingTurn[]) : [];
    } catch {
      return [];
    }
  }

  private savePending(list: readonly PendingTurn[]): void {
    setAssistantSetting(SETTING_PENDING, JSON.stringify(list));
  }

  private activeProvider(): LlmProviderConfig | undefined {
    try {
      const config = loadConfigSync();
      return findLlmModelLocation(config.llmProviders, config.activeLlmModelId)?.provider;
    } catch {
      return undefined;
    }
  }

  /** Turns not gone through yet stay on the list for the next time. */
  stopPass(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pass?.abort.abort();
  }

  /** (Re)start the wait for quiet, if something waits. */
  private schedulePass(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      if (!this.isOn() || this.pending().length === 0) {
        return;
      }
    } catch (err) {
      warn('could not read what waits', err);
      return;
    }
    const local = LOCAL_PROVIDERS.has(this.activeProvider()?.provider ?? 'openai');
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.runPass().catch((err) => warn('could not go through the last conversation', err));
      },
      local ? QUIET_LOCAL_MS : QUIET_MS,
    );
  }

  private async runPass(): Promise<void> {
    if (this.pass || !this.isOn()) {
      return;
    }
    const provider = this.activeProvider();
    const local = LOCAL_PROVIDERS.has(provider?.provider ?? 'openai');
    const occupied = local && (activeChatStreamCount() > 0 || runningSubagentCount() > 0);
    if (this.host.busy() || occupied || getSidecarStartupState() !== 'ready') {
      this.schedulePass();
      return;
    }
    const { turnIds, exchanges } = this.nextExchanges();
    if (exchanges.length === 0) {
      this.drop(turnIds);
      return;
    }
    const abort = new AbortController();
    this.pass = { abort, local };
    let more = false;
    try {
      const result =
        provider?.provider === 'claude-cli'
          ? await this.askClaude(exchanges, provider, abort.signal)
          : (await this.post<{ status: PassResult }>('/memory/process', { exchanges }, abort.signal)).status;
      this.badAnswers = result === 'bad-answer' ? this.badAnswers + 1 : 0;
      if (result === 'done' || this.badAnswers >= MAX_BAD_ANSWERS) {
        this.badAnswers = 0;
        this.drop(turnIds);
        more = true;
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        // They wait for the next quiet moment, or the next start.
        warn('could not go through the last conversation', err);
      }
    } finally {
      this.pass = null;
    }
    await this.showChanges();
    if (more || abort.signal.aborted) {
      this.schedulePass();
    }
  }

  /** The oldest waiting turns that fit in one question, with what was said in them, from the timeline's log. */
  private nextExchanges(): { turnIds: string[]; exchanges: Exchange[] } {
    const wanted = this.pending();
    const byTurn = new Map(wanted.map((p) => [p.turnId, [] as AssistantLogEntry[]]));
    let missing = wanted.length;
    let before: string | undefined;
    while (missing > 0) {
      const page = listAssistantLog(LOG_PAGE, before);
      for (const entry of [...page].reverse()) {
        const entries = byTurn.get(entry.turnId);
        if (entries && entry.who !== 'work') {
          entries.unshift(entry);
          missing -= entry.who === 'you' ? 1 : 0;
        }
      }
      if (page.length < LOG_PAGE) {
        break;
      }
      before = page[0]!.id;
    }

    const turnIds: string[] = [];
    const exchanges: Exchange[] = [];
    let chars = 0;
    for (const { turnId, project } of wanted) {
      const entries = byTurn.get(turnId) ?? [];
      const text = (who: AssistantLogEntry['who']): string =>
        entries.filter((e) => e.who === who).map((e) => e.text).join('\n');
      const said = text('you');
      chars += said.length + text('assistant').length;
      if (exchanges.length > 0 && (exchanges.length >= PASS_MAX_TURNS || chars > PASS_MAX_CHARS)) {
        break;
      }
      turnIds.push(turnId);
      if (said) {
        exchanges.push({
          turn_id: turnId,
          user: said,
          assistant: text('assistant'),
          at: entries[0]!.at,
          project: project ?? {},
        });
      }
    }
    return { turnIds, exchanges };
  }

  /** The Claude subscription has no model in Python: ask here, and let Python check and keep the answer. */
  private async askClaude(exchanges: Exchange[], provider: LlmProviderConfig, signal: AbortSignal): Promise<PassResult> {
    const asked = await this.post<{ status: 'ask' | 'done'; memory_ids: string[] } & ClaudeQuestion>(
      '/memory/prompt',
      { exchanges },
      signal,
    );
    if (asked.status === 'done') {
      return 'done';
    }
    const answer = await askClaudeOnce(asked, provider, signal);
    const body = { exchanges, memory_ids: asked.memory_ids, answer };
    return (await this.post<{ status: PassResult }>('/memory/apply', body, signal)).status;
  }

  private drop(turnIds: readonly string[]): void {
    const gone = new Set(turnIds);
    this.savePending(this.pending().filter((p) => !gone.has(p.turnId)));
  }

  /** Put what was saved, in a turn or a pass, in the timeline. */
  private async showChanges(): Promise<void> {
    try {
      if (!this.isOn()) {
        return;
      }
      const { events } = await this.post<{ events?: MemoryEvent[] }>('/memory/events/drain', {});
      for (const event of events ?? []) {
        if (event.kind === 'removed') {
          this.redact(event.id);
        }
        const text =
          event.kind === 'removed'
            ? 'Forgot something I had remembered.'
            : `${event.kind === 'added' ? 'Remembered' : 'Updated what I remember'}: ${event.text}`;
        this.host.logWork({
          id: `${this.entryPrefix(event.id)}${randomUUID()}`,
          text,
          turnId: event.turn_id,
          projectId: event.project_id,
        });
      }
    } catch (err) {
      warn('could not fetch what changed', err);
    }
  }

  private entryPrefix(memoryId: string): string {
    return `memory:${memoryId}:`;
  }

  /** The timeline said what was remembered; it does not go on saying what the user deleted or corrected. */
  private redact(memoryId: string, text = 'Remembered something you have since deleted.'): void {
    for (const entry of redactAssistantLog(this.entryPrefix(memoryId), text)) {
      this.host.entryChanged(entry);
    }
  }

  // --- The Memory view ---

  async list(): Promise<AssistantMemories> {
    try {
      const { memories } = await this.request<{ memories: StoredMemory[] }>('/memory');
      const names = new Map(loadConfigSync().workspaces.map((w) => [w.id, w.name]));
      return {
        ok: true,
        on: this.isOn(),
        items: memories.map((m) => ({
          id: m.id,
          text: m.text,
          project: m.project_id ? { id: m.project_id, name: names.get(m.project_id) ?? m.project_name } : null,
          at: m.at,
          turnId: m.turn_id,
        })),
      };
    } catch (err) {
      warn('could not list it', err);
      return { ok: false, error: 'The memory didn’t open. Close it and try again.' };
    }
  }

  async edit(id: string, text: string): Promise<AssistantResult> {
    try {
      const res = await pythonControlFetch(`/memory/${encodeURIComponent(id)}/edit`, jsonPost({ text }));
      if (res.ok) {
        this.redact(id, `Remembered: ${text}`);
        return { ok: true };
      }
      const { detail } = (await res.json()) as { detail?: unknown };
      return typeof detail === 'string' && res.status < 500 ? { ok: false, error: detail } : FAILED;
    } catch (err) {
      warn('could not change one', err);
      return FAILED;
    }
  }

  async remove(id: string): Promise<AssistantResult> {
    try {
      await this.request(`/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
      this.redact(id);
      return { ok: true };
    } catch (err) {
      warn('could not delete one', err);
      return FAILED;
    }
  }

  /** Off: nothing is saved, used or gone through anymore. What is stored stays until it is deleted. */
  setOn(on: boolean): AssistantResult {
    setAssistantSetting(SETTING_MEMORY, on ? 'on' : 'off');
    this.known = {};
    if (!on) {
      this.savePending([]);
      this.stopPass();
    }
    return { ok: true };
  }

  // --- Python ---

  private async request<T>(route: string, init?: RequestInit): Promise<T> {
    // A pass waits for a whole model answer, which the control calls' time limit would cut off.
    const fetch = route === '/memory/process' ? pythonLongFetch : pythonControlFetch;
    const res = await fetch(route, init);
    if (!res.ok) {
      throw new Error(`${route} returned ${res.status}`);
    }
    return (await res.json()) as T;
  }

  private post<T>(route: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return this.request<T>(route, { ...jsonPost(body), ...(signal ? { signal } : {}) });
  }
}

function jsonPost(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
