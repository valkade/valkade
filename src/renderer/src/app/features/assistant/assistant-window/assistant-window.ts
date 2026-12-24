import {
  AfterViewInit,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  OnInit,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { AssistantShown } from '@shared/types/assistant';
import { LucideAngularModule } from 'lucide-angular';
import { DiagramViewerService } from '../../../core/diagram-viewer.service';
import { ElectronService } from '../../../core/electron.service';
import { applyAppFontOverrides } from '../../../core/theme/app-font-overrides';
import { DiagramViewerComponent } from '../../../shared/diagram-viewer/diagram-viewer';
import { AgentDetailComponent } from '../agent-detail/agent-detail';
import { AgentsListComponent } from '../agents-list/agents-list';
import { hasEnded, stopWords, workingWords } from '../assistant-agents';
import { AssistantApprovalComponent } from '../assistant-approval/assistant-approval';
import { AssistantEditsComponent } from '../assistant-edits/assistant-edits';
import { AssistantMemoryComponent } from '../assistant-memory/assistant-memory';
import { AssistantReplyComponent } from '../assistant-reply/assistant-reply';
import { AssistantState, type StageView } from '../assistant-state';
import { AssistantTimelineComponent } from '../assistant-timeline/assistant-timeline';
import { AssistantVoiceService } from '../assistant-voice.service';
import { AGENTS_HEIGHT, StrandsWaveComponent, WAVE_HEIGHT } from '../strands-wave/strands-wave';
import { silentLevel } from '../strands-wave/strands-draw';

/** Widest the component gets for each thing it shows; the window's edges come first. */
const WIDTHS = {
  rest: 560,
  talk: 660,
  reply: 860,
  edits: 860,
  text: 760,
  timeline: 860,
  projects: 520,
  memory: 680,
  agents: 680,
  agent: 760,
  approval: 720,
  closing: 560,
} as const;

/** Ground kept free around the component, and under it for the shelved edge. */
const MARGIN = 22;
const SHELF = 34;
const HEADER = 52;
const TIMELINE_HEIGHT = 168;
const STAGE_MAX = 620;
/** An agent at work keeps this much room, or the component would grow with every line it writes. */
const AGENT_AT_WORK = 440;
/** Views that say what they are above what they show. */
const NAMED_VIEWS: readonly string[] = ['projects', 'memory', 'agents', 'agent'];
/** The size change (0.55 s) plus a little, before what was shown is taken away. */
const LEAVE_MS = 600;

function takesText(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input, textarea, select'));
}

/** Keys that begin a message: letters, digits, marks, and the start of a composed character. */
function beginsText(event: KeyboardEvent): boolean {
  if (event.key === 'Dead' || event.key === 'Process') return true;
  if (event.key.length !== 1 || event.key === ' ') return false;
  return event.getModifierState('AltGraph') || !(event.ctrlKey || event.metaKey || event.altKey);
}

/**
 * The assistant window: one rounded component on an empty ground, with one line of speech. It grows
 * to show something and shelves it again. What it shows is decided in {@link AssistantState}.
 */
@Component({
  selector: 'app-assistant',
  imports: [
    LucideAngularModule,
    AgentDetailComponent,
    AgentsListComponent,
    AssistantApprovalComponent,
    AssistantEditsComponent,
    AssistantMemoryComponent,
    AssistantReplyComponent,
    AssistantTimelineComponent,
    DiagramViewerComponent,
    StrandsWaveComponent,
  ],
  providers: [AssistantState],
  templateUrl: './assistant-window.html',
  styleUrl: './assistant-window.css',
  host: {
    'data-theme-group': 'assistant.window',
    '(window:keydown)': 'onKeydown($event)',
    '(window:paste)': 'onPaste($event)',
    '(window:resize)': 'measureWindow()',
  },
})
export class AssistantWindow implements OnInit, AfterViewInit {
  private readonly electron = inject(ElectronService);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly diagramViewer = inject(DiagramViewerService);
  protected readonly voice = inject(AssistantVoiceService);
  protected readonly state = inject(AssistantState);

  private readonly rowRef = viewChild.required<ElementRef<HTMLElement>>('row');
  private readonly fieldRef = viewChild.required<ElementRef<HTMLTextAreaElement>>('field');
  private readonly sayRef = viewChild<ElementRef<HTMLElement>>('say');
  private readonly waveRef = viewChild.required(StrandsWaveComponent);
  private readonly contentRef = viewChild<ElementRef<HTMLElement>>('content');

  private readonly windowSize = signal({ width: window.innerWidth, height: window.innerHeight });
  private readonly rowHeight = signal(84);
  private readonly contentHeight = signal(0);
  protected readonly maximized = signal(false);
  private readonly lineCut = signal(false);

  /** What the stage draws: the open view, and for a moment the one that is being put away. */
  protected readonly stage = signal<StageView | null>(null);
  private leaveTimer: ReturnType<typeof setTimeout> | null = null;

  protected readonly hasHeader = computed(() => {
    const kind = this.stage()?.kind;
    return kind === 'shown' || kind === 'text' || NAMED_VIEWS.includes(kind ?? '');
  });

  protected readonly agents = computed(() => this.state.snapshot()?.agents ?? []);
  protected readonly exchanges = computed(() => this.state.snapshot()?.exchanges ?? []);

  /** The one agent on the stage. */
  private readonly agentOnStage = computed(() => {
    const stage = this.stage();
    return stage?.kind === 'agent' ? this.agents().find((a) => a.id === stage.id) : undefined;
  });

  protected readonly stoppable = computed(() => {
    const agent = this.agentOnStage();
    return agent && !hasEnded(agent) ? agent : null;
  });

  protected readonly heading = computed(() => {
    const stage = this.stage();
    if (stage?.kind === 'shown') return stage.item.title.trim() || this.nameOf(stage.item);
    if (stage?.kind === 'projects') return 'Work in';
    if (stage?.kind === 'memory') return 'What I remember';
    if (stage?.kind === 'agents') return 'My agents';
    if (stage?.kind === 'agent') return this.agentOnStage()?.name ?? 'An agent';
    return 'Everything that was said';
  });

  /** A reply opens with its own heading or first words, so its title is only for screen readers. */
  protected readonly headingShown = computed(() => {
    const stage = this.stage();
    if (NAMED_VIEWS.includes(stage?.kind ?? '')) return true;
    return stage?.kind === 'shown' && stage.item.kind === 'edits';
  });

  /** The other thing the same turn left to show. */
  protected readonly other = computed(() => {
    const stage = this.stage();
    return stage?.kind === 'shown' ? stage.other : null;
  });

  /** Someone is talking, listening or thinking, so the wave is there. */
  protected readonly waving = computed(() => {
    if (this.state.micOn()) return true;
    const phase = this.state.snapshot()?.phase;
    return !this.state.asking() && (phase === 'thinking' || phase === 'replying');
  });

  private readonly wantedWidth = computed(() => {
    const view = this.state.view();
    if (!view) {
      const { state } = this;
      const wide =
        this.waving() ||
        this.agents().length > 0 ||
        state.typing() ||
        state.line().action !== null ||
        state.snapshot()?.autoRun === true;
      return wide ? WIDTHS.talk : WIDTHS.rest;
    }
    return view.kind === 'shown' ? WIDTHS[view.item.kind] : WIDTHS[view.kind];
  });

  protected readonly width = computed(() => Math.min(this.wantedWidth(), this.windowSize().width - 2 * MARGIN));

  /** Agents hang under the wave, so it is there with them also while nobody talks. */
  private readonly peopled = computed(() => this.waveRef().peopled());

  protected readonly waveHeight = computed(() => {
    if (this.state.view()) return this.waving() ? 48 : 0;
    if (this.peopled()) return AGENTS_HEIGHT;
    return this.waving() ? WAVE_HEIGHT : 0;
  });

  private readonly stageMax = computed(() => {
    const free = this.windowSize().height - 2 * MARGIN - SHELF - this.rowHeight() - this.waveHeight();
    return Math.max(120, Math.min(STAGE_MAX, free));
  });

  protected readonly stageHeight = computed(() => {
    const view = this.state.view();
    if (!view) return 0;
    const max = this.stageMax();
    if (view.kind === 'timeline') return Math.min(max, TIMELINE_HEIGHT);
    const least = view.kind === 'agent' && this.stoppable() ? AGENT_AT_WORK : 0;
    return Math.min(max, Math.max(least, this.contentHeight() + (this.hasHeader() ? HEADER : 0)));
  });

  /** Read out by screen readers: whole lines only, not every word of a streaming reply. */
  protected readonly announcement = computed(() => {
    const view = this.state.view();
    if (view?.kind === 'closing') return this.closeQuestion(view.runningAgents);
    if (view?.kind === 'approval') return 'A question needs your answer.';
    const line = this.state.line();
    // Agents that come and go are told by themselves, not as a new count each time.
    if (line.text === workingWords(this.state.activeCount())) return '';
    return this.state.snapshot()?.phase === 'replying' || line.tone === 'you' ? '' : line.text;
  });

  /** "Show all": the line is cut off, or says only part of a reply that is not shelved. */
  protected readonly canExpand = computed(() => {
    if (this.state.asking() || (this.state.view() && this.state.opened() !== 'timeline')) return false;
    return this.lineCut() || this.state.hasMoreToSay();
  });

  protected readonly stopWords = stopWords;
  protected readonly workingWords = workingWords;

  protected readonly micLabel = computed(() => (this.state.micOn() ? 'Turn the mic off' : 'Turn the mic on'));

  protected readonly speaker = (): 'you' | 'assistant' | null => {
    const heard = this.voice.speaker();
    if (heard) return heard;
    const voice = this.voice.state();
    return voice === 'hearing' || voice === 'transcribing' ? 'you' : 'assistant';
  };

  protected readonly level = (): number => {
    if (this.voice.speaker()) return this.voice.level();
    const phase = this.state.snapshot()?.phase;
    const now = performance.now() / 1000;
    // With the mic on the wave shows real sound, so a reply not yet heard only breathes.
    if (phase === 'replying') return silentLevel(this.state.micOn() ? 'thinking' : 'replying', now);
    return silentLevel(phase === 'thinking' ? 'thinking' : 'rest', now);
  };

  constructor() {
    effect(() => {
      const view = this.state.view();
      untracked(() => this.showOnStage(view));
    });
    // The line is cut off when it needs more than its two rows.
    afterRenderEffect(() => {
      this.state.line();
      this.width();
      this.state.snapshot()?.autoRun;
      this.measureLine();
    });
    afterRenderEffect(() => {
      this.stage();
      const content = this.contentRef()?.nativeElement;
      if (content) this.contentHeight.set(content.offsetHeight);
    });
    this.electron.appCloseConfirmRequest$
      .pipe(takeUntilDestroyed())
      .subscribe(({ runningAgents }) => this.state.askToClose(runningAgents));
    this.electron.config$.pipe(takeUntilDestroyed()).subscribe((config) => applyAppFontOverrides(config));
    this.destroyRef.onDestroy(this.electron.onAssistantChanged((snapshot) => this.state.applySnapshot(snapshot)));
    this.destroyRef.onDestroy(this.electron.onAssistantLogEntry((entry) => this.state.addEntry(entry)));
    this.destroyRef.onDestroy(() => {
      if (this.leaveTimer) clearTimeout(this.leaveTimer);
    });
  }

  ngOnInit(): void {
    void this.electron.loadConfig().then((config) => applyAppFontOverrides(config));
    // Subscribed before asking, and older revisions are dropped, so no change falls in between.
    void this.electron.assistantSnapshot().then((snapshot) => this.state.applySnapshot(snapshot));
    void this.state.loadLog();
    this.measureWindow();
  }

  ngAfterViewInit(): void {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      this.rowHeight.set(this.rowRef().nativeElement.offsetHeight);
      // The width glides to its new value, so what fits is only known on the way.
      this.measureLine();
      const content = this.contentRef()?.nativeElement;
      if (content) this.contentHeight.set(content.offsetHeight);
    });
    observer.observe(this.rowRef().nativeElement);
    let watched: Element | null = null;
    effect(
      () => {
        const content = this.contentRef()?.nativeElement ?? null;
        if (watched) observer.unobserve(watched);
        if (content) observer.observe(content);
        watched = content;
      },
      { injector: this.injector },
    );
    this.destroyRef.onDestroy(() => observer.disconnect());
  }

  private measureLine(): void {
    const say = this.sayRef()?.nativeElement;
    this.lineCut.set(!!say && say.scrollHeight > say.clientHeight + 2);
  }

  protected measureWindow(): void {
    this.windowSize.set({ width: window.innerWidth, height: window.innerHeight });
    void this.electron.windowIsMaximized().then((maximized) => this.maximized.set(maximized));
  }

  private showOnStage(view: StageView | null): void {
    if (this.leaveTimer) clearTimeout(this.leaveTimer);
    this.leaveTimer = null;
    if (view || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.stage.set(view);
    } else if (this.stage()) {
      this.leaveTimer = setTimeout(() => this.stage.set(null), LEAVE_MS);
    }
  }

  protected nameOf(item: AssistantShown): string {
    return item.kind === 'edits' ? 'Changes' : 'Reply';
  }

  protected closeQuestion(runningAgents: number): string {
    return runningAgents === 1
      ? 'An agent is still working. Stop it and quit?'
      : `${runningAgents} agents are still working. Stop them and quit?`;
  }

  protected minimize(): void {
    this.electron.windowMinimize();
  }

  protected toggleMaximize(): void {
    this.electron.windowToggleMaximize();
  }

  protected close(): void {
    this.electron.windowClose();
  }

  /* ---- Typing ----------------------------------------------------------- */

  /** The field takes the focus at once, so the key that opened it is typed into it. */
  protected startTyping(): void {
    this.state.startTyping();
    const field = this.fieldRef().nativeElement;
    field.focus({ preventScroll: true });
  }

  protected onFieldInput(event: Event): void {
    this.state.draft.set((event.target as HTMLTextAreaElement).value);
  }

  protected onFieldKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (event.repeat || !this.state.draft().trim()) return;
    void this.state.sendDraft();
    this.fieldRef().nativeElement.blur();
  }

  /** Leaving an empty field closes it; a started message stays, also while another window has focus. */
  protected onFieldBlur(): void {
    if (this.state.typing() && !this.state.draft().trim() && document.hasFocus()) this.state.cancelTyping();
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || this.diagramViewer.active()) return;
    if (event.key === 'Escape') {
      if (event.isComposing) return;
      const typing = this.state.typing();
      const view = this.state.view();
      if (!this.state.escape()) return;
      event.preventDefault();
      if (typing) this.fieldRef().nativeElement.blur();
      else if (view?.kind === 'agent') this.showAgents(view.id);
      else if (view?.kind === 'agents') this.rowRef().nativeElement.querySelector<HTMLElement>('.round--agents')?.focus();
      return;
    }
    // While a question is open, stray keys go nowhere: only its buttons answer it.
    if (this.state.asking() || takesText(event.target) || !beginsText(event)) return;
    this.startTyping();
  }

  protected onPaste(event: ClipboardEvent): void {
    if (this.state.asking() || takesText(event.target)) return;
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (!text) return;
    event.preventDefault();
    this.state.draft.update((draft) => draft + text);
    this.startTyping();
  }

  /* ---- Controls --------------------------------------------------------- */

  protected openProjects(): void {
    this.state.toggleProjects();
    afterNextRender(
      () => {
        const list = this.contentRef()?.nativeElement;
        (list?.querySelector<HTMLElement>('[aria-current="true"]') ?? list?.querySelector('button'))?.focus();
      },
      { injector: this.injector },
    );
  }

  protected toggleAgents(): void {
    this.state.toggleAgents();
    if (this.state.opened() === 'agents') this.focusOnStage((content) => content.querySelector<HTMLElement>('[data-row]'));
  }

  /** The list, at one agent's row. */
  protected showAgents(id: string): void {
    this.state.openAgents();
    this.focusOnStage((content) =>
      [...content.querySelectorAll<HTMLElement>('[data-row]')].find((row) => row.dataset['row'] === id),
    );
  }

  protected backToAgents(): void {
    const stage = this.stage();
    if (stage?.kind === 'agent') this.showAgents(stage.id);
  }

  /** The text itself takes the focus, so the keys that scroll work at once. */
  protected openAgent(id: string): void {
    this.state.openAgent(id);
    this.focusOnStage((content) => content);
  }

  private focusOnStage(find: (content: HTMLElement) => HTMLElement | null | undefined): void {
    afterNextRender(
      () => {
        const content = this.contentRef()?.nativeElement;
        const target = content && find(content);
        if (!content?.parentElement || !target) return;
        target.focus({ preventScroll: true });
        // The stage may still be growing, so what will be in view is worked out from its full size.
        const end = target === content ? 0 : target.getBoundingClientRect().bottom - content.getBoundingClientRect().top;
        content.parentElement.scrollTop = Math.max(0, end + 12 - (this.stageMax() - HEADER));
      },
      { injector: this.injector },
    );
  }
}
