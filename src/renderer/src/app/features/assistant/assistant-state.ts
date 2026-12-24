import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type {
  AssistantApproval,
  AssistantApprovalAnswer,
  AssistantLogEntry,
  AssistantResult,
  AssistantShown,
  AssistantSnapshot,
} from '@shared/types/assistant';
import { ElectronService } from '../../core/electron.service';
import { AssistantVoiceService } from './assistant-voice.service';
import { activeAgents, agentNews } from './assistant-agents';
import { lineFor, turnRunning } from './assistant-line';
import { plainText, quoted } from './assistant-text';

/** What the user has open. A question from an agent, or from closing the app, goes in front of it. */
export type OpenedView = 'none' | 'shown' | 'text' | 'timeline' | 'projects' | 'memory' | 'agents';

export type StageView =
  | { kind: 'shown'; item: AssistantShown; other: AssistantShown | null }
  | { kind: 'text'; text: string; markdown: boolean }
  | { kind: 'timeline' }
  | { kind: 'projects' }
  | { kind: 'memory' }
  | { kind: 'agents' }
  | { kind: 'agent'; id: string }
  | { kind: 'approval'; approval: AssistantApproval }
  | { kind: 'closing'; runningAgents: number };

/** How long what the user said stays on the line while the assistant gets going. */
export const JUST_SAID_MS = 2600;
const LOG_PAGE = 60;
/** Long enough to be read out. */
const NEWS_MS = 5000;
const FAILED = 'That didn’t go through. Try again.';

/** Changes come before the reply that describes them. */
export function inShowingOrder(items: readonly AssistantShown[]): AssistantShown[] {
  return [...items.filter((i) => i.kind === 'edits'), ...items.filter((i) => i.kind !== 'edits')];
}

function idsOf(items: readonly AssistantShown[]): string {
  return items.map((i) => i.id).join('\n');
}

/**
 * Everything the assistant window decides: what the line says, what the component has open, what is
 * shelved, and where the timeline stands. The template only draws it.
 */
@Injectable()
export class AssistantState {
  private readonly electron = inject(ElectronService);
  private readonly voice = inject(AssistantVoiceService);

  readonly snapshot = signal<AssistantSnapshot | null>(null);
  readonly opened = signal<OpenedView>('none');
  /** What the last turn left to show, or what the timeline brought back; shelved unless open. */
  private readonly items = signal<AssistantShown[]>([]);
  private readonly itemIndex = signal(0);
  private readonly justSaid = signal<string | null>(null);
  private readonly actionProblem = signal<string | null>(null);
  /** A microphone problem the user has moved on from. */
  private readonly seenVoiceProblem = signal<string | null>(null);
  /** Words opened in full; null shows the reply itself, still growing while it streams. */
  private readonly textSource = signal<string | null>(null);
  private readonly answered = signal<string | null>(null);
  readonly answering = signal(false);
  readonly answerProblem = signal<string | null>(null);
  readonly closing = signal<{ runningAgents: number } | null>(null);

  readonly typing = signal(false);
  readonly draft = signal('');

  readonly entries = signal<AssistantLogEntry[]>([]);
  readonly hasOlder = signal(true);
  readonly logLoading = signal(false);
  readonly logLoaded = signal(false);
  readonly logProblem = signal(false);
  private readonly selectedId = signal<string | null>(null);

  /** The agent opened up from the list; null shows them all. */
  readonly agentId = signal<string | null>(null);
  /** Agents asked to stop that have not ended yet. */
  readonly stopping = signal<ReadonlySet<string>>(new Set());
  /** An agent that started or ended just now, for screen readers. */
  readonly news = signal<readonly { id: number; text: string }[]>([]);

  private newsTimer: ReturnType<typeof setTimeout> | null = null;
  private justSaidTimer: ReturnType<typeof setTimeout> | null = null;
  private shownKey: string | null = null;
  /** The turn seen running in this window. */
  private liveTurn: string | null = null;
  /** Turn whose reply is being read out. */
  private spokenTurn: string | null = null;
  private silencedTurn: string | null = null;

  constructor() {
    this.voice.onUtterance = (text) => void this.send(text, true);
    this.voice.onInterrupt = () => this.interrupt();
    this.electron.voiceClaimedElsewhere$.pipe(takeUntilDestroyed()).subscribe(() => this.voice.stop());
    inject(DestroyRef).onDestroy(() => {
      this.voice.onUtterance = null;
      this.voice.onInterrupt = null;
      this.voice.stop();
      this.clearJustSaid();
      if (this.newsTimer) clearTimeout(this.newsTimer);
    });
  }

  readonly running = computed(() => turnRunning(this.snapshot()));

  readonly micOn = computed(() => this.voice.state() !== 'off');

  readonly approval = computed(() => {
    const approval = this.snapshot()?.approval ?? null;
    return approval && approval.requestId !== this.answered() ? approval : null;
  });

  /** Questions waiting behind the one on screen. */
  private readonly moreApprovals = computed(() => Math.max(0, (this.snapshot()?.approvalCount ?? 0) - 1));

  readonly selected = computed(() => {
    const entries = this.entries();
    return entries.find((e) => e.id === this.selectedId()) ?? entries.at(-1) ?? null;
  });

  readonly view = computed<StageView | null>(() => {
    const closing = this.closing();
    if (closing) return { kind: 'closing', runningAgents: closing.runningAgents };
    const approval = this.approval();
    if (approval) return { kind: 'approval', approval };
    switch (this.opened()) {
      case 'none':
        return null;
      case 'timeline':
        return { kind: 'timeline' };
      case 'projects':
        return { kind: 'projects' };
      case 'memory':
        return { kind: 'memory' };
      case 'agents': {
        const id = this.agentId();
        return id === null ? { kind: 'agents' } : { kind: 'agent', id };
      }
      case 'text':
        return this.textSource() === null
          ? { kind: 'text', text: this.snapshot()?.reply ?? '', markdown: true }
          : { kind: 'text', text: this.textSource() ?? '', markdown: false };
      case 'shown': {
        const item = this.items()[this.itemIndex()];
        return item ? { kind: 'shown', item, other: this.items()[1 - this.itemIndex()] ?? null } : null;
      }
    }
  });

  /** Changes with every memory the assistant saved or forgot (main names those moments `memory:…`). */
  readonly memoryVersion = computed(() => this.entries().findLast((e) => e.id.startsWith('memory:'))?.id ?? '');

  readonly activeCount = computed(() => activeAgents(this.snapshot()?.agents ?? []).length);

  /** The question the component is asking, if any. */
  readonly asking = computed(() => this.closing() !== null || this.approval() !== null);

  /** Label of the edge under the component; null when nothing is tucked away. */
  readonly shelf = computed(() => {
    if (this.view()) return null;
    const item = this.items()[this.itemIndex()];
    return item ? item.title.trim() || (item.kind === 'edits' ? 'Changes' : 'Reply') : null;
  });

  private readonly problem = computed(() => {
    const voice = this.voice.problem();
    return this.actionProblem() ?? (voice && voice !== this.seenVoiceProblem() ? voice : null);
  });

  /** Turn that was the latest when the mic was turned on. */
  private readonly micSince = signal<string | null>(null);

  readonly line = computed(() =>
    lineFor({
      snapshot: this.snapshot(),
      justSaid: this.justSaid(),
      problem: this.problem(),
      voice: this.voice.state(),
      replyBeforeMic: this.micSince() === (this.snapshot()?.turnId ?? null),
      timelineOpen: this.opened() === 'timeline',
      moment: this.selected(),
      asking: this.asking(),
      moreQuestions: this.closing() ? 0 : this.moreApprovals(),
      firstTime: this.logLoaded() && this.entries().length === 0,
      now: new Date(),
    }),
  );

  /** The line is one part of a finished reply, and the rest is not on the shelf. */
  readonly hasMoreToSay = computed(() => {
    const line = this.line();
    const s = this.snapshot();
    if (!line.fromReply || s?.phase !== 'idle' || this.items().length > 0) return false;
    return plainText(s.reply).length > line.text.length;
  });

  /** The project shows only while nothing else is going on. */
  readonly projectLabel = computed(() => {
    const s = this.snapshot();
    if (!s || s.phase !== 'idle' || this.view() || s.projects.length === 0 || this.justSaid()) return null;
    if (this.voice.state() === 'hearing' || this.voice.state() === 'transcribing') return null;
    return s.project?.name ?? 'Choose a project';
  });

  /* ---- Pushes from main ------------------------------------------------- */

  applySnapshot(next: AssistantSnapshot | null): void {
    if (!next) return;
    const prev = this.snapshot();
    if (prev && next.revision < prev.revision) return;
    this.snapshot.set(next);
    this.takeAgents(prev, next);

    const running = turnRunning(next);
    if (running) {
      // A turn that starts by itself (sub-agents reporting back) leaves what the user is reading alone.
      const readingReply = this.opened() === 'text' && this.textSource() === null;
      if (readingReply && prev && prev.turnId !== next.turnId) this.shelve();
      this.liveTurn = next.turnId;
    } else {
      this.takeShown(next);
    }
    if (next.phase === 'replying' && next.reply.trim()) this.clearJustSaid();
    this.readOut(next, running);
  }

  private takeAgents(prev: AssistantSnapshot | null, next: AssistantSnapshot): void {
    const active = new Set(activeAgents(next.agents).map((a) => a.id));
    this.stopping.update((ids) => new Set([...ids].filter((id) => active.has(id))));
    // Agents that were there before this window opened are no news.
    const text = prev ? agentNews(prev.agents, next.agents) : '';
    if (!text) return;
    if (this.newsTimer) clearTimeout(this.newsTimer);
    // Added to what is still being read out, so nothing is said twice and nothing is cut off.
    this.news.update((said) => [...said, { id: next.revision, text }]);
    this.newsTimer = setTimeout(() => this.news.set([]), NEWS_MS);
  }

  /** What a turn left to show opens the component if it ended just now; anything older waits shelved. */
  private takeShown(next: AssistantSnapshot): void {
    const key = idsOf(next.shown);
    if (key === this.shownKey) return;
    this.shownKey = key;
    this.items.set(inShowingOrder(next.shown));
    this.itemIndex.set(0);
    if (next.shown.length === 0) {
      if (this.opened() === 'shown') this.opened.set('none');
      return;
    }
    // A turn the user stopped or talked over left its half reply on the shelf, not in their face.
    const endedJustNow = this.liveTurn !== null && this.liveTurn === next.turnId && next.turnId !== this.silencedTurn;
    const busy = this.typing() || ['timeline', 'projects', 'memory', 'agents'].includes(this.opened());
    if (endedJustNow && !busy) this.opened.set('shown');
  }

  private readOut(s: AssistantSnapshot, running: boolean): void {
    // Also told with the mic off: a reply that began unheard is not read out once the mic comes on.
    if (!s.turnId || s.turnId === this.silencedTurn) return;
    if (running) {
      this.spokenTurn = s.turnId;
      this.voice.followReply(s.turnId, s.reply, false);
    } else if ((s.phase !== 'waiting' || s.approvalCount < 2) && this.spokenTurn === s.turnId) {
      this.spokenTurn = null;
      this.voice.followReply(s.turnId, s.reply, true);
    }
  }

  addEntry(entry: AssistantLogEntry): void {
    this.entries.update((all) => {
      const at = all.findIndex((e) => e.id === entry.id);
      return at < 0 ? [...all, entry] : all.map((e, i) => (i === at ? entry : e));
    });
  }

  /* ---- Talking ---------------------------------------------------------- */

  startTyping(): void {
    this.typing.set(true);
  }

  cancelTyping(): void {
    this.typing.set(false);
    this.draft.set('');
  }

  async sendDraft(): Promise<void> {
    const text = this.draft().trim();
    if (!text) return;
    this.cancelTyping();
    // Nothing the user wrote is lost when it cannot be sent.
    if (!(await this.send(text, false)) && !this.draft()) this.draft.set(text);
  }

  async send(raw: string, spoken: boolean): Promise<boolean> {
    const text = raw.trim();
    if (!text) return false;
    this.shelve();
    this.forgetProblems();
    this.silence();
    this.say(text);
    if (await this.attempt(this.electron.assistantSend(text, { spoken }))) return true;
    this.clearJustSaid();
    return false;
  }

  async stop(): Promise<void> {
    this.silence();
    await this.attempt(this.electron.assistantStop());
  }

  private interrupt(): void {
    const running = this.snapshot()?.phase === 'thinking' || this.snapshot()?.phase === 'replying';
    this.silence();
    if (running) void this.attempt(this.electron.assistantStop());
  }

  /** The user moved on from the turn on screen: nothing more of it is read out or opened. */
  private silence(): void {
    this.silencedTurn = this.snapshot()?.turnId ?? null;
    this.spokenTurn = null;
    this.voice.stopSpeaking();
  }

  toggleMic(): void {
    this.forgetProblems();
    if (this.micOn()) {
      this.voice.stop();
    } else {
      this.seenVoiceProblem.set(null);
      this.micSince.set(this.snapshot()?.turnId ?? null);
      this.electron.claimVoice();
      void this.voice.start();
    }
  }

  private say(text: string): void {
    this.clearJustSaid();
    this.justSaid.set(text);
    this.justSaidTimer = setTimeout(() => this.justSaid.set(null), JUST_SAID_MS);
  }

  private clearJustSaid(): void {
    if (this.justSaidTimer) clearTimeout(this.justSaidTimer);
    this.justSaidTimer = null;
    this.justSaid.set(null);
  }

  private forgetProblems(): void {
    this.actionProblem.set(null);
    this.seenVoiceProblem.set(this.voice.problem());
  }

  /** Runs a request; a failure becomes the line. */
  private async attempt(request: Promise<AssistantResult>): Promise<boolean> {
    try {
      const result = await request;
      if (result.ok) return true;
      this.actionProblem.set(result.error.trim() || FAILED);
    } catch {
      this.actionProblem.set(FAILED);
    }
    return false;
  }

  /* ---- Opening and shelving --------------------------------------------- */

  /** Tuck away whatever is open. Questions stay: they need an answer. */
  shelve(): void {
    this.opened.set('none');
  }

  unshelve(): void {
    if (this.items().length > 0) this.opened.set('shown');
  }

  showOther(): void {
    if (this.items().length > 1) this.itemIndex.update((i) => 1 - i);
  }

  /** Everything behind the line: the whole reply, or all of what was said. */
  openText(): void {
    const line = this.line();
    const said = this.justSaid();
    const isSaid = line.tone === 'you' && said !== null && line.text === quoted(said);
    this.textSource.set(line.fromReply ? null : isSaid ? said : line.text);
    this.opened.set('text');
  }

  toggleProjects(): void {
    this.opened.update((v) => (v === 'projects' ? 'none' : 'projects'));
  }

  openMemory(): void {
    this.opened.set('memory');
  }

  async chooseProject(id: string): Promise<void> {
    this.shelve();
    this.actionProblem.set(null);
    if (id !== this.snapshot()?.project?.id) await this.attempt(this.electron.assistantSetProject(id));
  }

  async toggleAutoRun(): Promise<void> {
    const snapshot = this.snapshot();
    if (!snapshot) return;
    this.actionProblem.set(null);
    await this.attempt(this.electron.assistantSetAutoRun(!snapshot.autoRun));
  }

  openMain(): void {
    this.shelve();
    this.electron.openMainWindow();
  }

  /* ---- Agents ----------------------------------------------------------- */

  toggleAgents(): void {
    if (this.opened() === 'agents') this.shelve();
    else this.openAgents();
  }

  openAgents(): void {
    this.agentId.set(null);
    this.opened.set('agents');
  }

  openAgent(id: string): void {
    this.agentId.set(id);
    this.opened.set('agents');
  }

  async stopAgent(id: string): Promise<void> {
    if (this.stopping().has(id)) return;
    this.actionProblem.set(null);
    this.stopping.update((ids) => new Set([...ids, id]));
    if (await this.attempt(this.electron.assistantAgentStop(id))) return;
    this.stopping.update((ids) => new Set([...ids].filter((other) => other !== id)));
  }

  /* ---- Questions -------------------------------------------------------- */

  async answer(answer: AssistantApprovalAnswer): Promise<void> {
    if (this.answering() || this.answered() === answer.requestId) return;
    this.answering.set(true);
    this.answerProblem.set(null);
    try {
      const result = await this.electron.assistantAnswer(answer);
      if (result.ok) this.answered.set(answer.requestId);
      else this.answerProblem.set(result.error.trim() || FAILED);
    } catch {
      this.answerProblem.set(FAILED);
    } finally {
      this.answering.set(false);
    }
  }

  askToClose(runningAgents: number): void {
    this.closing.set({ runningAgents });
  }

  answerClose(proceed: boolean): void {
    if (!this.closing()) return;
    this.closing.set(null);
    this.electron.answerAppCloseConfirm(proceed);
  }

  /* ---- Timeline --------------------------------------------------------- */

  async toggleTimeline(): Promise<void> {
    if (this.opened() === 'timeline') {
      this.shelve();
      return;
    }
    this.selectedId.set(null);
    this.opened.set('timeline');
    if (!this.logLoaded()) await this.loadLog();
  }

  select(id: string): void {
    // The newest moment is followed as new ones arrive, unless the user picked an older one.
    this.selectedId.set(id === this.entries().at(-1)?.id ? null : id);
  }

  async loadLog(): Promise<void> {
    await this.loadPage(undefined);
  }

  async loadOlder(): Promise<void> {
    const oldest = this.entries()[0];
    if (oldest && this.hasOlder()) await this.loadPage(oldest.id);
  }

  private async loadPage(before: string | undefined): Promise<void> {
    if (this.logLoading()) return;
    this.logLoading.set(true);
    this.logProblem.set(false);
    try {
      const page = await this.electron.assistantLog(LOG_PAGE, before);
      this.entries.update((all) => {
        const known = new Set(all.map((e) => e.id));
        return [...page.filter((e) => !known.has(e.id)), ...all];
      });
      this.hasOlder.set(page.length >= LOG_PAGE);
      this.logLoaded.set(true);
    } catch {
      this.logProblem.set(true);
    } finally {
      this.logLoading.set(false);
    }
  }

  /** Put what a past moment left to show back into the component. */
  bringBack(): void {
    const shown = this.selected()?.shown;
    if (!shown?.length) return;
    this.items.set(inShowingOrder(shown));
    this.itemIndex.set(0);
    this.opened.set('shown');
  }

  /** Escape: the innermost thing first. Returns false when there was nothing to leave. */
  escape(): boolean {
    if (this.typing()) this.cancelTyping();
    else if (this.closing()) this.answerClose(false);
    else if (this.approval()) return false;
    else if (this.opened() === 'agents' && this.agentId() !== null) this.openAgents();
    else if (this.opened() !== 'none') this.shelve();
    else return false;
    return true;
  }
}
