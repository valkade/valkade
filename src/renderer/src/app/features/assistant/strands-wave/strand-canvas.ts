import type { ThemeEngineService } from '../../../core/theme/theme-engine.service';
import { createDomColorResolver } from '../../../core/theme/theme-dom';
import { parseHexColor, type Rgb, type WaveColors } from './strands-draw';
import type { ThreadColors } from './threads-draw';

const GOLD: WaveColors = { main: [245, 168, 38], bright: [255, 222, 130] };
const IVORY: WaveColors = { main: [222, 214, 200], bright: [255, 252, 244] };
const MAX_STEP_S = 0.1;
/** Quiet motion looks as smooth with half the frames, and it may run for hours. */
const QUIET_FRAME_MS = 30;

/** What a scene wants after a step: every frame, fewer, or none until it is woken. */
export type Pace = 'full' | 'quiet' | 'rest';

export interface Scene {
  /** Let `seconds` pass. */
  step(seconds: number, now: number): Pace;
  /** Go to the one still picture, for a user who asked for less motion or a window nobody sees. */
  settle(): void;
  paint(ctx: CanvasRenderingContext2D, width: number, height: number): void;
}

/** A canvas that fills its host and draws only while there is something to see. Make it outside Angular's zone. */
export class StrandCanvas {
  private readonly still = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly observer: ResizeObserver | null = null;
  private raf = 0;
  private lastFrame = 0;
  private pace: Pace = 'full';
  width = 0;
  height = 0;

  constructor(
    canvas: HTMLCanvasElement,
    private readonly host: HTMLElement,
    private readonly scene: Scene,
  ) {
    this.ctx = canvas.getContext('2d');
    document.addEventListener('visibilitychange', this.restart);
    this.still?.addEventListener?.('change', this.restart);
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(host);
    }
    this.width = host.clientWidth;
    this.height = host.clientHeight;
  }

  destroy(): void {
    this.halt();
    this.observer?.disconnect();
    document.removeEventListener('visibilitychange', this.restart);
    this.still?.removeEventListener?.('change', this.restart);
  }

  /** Something can move here now. */
  get animated(): boolean {
    return this.ctx !== null && !document.hidden && !this.still?.matches;
  }

  private readonly restart = (): void => {
    this.halt();
    this.wake();
  };

  private resize(): void {
    this.width = this.host.clientWidth;
    this.height = this.host.clientHeight;
    this.paint();
  }

  /** Start the loop, or paint the one still picture. */
  wake(): void {
    if (!this.animated) {
      this.scene.settle();
      this.paint();
      return;
    }
    this.pace = 'full';
    if (this.raf) return;
    this.lastFrame = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private halt(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private readonly frame = (now: number): void => {
    this.raf = requestAnimationFrame(this.frame);
    if (this.pace === 'quiet' && now - this.lastFrame < QUIET_FRAME_MS) return;
    // Time since the last frame, not a frame count: the same speed at 60 and 144 Hz.
    const seconds = Math.min(MAX_STEP_S, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    this.pace = this.scene.step(seconds, now);
    this.paint();
    if (this.pace === 'rest') this.halt();
  };

  /** Draw what is there now, also between frames: after a change of size or color. */
  paint(): void {
    const { ctx } = this;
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
    ctx.clearRect(0, 0, this.width, this.height);
    this.scene.paint(ctx, this.width, this.height);
  }
}

/** The theme's colors for the strands. Read them again when the theme changes. */
export class StrandColors {
  private readonly resolve = createDomColorResolver(document);
  gold: ThreadColors = { ...GOLD, waiting: IVORY.bright };
  ivory = IVORY;

  constructor(private readonly theme: ThemeEngineService) {}

  /** In an effect this follows the theme. */
  read(): void {
    this.theme.revision();
    const color = (value: string, fallback: Rgb) => parseHexColor(this.resolve(value)) ?? fallback;
    this.gold = {
      main: color('var(--t-primary)', GOLD.main),
      bright: color('var(--t-secondary)', GOLD.bright),
      waiting: color('var(--t-fg)', IVORY.bright),
    };
    this.ivory = {
      main: color('color-mix(in srgb, var(--t-fg) 84%, var(--t-bg-surface))', IVORY.main),
      bright: color('var(--t-fg)', IVORY.bright),
    };
  }
}
