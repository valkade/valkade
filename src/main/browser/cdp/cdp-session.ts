/**
 * In-process CDP for one tab via `webContents.debugger` (never `--remote-debugging-port`, which
 * would expose every app window). `Runtime` is deliberately never enabled; scripts that need the
 * page run in isolated worlds so pages cannot observe or tamper with them.
 */
import { BrowserAgentError } from '../browser-errors';

/** The `webContents.debugger` surface used here (fakeable in tests). */
export interface DebuggerLike {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand(method: string, params?: unknown): Promise<unknown>;
  on(event: 'message', listener: (event: unknown, method: string, params: unknown) => void): unknown;
  on(event: 'detach', listener: (event: unknown, reason: string) => void): unknown;
}

export const CDP_DEFAULT_TIMEOUT_MS = 10_000;

/** The monitor and window position a page should see (DIPs), instead of the offscreen view's own size at 0,0. */
export interface ScreenMetrics {
  screenWidth: number;
  screenHeight: number;
  positionX: number;
  positionY: number;
}

const MAX_CDP_SCREEN_DIMENSION = 10_000_000;

/**
 * Compute display-relative screen metrics for CDP (`Emulation.setDeviceMetricsOverride` requires
 * `0 <= positionX <= screenWidth` and `0 <= positionY <= screenHeight`, whereas Windows maximized
 * frames report `-8,-8` and secondary monitors report global virtual-desktop coordinates).
 */
export function screenMetricsForDisplay(
  display: { size: { width: number; height: number }; bounds: { x: number; y: number }; workArea: { x: number; y: number } },
  windowBounds?: { x: number; y: number } | null,
): ScreenMetrics | null {
  const screenWidth = Math.round(display.size.width);
  const screenHeight = Math.round(display.size.height);
  if (!Number.isFinite(screenWidth) || !Number.isFinite(screenHeight) || screenWidth <= 0 || screenHeight <= 0) {
    return null;
  }
  const rawX = (windowBounds?.x ?? display.workArea.x) - display.bounds.x;
  const rawY = (windowBounds?.y ?? display.workArea.y) - display.bounds.y;
  return {
    screenWidth: Math.min(MAX_CDP_SCREEN_DIMENSION, screenWidth),
    screenHeight: Math.min(MAX_CDP_SCREEN_DIMENSION, screenHeight),
    positionX: Number.isFinite(rawX) ? Math.max(0, Math.min(screenWidth, Math.round(rawX))) : 0,
    positionY: Number.isFinite(rawY) ? Math.max(0, Math.min(screenHeight, Math.round(rawY))) : 0,
  };
}

/**
 * Only the screen and window position are overridden: width/height 0 and `dontSetVisibleSize` leave
 * the viewport and scale to the real view, so rendering is unchanged. Chromium rejects negative
 * positions or positions outside `[0, screenWidth/screenHeight]` (e.g. maximized Windows frames at
 * `-8,-8` or multi-monitor coordinates), so clamp into valid CDP ranges here too.
 */
function screenOverride(metrics: ScreenMetrics) {
  const clamp = (value: number, max: number) =>
    Number.isFinite(value) ? Math.max(0, Math.min(max, Math.round(value))) : 0;
  const screenWidth = clamp(metrics.screenWidth, MAX_CDP_SCREEN_DIMENSION);
  const screenHeight = clamp(metrics.screenHeight, MAX_CDP_SCREEN_DIMENSION);
  return {
    width: 0,
    height: 0,
    deviceScaleFactor: 0,
    mobile: false,
    dontSetVisibleSize: true,
    screenWidth,
    screenHeight,
    positionX: clamp(metrics.positionX, screenWidth),
    positionY: clamp(metrics.positionY, screenHeight),
  };
}

export class CdpSession {
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  private wired = false;
  private ready: Promise<void> | null = null;
  private focusEmulated = false;
  private screen: ScreenMetrics | null = null;
  private disposed = false;

  constructor(private readonly dbg: DebuggerLike) {}

  /** Attach and enable the domains the browser uses. Safe to call repeatedly. */
  attach(): Promise<void> {
    if (this.disposed) return Promise.reject(new BrowserAgentError('UNAVAILABLE', 'Tab is closed.'));
    if (!this.dbg.isAttached()) {
      this.dbg.attach('1.3');
      this.ready = null;
    }
    if (!this.wired) {
      this.wired = true;
      this.dbg.on('message', (_event, method, params) => {
        for (const listener of this.listeners.get(method) ?? []) listener(params);
      });
      this.dbg.on('detach', () => {
        this.ready = null;
      });
    }
    if (!this.ready) {
      this.ready = (async () => {
        await this.dbg.sendCommand('Page.enable');
        await this.dbg.sendCommand('Page.setLifecycleEventsEnabled', { enabled: true });
        if (this.focusEmulated) {
          await this.dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        }
        // Emulation lives in the DevTools session, so a re-attach must restore it.
        // Best-effort: never let an emulation error poison the CDP session for other commands.
        if (this.screen) {
          try {
            await this.dbg.sendCommand('Emulation.setDeviceMetricsOverride', screenOverride(this.screen));
          } catch {
            // keep session usable even if Chromium rejects the override
          }
        }
      })();
      this.ready.catch(() => {
        this.ready = null;
      });
    }
    return this.ready;
  }

  /** Emulate native window focus only while the user or agent is actively interacting with the tab. */
  async setFocusEmulation(enabled: boolean): Promise<void> {
    if (this.disposed || this.focusEmulated === enabled) return;
    this.focusEmulated = enabled;
    // Turning off focus when CDP is not yet attached requires no debugger work.
    if (!enabled && !this.dbg.isAttached()) return;
    await this.send('Emulation.setFocusEmulationEnabled', { enabled });
  }

  /**
   * Report a real monitor to the page. An offscreen view otherwise tells pages the screen is exactly
   * the page's size at 0,0, the classic headless-browser fingerprint that sign-in checks (Google's)
   * look for.
   */
  async setScreenMetrics(metrics: ScreenMetrics): Promise<void> {
    if (this.disposed) return;
    const wasReady = this.ready !== null && this.dbg.isAttached();
    this.screen = metrics;
    // A fresh attach applies it in its ready sequence; an existing one needs the command now.
    if (wasReady) await this.send('Emulation.setDeviceMetricsOverride', screenOverride(metrics));
    else await this.attach();
  }

  async send<T = unknown>(method: string, params?: unknown, timeoutMs = CDP_DEFAULT_TIMEOUT_MS): Promise<T> {
    await this.attach();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return (await Promise.race([
        this.dbg.sendCommand(method, params),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BrowserAgentError('TIMEOUT', `${method} timed out.`)), timeoutMs);
        }),
      ])) as T;
    } catch (error) {
      if (error instanceof BrowserAgentError) throw error;
      throw new BrowserAgentError('CDP_ERROR', `${method} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  on(method: string, listener: (params: unknown) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    try {
      if (this.dbg.isAttached()) this.dbg.detach();
    } catch {
      // webContents already gone
    }
  }
}
