/**
 * Paints only while someone needs frames. Each consumer (visible view, recorder, a pending
 * capture, a preview poll) sets a demand in fps; zero total demand stops offscreen painting.
 */
export type PaintDemandKey = 'view' | 'recorder' | 'capture' | 'preview';

/** The webContents surface the scheduler drives (fakeable in tests). */
export interface PaintTarget {
  isDestroyed(): boolean;
  isPainting(): boolean;
  startPainting(): void;
  stopPainting(): void;
  setFrameRate(fps: number): void;
  invalidate(): void;
}

export class PaintScheduler {
  private readonly demand = new Map<PaintDemandKey, number>();
  private appliedRate = 0;

  constructor(private readonly target: PaintTarget, private readonly maxFps: () => number) {}

  /** Returns true when this call transitioned the surface from stopped to painting. */
  setDemand(key: PaintDemandKey, fps: number): boolean {
    const value = Math.max(0, Math.min(60, Math.round(fps)));
    if (value > 0) this.demand.set(key, value);
    else this.demand.delete(key);
    return this.apply();
  }

  current(): number {
    return this.appliedRate;
  }

  /**
   * Force Chromium to emit a fresh frame while painting is active. With `useSharedTexture`,
   * calling `invalidate()` alone while already painting yields an empty paint event in Electron,
   * so cycling `stopPainting()` → `startPainting()` triggers a real GPU shared-texture frame.
   */
  forceRepaint(useSharedTexture: boolean): void {
    if (this.target.isDestroyed() || this.appliedRate === 0) return;
    if (useSharedTexture && this.target.isPainting()) {
      this.target.stopPainting();
      this.target.startPainting();
    }
    this.target.invalidate();
  }

  apply(): boolean {
    if (this.target.isDestroyed()) return false;
    let want = 0;
    for (const fps of this.demand.values()) want = Math.max(want, fps);
    want = Math.min(want, this.maxFps());
    if (want === 0) {
      if (this.target.isPainting()) this.target.stopPainting();
      this.appliedRate = 0;
      return false;
    }
    if (want !== this.appliedRate) this.target.setFrameRate(want);
    let started = false;
    if (!this.target.isPainting()) {
      this.target.startPainting();
      this.target.invalidate();
      started = true;
    }
    this.appliedRate = want;
    return started;
  }
}
