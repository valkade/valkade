import {
  AfterViewInit,
  Component,
  DestroyRef,
  ElementRef,
  NgZone,
  effect,
  inject,
  input,
  viewChild,
} from '@angular/core';
import { ThemeEngineService } from '../../../core/theme/theme-engine.service';
import { createDomColorResolver } from '../../../core/theme/theme-dom';
import { LoudnessTrail, drawStrands, mixColors, parseHexColor, type WaveColors } from './strands-draw';

const GOLD: WaveColors = { main: [245, 168, 38], bright: [255, 222, 130] };
const IVORY: WaveColors = { main: [222, 214, 200], bright: [255, 252, 244] };
/** Keep drawing this long after the wave stops, so it settles instead of freezing mid-swing. */
const SETTLE_MS = 900;
const MAX_STEP_S = 0.1;

/**
 * The assistant's voice as one twisting wave of fine lines: gold when it speaks, ivory when the user
 * does, a calm line in between. `level` and `speaker` are read once per frame, outside Angular.
 */
@Component({
  selector: 'app-strands-wave',
  template: '<canvas #canvas aria-hidden="true"></canvas>',
  styles: `
    :host { display: block; position: relative; overflow: hidden; }
    canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  `,
})
export class StrandsWaveComponent implements AfterViewInit {
  /** Loudness now, 0 to 1. */
  readonly level = input.required<() => number>();
  readonly speaker = input<() => 'you' | 'assistant' | null>(() => 'assistant');
  /** False rests the animation; the last frames settle first. */
  readonly running = input(true);

  private readonly canvasRef = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly zone = inject(NgZone);
  private readonly theme = inject(ThemeEngineService);
  private readonly resolveColor = createDomColorResolver(document);
  private readonly still = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;

  private ctx: CanvasRenderingContext2D | null = null;
  private readonly trail = new LoudnessTrail();
  private gold = GOLD;
  private ivory = IVORY;
  private width = 0;
  private height = 0;
  private time = 0;
  private lastFrame = 0;
  /** 0 is the assistant's gold, 1 the user's ivory. */
  private tint = 0;
  private raf = 0;
  private stopAt = 0;

  constructor() {
    effect(() => {
      this.running();
      // Read here too, so the still frame changes color with the speaker.
      this.speaker()();
      this.zone.runOutsideAngular(() => this.wake());
    });
    effect(() => {
      this.theme.revision();
      this.readColors();
      if (!this.raf) this.paint();
    });
    const onVisibility = (): void => (document.hidden ? this.halt() : this.wake());
    const onMotion = (): void => {
      this.halt();
      this.wake();
    };
    document.addEventListener('visibilitychange', onVisibility);
    this.still?.addEventListener?.('change', onMotion);
    inject(DestroyRef).onDestroy(() => {
      this.halt();
      this.ctx = null;
      this.observer?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      this.still?.removeEventListener?.('change', onMotion);
    });
  }

  private observer: ResizeObserver | null = null;

  ngAfterViewInit(): void {
    this.ctx = this.canvasRef().nativeElement.getContext('2d');
    this.zone.runOutsideAngular(() => {
      if (typeof ResizeObserver !== 'undefined') {
        this.observer = new ResizeObserver(() => this.resize());
        this.observer.observe(this.host);
      }
      this.resize();
      this.wake();
    });
  }

  private resize(): void {
    this.width = this.host.clientWidth;
    this.height = this.host.clientHeight;
    this.paint();
  }

  private readColors(): void {
    const color = (value: string, fallback: WaveColors['main']) => parseHexColor(this.resolveColor(value)) ?? fallback;
    this.gold = {
      main: color('var(--t-primary)', GOLD.main),
      bright: color('var(--t-secondary)', GOLD.bright),
    };
    this.ivory = {
      main: color('color-mix(in srgb, var(--t-fg) 84%, var(--t-bg-surface))', IVORY.main),
      bright: color('var(--t-fg)', IVORY.bright),
    };
  }

  /** Start the loop, or paint the one still frame when the user asked for less motion. */
  private wake(): void {
    if (!this.ctx || document.hidden) return;
    if (this.still?.matches) {
      this.trail.settle(this.running() ? 0.45 : 0);
      this.tint = this.speaker()() === 'you' ? 1 : 0;
      this.time = 1.2;
      this.paint();
      return;
    }
    this.stopAt = this.running() ? Infinity : performance.now() + SETTLE_MS;
    if (this.raf) return;
    this.lastFrame = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private halt(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private readonly frame = (now: number): void => {
    // Time since the last frame, not a frame count: the same speed at 60 and 144 Hz.
    const dt = Math.min(MAX_STEP_S, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    this.time += dt;
    const resting = this.stopAt !== Infinity;
    this.trail.push(resting ? 0 : this.level()(), dt);
    const target = this.speaker()() === 'you' ? 1 : 0;
    this.tint += (target - this.tint) * (1 - Math.exp(-dt * 5));
    this.paint();
    this.raf = now < this.stopAt ? requestAnimationFrame(this.frame) : 0;
  };

  private paint(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const canvas = ctx.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(this.width * dpr);
    const h = Math.round(this.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawStrands(ctx, this.width, this.height, this.time, this.trail.value(), mixColors(this.gold, this.ivory, this.tint));
  }
}
