import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  ViewEncapsulation,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { ChatThinkingDisplay, StreamPart, TurnFeedItem } from '@shared/index';
import { DEFAULT_CHAT_THINKING_DISPLAY, formatThoughtDuration } from '@shared/index';
import { MarkdownDiagramsDirective } from '../../../../core/markdown-diagrams.directive';
import { MarkdownImagesDirective } from '../../../../core/markdown-images.directive';
import { AuxStreamToolPartComponent } from '../aux-stream-tool-part/aux-stream-tool-part';
import { CaptureImagesDirective } from '../capture-images.directive';
import { MarkdownPipe } from '../markdown.pipe';
import { StreamingMarkdownDirective } from '../streaming-markdown.directive';
import { StreamNudgePillComponent } from '../stream-nudge-pill/stream-nudge-pill';
import { StreamThoughtPillComponent } from '../stream-thought-pill/stream-thought-pill';
import { StreamToolPillComponent } from '../stream-tool-pill/stream-tool-pill';
import { ToolPillExpansion } from '../tool-pill-expansion';
import { ToolPillGroupComponent } from '../tool-pill-group/tool-pill-group';
import type { PillGlyph, PillSpinnerKind, ToolGlyph } from '../tool-spinner-kind';
import { ToolSpinnerComponent } from '../tool-spinner/tool-spinner';
import { ClaudeTtyRevealService, claudeTerminalRowLabel } from '../../../workspace-terminal/claude-tty-reveal.service';
import {
  committedItemIndices,
  decidePreviewCommit,
  displayCommittedCount,
  feedDisplayRoles,
  initialLiveCommittedCount,
  firstQueueableIdentity,
  previewCommitCount,
  previewItemText,
  previewQueueHeader,
  previewQueueToolGlyph,
  previewQueueToolSpinnerKind,
  previewQueueMeta,
  previewRunsCommand,
  previewShowsBody as previewItemShowsBody,
  previewSpinnerHost,
  pressureInbound,
  queueableFeedIdentity,
  queueableItems,
  splitQueuedFeed,
} from './stream-preview-queue';
import {
  activityGlyphs,
  activityLayout,
  activitySummary,
  isFinalResponseFeedItem,
  turnWorkLayout,
  type ActivitySummary,
} from './activity-blocks';
import { settlingChipIndices, toolChipGroupParts, toolChipLayout } from './tool-chip-groups';

/** How long chips that just left the live preview play their settle animation (see the CSS). */
export const CHIP_SETTLE_MS = 520;

/** How often the compact `Thinking · 7s` pill's counter ticks. */
const THINKING_CLOCK_TICK_MS = 1000;

/**
 * Spinner the open preview hosts: thought header or compact thinking pill (`think`), or the
 * tool pill (read / write / run / web).
 */
export type HostedSpinnerKind = PillSpinnerKind;

@Component({
  selector: 'app-stream-turn-feed',
  standalone: true,
  imports: [
    AuxStreamToolPartComponent,
    CaptureImagesDirective,
    MarkdownDiagramsDirective,
    MarkdownImagesDirective,
    MarkdownPipe,
    NgTemplateOutlet,
    StreamNudgePillComponent,
    StreamThoughtPillComponent,
    StreamToolPillComponent,
    StreamingMarkdownDirective,
    ToolPillGroupComponent,
    ToolSpinnerComponent,
  ],
  // Open pills are tracked per feed, so a pill keeps its state when it joins a group.
  providers: [ToolPillExpansion],
  templateUrl: './stream-turn-feed.html',
  styleUrl: './stream-turn-feed.css',
  encapsulation: ViewEncapsulation.None,
})
export class StreamTurnFeedComponent {
  readonly items = input.required<TurnFeedItem[]>();
  readonly live = input(false);
  /** Persisted markdown layout-pass bump; live feed leaves this at 0. */
  readonly markdownLayoutPass = input(0);
  /** Blinking cursor on the last markdown block while the reply is still streaming. */
  readonly showCursor = input(false);
  /** Compact tool details when the plan checklist is visible. */
  readonly planPanelVisible = input(false);
  /** Live turn is streaming (not blocked on HITL): host the turn spinner in the open preview slot. */
  readonly spinnerActive = input(false);
  /** `pill`: a live thought shows as a running `Thinking · 7s` pill instead of the preview box. */
  readonly thinkingDisplay = input<ChatThinkingDisplay>(DEFAULT_CHAT_THINKING_DISPLAY);

  /**
   * Emits whenever {@link hostedSpinnerKind} changes so the chat box can hide its own processing
   * row and report the exact spinner on screen. Pushed from an effect (after inputs bind) — the
   * parent must not read child state directly, as its template runs before this view's `items`
   * input is set (NG0950).
   */
  readonly spinnerKindChange = output<HostedSpinnerKind | null>();
  /** The glyph drawn for that spinner: the running tool's own, or `think` (`null` with no host). */
  readonly spinnerGlyphChange = output<PillGlyph | null>();

  private readonly destroyRef = inject(DestroyRef);
  private readonly previewBody = viewChild<ElementRef<HTMLElement>>('previewBody');

  /** How many queueable items have finished their live preview and landed as chips. */
  private readonly committedCount = signal(0);

  private firstIdentity: string | null = null;
  private currentIdentity = '';
  private currentTextLen = 0;
  private previewStartedAt = 0;
  private lastGrowthAt = 0;
  private inboundAppearedAt = 0;
  private commitTimer: ReturnType<typeof setTimeout> | null = null;

  /** Feed indices of items that just committed from the live preview to chips. */
  private readonly settling = signal<ReadonlySet<number>>(new Set());
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  /** Wall clock for the compact thinking pill's counter; ticks only while that pill is open. */
  private readonly now = signal(Date.now());
  private clock: ReturnType<typeof setInterval> | null = null;
  /** Counter start for a thought without `thoughtStartedAt` (joined mid-turn on an older build). */
  private clockStartedAt = 0;

  readonly displayCommitted = computed(() => displayCommittedCount(this.items(), this.committedCount()));

  /** How each item renders right now (chip, preview, hidden, markdown), by item index. */
  readonly displayRoles = computed(() => feedDisplayRoles(this.items(), this.displayCommitted(), this.live()));

  /** Back-to-back same-kind tool chips collapse into one group pill; duplicate rows fold away. */
  readonly toolChipLayout = computed(() => {
    const items = this.items();
    const roles = this.displayRoles();
    const layout = toolChipLayout(items, (index) => roles[index] ?? 'hidden', this.live());
    const groupParts = new Map<number, StreamPart[]>();
    for (const [lead, members] of layout.groups) {
      groupParts.set(lead, toolChipGroupParts(items, members, layout.timedLanes));
    }
    return { ...layout, groupParts };
  });

  /** Each stretch of work (no prose between them) wrapped in one activity block from its first row. */
  readonly activityLayout = computed(() => {
    const roles = this.displayRoles();
    return activityLayout(this.items(), (index) => roles[index] ?? 'hidden', this.live(), this.toolChipLayout().hidden);
  });

  /** Activity pill text by block lead index; counts only rows that landed (not the live preview or queue). */
  readonly activitySummaries = computed(() => {
    const items = this.items();
    const roles = this.displayRoles();
    const blocks = this.activityLayout().blocks;
    const out = new Map<number, ActivitySummary>();
    if (blocks.size === 0) {
      return out;
    }
    const merged = this.toolChipLayout().merged;
    for (const [lead, members] of blocks) {
      const landed = members.filter((index) => roles[index] === 'chip');
      out.set(lead, activitySummary(items, landed, merged));
    }
    return out;
  });

  /** Still glyphs of the tools each closed activity pill ran, by block lead index. */
  readonly activityGlyphs = computed(() => {
    const items = this.items();
    const roles = this.displayRoles();
    const out = new Map<number, ToolGlyph[]>();
    for (const [lead, members] of this.activityLayout().blocks) {
      out.set(lead, activityGlyphs(items, members.filter((index) => roles[index] === 'chip')));
    }
    return out;
  });

  /** A finished turn's work before its reply, folded behind one pill (`null`: rows show as they are). */
  readonly turnWork = computed(() => {
    const roles = this.displayRoles();
    return turnWorkLayout(
      this.items(),
      (index) => roles[index] ?? 'hidden',
      this.live(),
      this.activityLayout(),
      this.toolChipLayout().hidden,
    );
  });

  /** Pill text and still glyphs for the folded work: every stretch of the turn summed as one. */
  readonly turnWorkPill = computed(() => {
    const work = this.turnWork();
    if (!work) {
      return null;
    }
    const items = this.items();
    return {
      summary: activitySummary(items, work.members, this.toolChipLayout().merged),
      glyphs: activityGlyphs(items, work.members),
    };
  });

  /** Whether the folded work shows its timeline; closed until the user opens it. */
  readonly turnWorkOpen = signal(false);

  private readonly toolPillExpansion = inject(ToolPillExpansion);
  /** Activity blocks the user opened or closed, by lead item key (see {@link trackItem}). */
  private readonly activityOverride = signal<ReadonlyMap<string, boolean>>(new Map());

  /** Chips (and group pills) that just took over from the live preview: they fade and settle in. */
  readonly settlingIndices = computed(() =>
    settlingChipIndices(this.settling(), this.toolChipLayout().groups),
  );

  /** The live preview queue split (landed chips, the open preview, rows waiting behind it). */
  private readonly split = computed(() => splitQueuedFeed(this.items(), this.displayCommitted()));

  /** Feed index of the open live preview, or -1. */
  readonly previewIndex = computed(() => this.displayRoles().indexOf('preview'));

  readonly previewHeader = computed(() => {
    const split = this.split();
    return split.current ? previewQueueHeader(split.current, split.inbound) : '';
  });

  /** Path / drafting size / write-job phase beside the live tool pill (empty when not a tool preview). */
  readonly previewMeta = computed(() => {
    const split = this.split();
    return previewQueueMeta(split.current, split.inbound);
  });

  /** Tool spinner kind while the live preview is a tool pill. */
  readonly previewToolSpinnerKind = computed(() => {
    const split = this.split();
    return previewQueueToolSpinnerKind(split.current, split.inbound);
  });

  /** The running tool's own glyph, animated in the live tool pill. */
  readonly previewToolGlyph = computed(() => {
    const split = this.split();
    return previewQueueToolGlyph(split.current, split.inbound);
  });

  private readonly claudeTty = inject(ClaudeTtyRevealService, { optional: true });

  /**
   * The live turn's Claude terminal to point at: one waiting for the user anywhere in the queue first
   * (the preview paces rows, so the waiting call may still be queued behind the shown one), else the
   * shown call's own.
   */
  readonly previewClaudeTerminal = computed(() => {
    const split = this.split();
    if (!this.claudeTty || !split.current) {
      return null;
    }
    const terminals = [split.current, ...split.inbound]
      .map((item) => (item.kind === 'tool' ? this.claudeTty!.forToolRow(item.part) : null))
      .filter((info): info is NonNullable<typeof info> => info !== null);
    const shown = split.current.kind === 'tool' ? this.claudeTty.forToolRow(split.current.part) : null;
    return terminals.find((info) => info.state === 'waiting') ?? shown;
  });

  readonly previewClaudeTerminalLabel = computed(() => {
    const info = this.previewClaudeTerminal();
    return info ? claudeTerminalRowLabel(info) : '';
  });

  openPreviewClaudeTerminal(event: Event): void {
    event.stopPropagation();
    const info = this.previewClaudeTerminal();
    if (info) {
      this.claudeTty?.reveal(info.sessionId);
    }
  }

  readonly previewShowsBody = computed(() => {
    const split = this.split();
    return previewItemShowsBody(split.current, this.thinkingDisplay());
  });

  /** The live thought currently shown as a compact `Thinking · 7s` pill, if any. */
  private readonly thinkingPillPart = computed<StreamPart | null>(() => {
    if (!this.live() || this.thinkingDisplay() !== 'pill') {
      return null;
    }
    const current = this.split().current;
    return current?.kind === 'thought' ? current.part : null;
  });

  /** Seconds the compact thinking pill has been open (empty for tool previews). */
  readonly previewDuration = computed(() => {
    const part = this.thinkingPillPart();
    if (!part) {
      return '';
    }
    // A thought that already ended (the next segment began) keeps its final time while the preview dwells.
    return formatThoughtDuration(
      part.thoughtDurationMs ?? this.now() - (part.thoughtStartedAt ?? this.clockStartedAt),
    );
  });

  /**
   * Where the turn spinner lives right now: thought header, running tool or thinking pill, or
   * `null` (parent keeps it in the processing row).
   */
  readonly spinnerHost = computed(() => {
    const split = this.split();
    const active = this.spinnerActive() || previewRunsCommand(split.current, split.inbound);
    return previewSpinnerHost(this.live(), active, split.current, this.thinkingDisplay());
  });

  /** Which spinner the preview hosts (`null` = none; the parent's processing row shows it). */
  readonly hostedSpinnerKind = computed<HostedSpinnerKind | null>(() => {
    const host = this.spinnerHost();
    if (host === 'header') {
      return 'think';
    }
    if (host === 'pill') {
      return this.previewToolSpinnerKind();
    }
    return null;
  });

  /** Glyph the hosting pill animates: the running tool's own, or `think` for a thought. */
  readonly hostedSpinnerGlyph = computed<PillGlyph>(() =>
    this.spinnerHost() === 'pill' ? this.previewToolGlyph() : 'think',
  );

  /** Header label letters for the shimmer animation while the spinner sits in the preview. */
  readonly previewHeaderChars = computed(() => Array.from(this.previewHeader()));

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.clearTimer();
      this.clearSettle();
      this.stopClock();
    });

    effect(() => {
      const open = this.thinkingPillPart() !== null;
      untracked(() => {
        if (open && this.clock === null) {
          this.clockStartedAt = Date.now();
          this.now.set(this.clockStartedAt);
          this.clock = setInterval(() => this.now.set(Date.now()), THINKING_CLOCK_TICK_MS);
        } else if (!open) {
          this.stopClock();
        }
      });
    });

    effect(() => {
      const live = this.live();
      const items = this.items();
      untracked(() => this.syncQueue(live, items));
    });

    effect(() => {
      this.previewHeader();
      this.items();
      this.displayCommitted();
      untracked(() => {
        queueMicrotask(() => this.scrollPreviewToBottom());
      });
    });

    effect(() => {
      const kind = this.hostedSpinnerKind();
      const glyph = kind === null ? null : this.hostedSpinnerGlyph();
      untracked(() => {
        this.spinnerGlyphChange.emit(glyph);
        this.spinnerKindChange.emit(kind);
      });
    });
  }

  previewBodyText(item: TurnFeedItem): string {
    return previewItemText(item);
  }

  trackItem(item: TurnFeedItem, index: number): string {
    if (item.kind === 'markdown') {
      return `md:${index}`;
    }
    return `${item.kind}:${item.part.streamTag}:${index}`;
  }

  /**
   * Whether an activity block shows its timeline. Blocks start closed, working or not; the
   * closed pill names the live step instead (see {@link activityLiveStep}), and a streaming
   * reasoning box shows under it. Unless the user toggled it, a block opens only when it holds
   * a tool pill the user had open.
   */
  isActivityOpen(lead: number, members: readonly number[]): boolean {
    const items = this.items();
    const override = this.activityOverride().get(this.trackItem(items[lead]!, lead));
    if (override !== undefined) {
      return override;
    }
    return members.some((index) => {
      const item = items[index];
      return item?.kind === 'tool' && this.toolPillExpansion.isOpen(item.part.streamTag);
    });
  }

  toggleActivity(lead: number, members: readonly number[]): void {
    const key = this.trackItem(this.items()[lead]!, lead);
    const open = !this.isActivityOpen(lead, members);
    this.activityOverride.update((prev) => new Map(prev).set(key, open));
  }

  toggleTurnWork(): void {
    this.turnWorkOpen.update((open) => !open);
  }

  /**
   * True when the block holds the open live preview. While the block is closed, a pill preview
   * (tool or compact thought) folds into the block pill; a reasoning box shows under it.
   */
  activityHostsPreview(members: readonly number[]): boolean {
    const preview = this.previewIndex();
    return preview >= 0 && members.includes(preview);
  }

  /**
   * The live step a closed block folds into its pill (`Read`, `Running`, `Thinking`), or ''. An open
   * block shows the step in its own row, and a reasoning box names it in its header.
   */
  activityLiveStep(open: boolean, members: readonly number[]): string {
    return !open && !this.previewShowsBody() && this.activityHostsPreview(members) ? this.previewHeader() : '';
  }

  /**
   * Activity pill name: the live step, else what the stretch did (`Read 3 files, edited a.py`).
   * Empty hides the pill: a closed block whose first thought is still streaming has nothing to
   * name that its reasoning box does not.
   */
  activityName(step: string, working: boolean, open: boolean, summary: ActivitySummary | undefined): string {
    const named = step || summary?.headline;
    if (named) {
      return named;
    }
    if (!working) {
      return 'Worked';
    }
    return open ? this.previewHeader() : '';
  }

  /** Activity pill meta: what landed beside a live step, any failures, and the compact thinking counter. */
  activityMeta(step: string, summary: ActivitySummary | undefined): string {
    const soFar = step && summary?.headline !== 'Thought' ? summary?.headline : '';
    return [soFar, summary?.outcomes, step ? this.previewDuration() : ''].filter(Boolean).join(' · ');
  }

  /** True for the last markdown block with text (an emptied trailing continuation renders nothing). */
  isLastMarkdown(index: number): boolean {
    const items = this.items();
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item?.kind === 'markdown' && item.text) {
        return i === index;
      }
    }
    return false;
  }

  /** True for the turn's final response markdown block (not an intermediate brief before tools). */
  isFinalResponse(index: number): boolean {
    return isFinalResponseFeedItem(this.items(), index);
  }

  private syncQueue(live: boolean, items: TurnFeedItem[]): void {
    if (!live) {
      this.clearTimer();
      this.firstIdentity = firstQueueableIdentity(items);
      this.committedCount.set(queueableItems(items).length);
      this.currentIdentity = '';
      this.inboundAppearedAt = 0;
      return;
    }

    const first = firstQueueableIdentity(items);
    if (first !== this.firstIdentity) {
      this.firstIdentity = first;
      this.committedCount.set(initialLiveCommittedCount(items));
      this.currentIdentity = '';
      this.inboundAppearedAt = 0;
    }

    const advanced = displayCommittedCount(items, this.committedCount());
    if (advanced !== this.committedCount()) {
      this.committedCount.set(advanced);
    }

    const split = splitQueuedFeed(items, this.committedCount());
    const now = Date.now();
    if (!split.current) {
      this.clearTimer();
      this.currentIdentity = '';
      this.inboundAppearedAt = 0;
      return;
    }

    const id = queueableFeedIdentity(split.current);
    const textLen = previewItemText(split.current).length;
    if (id !== this.currentIdentity) {
      this.currentIdentity = id;
      this.currentTextLen = textLen;
      this.previewStartedAt = now;
      this.lastGrowthAt = now;
      this.inboundAppearedAt = 0;
    } else if (textLen !== this.currentTextLen) {
      this.currentTextLen = textLen;
      this.lastGrowthAt = now;
    }

    if (pressureInbound(split.current, split.inbound)) {
      if (this.inboundAppearedAt === 0) {
        this.inboundAppearedAt = now;
      }
    } else {
      this.inboundAppearedAt = 0;
    }

    this.armTimer();
  }

  private armTimer(): void {
    this.clearTimer();
    const live = this.live();
    const items = this.items();
    const split = splitQueuedFeed(items, displayCommittedCount(items, this.committedCount()));
    const decision = decidePreviewCommit({
      live,
      items,
      current: split.current,
      inbound: split.inbound,
      now: Date.now(),
      previewStartedAt: this.previewStartedAt,
      lastGrowthAt: this.lastGrowthAt,
      inboundAppearedAt: this.inboundAppearedAt,
    });
    if (decision.action === 'flush') {
      this.committedCount.set(queueableItems(items).length);
      this.currentIdentity = '';
      this.inboundAppearedAt = 0;
      return;
    }
    if (decision.action === 'commit') {
      this.commitPreview();
      return;
    }
    if (decision.action === 'wait') {
      this.commitTimer = setTimeout(() => {
        this.commitTimer = null;
        this.armTimer();
      }, decision.delayMs);
    }
  }

  private commitPreview(): void {
    const items = this.items();
    const n = this.committedCount();
    const count = previewCommitCount(items, n);
    this.markSettling(committedItemIndices(items, n, count));
    this.committedCount.set(displayCommittedCount(items, n + count));
    this.currentIdentity = '';
    this.inboundAppearedAt = 0;
    this.syncQueue(this.live(), items);
  }

  private markSettling(indices: readonly number[]): void {
    if (indices.length === 0) {
      return;
    }
    if (this.settleTimer != null) {
      clearTimeout(this.settleTimer);
    }
    this.settling.update((prev) => new Set([...prev, ...indices]));
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.settling.set(new Set());
    }, CHIP_SETTLE_MS);
  }

  private clearSettle(): void {
    if (this.settleTimer != null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private stopClock(): void {
    if (this.clock !== null) {
      clearInterval(this.clock);
      this.clock = null;
    }
  }

  private clearTimer(): void {
    if (this.commitTimer != null) {
      clearTimeout(this.commitTimer);
      this.commitTimer = null;
    }
  }

  private scrollPreviewToBottom(): void {
    const el = this.previewBody()?.nativeElement;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }
}
