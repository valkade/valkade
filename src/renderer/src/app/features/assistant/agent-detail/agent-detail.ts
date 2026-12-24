import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import {
  ASSISTANT_AGENT_ID,
  type AssistantAgent,
  type AssistantAgentDetail,
  type AssistantShown,
} from '@shared/types/assistant';
import { LucideAngularModule } from 'lucide-angular';
import { ElectronService } from '../../../core/electron.service';
import { doingWords, exchangeHeading, hasEnded, projectWords } from '../assistant-agents';
import { AssistantEditsComponent } from '../assistant-edits/assistant-edits';
import { AssistantReplyComponent } from '../assistant-reply/assistant-reply';
import { momentLabel } from '../assistant-text';

const COPIED_MS = 1600;
/** This close to the end, the user follows the newest words. */
const AT_END = 24;
/** A task this long pushes everything else out of sight. */
const LONG_TASK = 1200;

/** One agent opened up: what was sent to it word for word, what went back and forth, and what it did. */
@Component({
  selector: 'app-agent-detail',
  imports: [LucideAngularModule, AssistantEditsComponent, AssistantReplyComponent],
  templateUrl: './agent-detail.html',
  styleUrl: './agent-detail.css',
})
export class AgentDetailComponent {
  private readonly electron = inject(ElectronService);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly agentId = input.required<string>();
  /** Those of the snapshot: their state and activity are newer than what was fetched. */
  readonly agents = input.required<readonly AssistantAgent[]>();
  readonly stopping = input(false);

  private readonly detail = signal<AssistantAgentDetail | null>(null);
  protected readonly missing = signal(false);
  protected readonly copied = signal<string | null>(null);
  private copiedTimer: ReturnType<typeof setTimeout> | undefined;
  /** The agent asked for right now, and whether to ask again after that. */
  private asking = '';
  private again = false;

  protected readonly shown = computed(() => {
    const detail = this.detail();
    return detail?.agent.id === this.agentId() ? detail : null;
  });

  private readonly current = computed(() => this.agents().find((a) => a.id === this.agentId()) ?? null);

  protected readonly status = computed(() => {
    const agent = this.current() ?? this.shown()?.agent;
    if (!agent) return null;
    const lead = agent.leadId ? this.nameOf(agent.leadId) : '';
    return {
      doing: this.stopping() && !hasEnded(agent) ? 'Stopping' : doingWords(agent),
      where: lead ? `${projectWords(agent)}, in the team of ${lead}` : projectWords(agent),
    };
  });

  protected readonly entries = computed(() => {
    const detail = this.shown();
    if (!detail) return [];
    const now = new Date();
    return detail.exchanges.map((exchange) => ({
      id: exchange.id,
      heading: exchangeHeading(exchange, detail.agent, (id) => this.nameOf(id)),
      at: momentLabel(exchange.at, now),
      text: exchange.text,
      /** Tasks, and all the assistant wrote, stand exactly as they were sent; agents answer in markdown. */
      exact: exchange.kind === 'task' || exchange.from === ASSISTANT_AGENT_ID,
    }));
  });

  /** A way past a long task to what came of it. */
  protected readonly canSkip = computed(() => {
    const entries = this.entries();
    const more = entries.length > 1 || !!this.shown()?.writing.trim();
    return more && entries[0]?.text.length > LONG_TASK;
  });

  protected readonly edits = computed<Extract<AssistantShown, { kind: 'edits' }> | null>(() => {
    const detail = this.shown();
    if (!detail || detail.files.length === 0) return null;
    return { kind: 'edits', id: `agent:${detail.agent.id}`, title: '', turnId: '', files: detail.files };
  });

  protected readonly loadDiff = (path: string): Promise<string> =>
    this.electron.assistantAgentDiff(this.agentId(), path);

  private readonly version = computed(() => this.current()?.version ?? -1);

  constructor() {
    effect(() => {
      const id = this.agentId();
      this.version();
      untracked(() => void this.load(id));
    });
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.copiedTimer);
      this.asking = '';
    });
  }

  /**
   * One request at a time: an agent that writes grows its version many times a second, and only the
   * newest state counts. An answer for another agent, or older than what is shown, is dropped.
   */
  private async load(id: string): Promise<void> {
    if (this.asking === id) {
      this.again = true;
      return;
    }
    this.asking = id;
    this.again = false;
    const detail = await this.electron.assistantAgent(id).catch(() => null);
    if (this.asking !== id) return;
    this.asking = '';
    const known = this.shown();
    if (detail?.agent.id === id) {
      if (!known || detail.agent.version >= known.agent.version) this.show(detail);
      this.missing.set(false);
    } else if (!known) {
      this.missing.set(true);
    }
    if (this.again) void this.load(id);
  }

  /** New words come in at the end: who reads there goes along with them, others stay where they are. */
  private show(detail: AssistantAgentDetail): void {
    const scroller = this.scroller();
    const left = scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight : 0;
    const follows = this.shown() !== null && !!scroller && scroller.scrollTop > 0 && left < AT_END;
    this.detail.set(detail);
    if (!follows) return;
    afterNextRender({ write: () => (scroller.scrollTop = scroller.scrollHeight) }, { injector: this.injector });
  }

  private scroller(): HTMLElement | null {
    return this.host.closest<HTMLElement>('.stage__body');
  }

  private nameOf(id: string): string {
    return this.agents().find((a) => a.id === id)?.name ?? 'another agent';
  }

  protected skip(): void {
    const scroller = this.scroller();
    const last = [...this.host.querySelectorAll<HTMLElement>('.part--talk')].at(-1);
    if (!scroller || !last) return;
    // Not scrollIntoView: that would also scroll the component around it.
    scroller.scrollTop += last.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    last.focus({ preventScroll: true });
  }

  protected async copy(id: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    this.copied.set(id);
    clearTimeout(this.copiedTimer);
    this.copiedTimer = setTimeout(() => this.copied.set(null), COPIED_MS);
  }
}
