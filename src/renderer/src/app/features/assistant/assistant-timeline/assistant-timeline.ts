import {
  AfterViewInit,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { AssistantLogEntry } from '@shared/types/assistant';
import { momentLabel } from '../assistant-text';
import { BASELINE, EDGE, feathers, indexAt, keepVisible, slotX, visibleSlots } from './timeline-geometry';

/** Holding the playhead this close to an end rolls the strip on. */
const ROLL_ZONE = EDGE;
const ROLL_MS = 220;
/** Ask for older moments while a few are still left to scroll through. */
const LOAD_AHEAD = 3;

/** The rolling log: every moment as a group of feathers on one strip, with a playhead to move through it. */
@Component({
  selector: 'app-assistant-timeline',
  templateUrl: './assistant-timeline.html',
  styleUrl: './assistant-timeline.css',
})
export class AssistantTimelineComponent implements AfterViewInit {
  /** Oldest first. */
  readonly entries = input.required<readonly AssistantLogEntry[]>();
  readonly selectedId = input<string | null>(null);
  readonly hasOlder = input(false);
  readonly loading = input(false);
  readonly failed = input(false);
  readonly choose = output<string>();
  readonly older = output<void>();

  private readonly stripRef = viewChild<ElementRef<HTMLElement>>('strip');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly baseline = BASELINE;
  protected readonly edge = EDGE;
  protected readonly width = signal(860);
  protected readonly dragX = signal<number | null>(null);
  /** Moments between the right end of the strip and the newest one. */
  private readonly fromEnd = signal(0);
  private rollTimer: ReturnType<typeof setInterval> | null = null;
  private lastId = '';

  protected readonly index = computed(() => {
    const i = this.entries().findIndex((e) => e.id === this.selectedId());
    return i < 0 ? this.entries().length - 1 : i;
  });

  protected readonly current = computed(() => this.entries()[this.index()] ?? null);

  protected readonly moments = computed(() => {
    const entries = this.entries();
    const width = this.width();
    const last = entries.length - 1 - this.fromEnd();
    const first = Math.max(0, last - visibleSlots(width) - 1);
    return entries
      .slice(first, last + 3)
      .map((entry, i) => ({
        entry,
        index: first + i,
        shapes: feathers(entry),
        x: slotX(first + i, entries.length, this.fromEnd(), width),
      }))
      // A moment half over the end would leave a stray mark on the component's edge.
      .filter((moment) => moment.x >= EDGE / 2 && moment.x <= width - EDGE / 2);
  });

  protected readonly headX = computed(() => {
    const drag = this.dragX();
    const width = this.width();
    if (drag !== null) return Math.min(width - 8, Math.max(8, drag));
    return slotX(this.index(), this.entries().length, this.fromEnd(), width);
  });

  protected readonly label = computed(() => {
    const entry = this.current();
    if (!entry) return '';
    const at = momentLabel(entry.at, new Date());
    return entry.projectName ? `${at}, ${entry.projectName}` : at;
  });

  /** The label stays inside the strip: it hangs left or right of the playhead near an end. */
  protected readonly labelSide = computed(() => {
    const x = this.headX();
    return x < 150 ? 'start' : x > this.width() - 150 ? 'end' : 'middle';
  });

  protected readonly valueText = computed(() => {
    const entry = this.current();
    if (!entry) return '';
    const who = entry.who === 'you' ? 'You' : entry.who === 'assistant' ? 'Assistant' : 'In the background';
    return `${this.label()}. ${who}: ${entry.text}`;
  });

  constructor() {
    // The strip holds still while the user looks at the past and something new is added at its end.
    effect(() => {
      const entries = this.entries();
      const index = this.index();
      const width = this.width();
      untracked(() => {
        const previousEnd = this.lastId ? entries.findIndex((e) => e.id === this.lastId) : -1;
        const added = previousEnd < 0 ? 0 : entries.length - 1 - previousEnd;
        this.lastId = entries.at(-1)?.id ?? '';
        const held = this.fromEnd() > 0 ? this.fromEnd() + added : 0;
        this.fromEnd.set(keepVisible(index, entries.length, held, width));
        this.askForOlder();
      });
    });
    // Arrow keys work as soon as the strip is there.
    effect(() => this.stripRef()?.nativeElement.focus({ preventScroll: true }));
    inject(DestroyRef).onDestroy(() => {
      this.stopRolling();
      this.observer?.disconnect();
    });
  }

  private observer: ResizeObserver | null = null;

  ngAfterViewInit(): void {
    const measure = (): void => {
      if (this.host.clientWidth > 0) this.width.set(this.host.clientWidth);
    };
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(measure);
      this.observer.observe(this.host);
    }
    measure();
  }

  private askForOlder(): void {
    if (this.hasOlder() && !this.loading() && !this.failed() && this.index() < LOAD_AHEAD) this.older.emit();
  }

  private go(index: number): void {
    const entries = this.entries();
    const target = entries[Math.min(entries.length - 1, Math.max(0, index))];
    if (!target) return;
    if (target.id !== this.current()?.id) this.choose.emit(target.id);
    else this.askForOlder();
  }

  protected onKeydown(event: KeyboardEvent): void {
    const page = Math.max(1, visibleSlots(this.width()) - 1);
    const steps: Record<string, number> = {
      ArrowLeft: this.index() - 1,
      ArrowDown: this.index() - 1,
      ArrowRight: this.index() + 1,
      ArrowUp: this.index() + 1,
      PageDown: this.index() - page,
      PageUp: this.index() + page,
      Home: 0,
      End: this.entries().length - 1,
    };
    const target = steps[event.key];
    if (target === undefined || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    this.go(target);
  }

  protected onWheel(event: WheelEvent): void {
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    event.preventDefault();
    this.go(this.index() + (delta > 0 ? 1 : -1));
  }

  protected onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || this.entries().length === 0) return;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    this.dragTo(event);
  }

  protected onPointerMove(event: PointerEvent): void {
    if (this.dragX() !== null) this.dragTo(event);
  }

  protected onPointerUp(): void {
    this.dragX.set(null);
    this.stopRolling();
  }

  private dragTo(event: PointerEvent): void {
    const x = event.clientX - this.host.getBoundingClientRect().left;
    this.dragX.set(x);
    const direction = x < ROLL_ZONE ? -1 : x > this.width() - ROLL_ZONE ? 1 : 0;
    if (direction === 0) {
      this.stopRolling();
      this.go(indexAt(x, this.entries().length, this.fromEnd(), this.width()));
      return;
    }
    if (this.rollTimer) return;
    this.go(indexAt(x, this.entries().length, this.fromEnd(), this.width()));
    this.rollTimer = setInterval(() => {
      const now = this.dragX();
      if (now === null) this.stopRolling();
      else this.go(this.index() + (now < ROLL_ZONE ? -1 : 1));
    }, ROLL_MS);
  }

  private stopRolling(): void {
    if (this.rollTimer) clearInterval(this.rollTimer);
    this.rollTimer = null;
  }
}
