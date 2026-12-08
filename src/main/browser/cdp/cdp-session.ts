/**
 * In-process CDP for one tab via `webContents.debugger` (never `--remote-debugging-port`, which
 * would expose every app window). `Runtime` is deliberately never enabled; scripts that need the
 * page run in isolated worlds so pages cannot observe or tamper with them.
 *
 * Cross-site iframes run in their own renderer, and an offscreen tab never routes input to them, so
 * the session also auto-attaches to every out-of-process iframe (flattened sessions) for
 * `FrameInputRouter` to deliver input straight to the frame. Only the page's own session reaches
 * `on()` listeners.
 */
import { BrowserAgentError } from '../browser-errors';

/** The `webContents.debugger` surface used here (fakeable in tests). */
export interface DebuggerLike {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand(method: string, params?: unknown, sessionId?: string): Promise<unknown>;
  on(event: 'message', listener: (event: unknown, method: string, params: unknown, sessionId?: string) => void): unknown;
  on(event: 'detach', listener: (event: unknown, reason: string) => void): unknown;
}

export const CDP_DEFAULT_TIMEOUT_MS = 10_000;

/** Auto-attach to out-of-process iframes only (never workers), without pausing them. */
const FRAME_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: 'iframe', exclude: false }, { exclude: true }],
};

interface AttachedToTarget {
  sessionId: string;
  targetInfo: { targetId: string; type: string };
  waitingForDebugger?: boolean;
}

/** The monitor a page should see (DIPs), instead of the offscreen view's own size. */
export interface ScreenMetrics {
  screenWidth: number;
  screenHeight: number;
}

const MAX_CDP_SCREEN_DIMENSION = 10_000_000;

/** Screen size of the display ValkAde is on, or null when it reports none. */
export function screenMetricsForDisplay(display: { size: { width: number; height: number } }): ScreenMetrics | null {
  const screenWidth = Math.round(display.size.width);
  const screenHeight = Math.round(display.size.height);
  if (!Number.isFinite(screenWidth) || !Number.isFinite(screenHeight) || screenWidth <= 0 || screenHeight <= 0) {
    return null;
  }
  return {
    screenWidth: Math.min(MAX_CDP_SCREEN_DIMENSION, screenWidth),
    screenHeight: Math.min(MAX_CDP_SCREEN_DIMENSION, screenHeight),
  };
}

/**
 * Only the screen size is overridden: width/height 0 and `dontSetVisibleSize` leave the viewport
 * and scale to the real view, so rendering is unchanged.
 *
 * The window stays at 0,0. Chromium refuses this override on cross-origin iframe targets ("top-level
 * targets" only), and those iframes always see the window at 0,0, so any other position would make
 * the frames disagree, and so would mouse events, whose screen coordinates are page coordinates
 * (`input-translate.ts`). Challenge widgets (Cloudflare Turnstile) run in exactly such an iframe.
 */
function screenOverride(metrics: ScreenMetrics) {
  const clamp = (value: number) =>
    Number.isFinite(value) ? Math.max(0, Math.min(MAX_CDP_SCREEN_DIMENSION, Math.round(value))) : 0;
  return {
    width: 0,
    height: 0,
    deviceScaleFactor: 0,
    mobile: false,
    dontSetVisibleSize: true,
    screenWidth: clamp(metrics.screenWidth),
    screenHeight: clamp(metrics.screenHeight),
    positionX: 0,
    positionY: 0,
  };
}

export class CdpSession {
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  private wired = false;
  private ready: Promise<void> | null = null;
  private focusEmulated = false;
  private screen: ScreenMetrics | null = null;
  private disposed = false;
  /** Out-of-process iframes: frame id (their target id) → flattened session id. */
  private readonly frameSessions = new Map<string, string>();
  /** And back: session id → its frame, and the session it was attached through (undefined = the page's). */
  private readonly sessionFrames = new Map<string, { frameId: string; parent: string | undefined }>();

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
      this.dbg.on('message', (_event, method, params, sessionId) => {
        if (method === 'Target.attachedToTarget') this.onFrameAttached(params as AttachedToTarget, sessionId || undefined);
        else if (method === 'Target.detachedFromTarget') this.onFrameDetached((params as { sessionId?: string }).sessionId);
        // Iframe sessions only carry Target events; page listeners never see a frame's events.
        if (sessionId) return;
        for (const listener of this.listeners.get(method) ?? []) listener(params);
      });
      this.dbg.on('detach', () => {
        this.ready = null;
        this.frameSessions.clear();
        this.sessionFrames.clear();
      });
    }
    if (!this.ready) {
      this.ready = (async () => {
        await this.dbg.sendCommand('Page.enable');
        await this.dbg.sendCommand('Page.setLifecycleEventsEnabled', { enabled: true });
        try {
          await this.dbg.sendCommand('Target.setAutoAttach', FRAME_AUTO_ATTACH);
        } catch {
          // Input into cross-site iframes is lost, but the page still works.
        }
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
    return this.sendTo<T>(undefined, method, params, timeoutMs);
  }

  /** `send` to an iframe's session (`frameSession`), or to the page's when `sessionId` is undefined. */
  async sendTo<T = unknown>(sessionId: string | undefined, method: string, params?: unknown, timeoutMs = CDP_DEFAULT_TIMEOUT_MS): Promise<T> {
    await this.attach();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return (await Promise.race([
        sessionId ? this.dbg.sendCommand(method, params, sessionId) : this.dbg.sendCommand(method, params),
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

  /** Whether any out-of-process iframe is attached (pages without one skip frame hit-testing). */
  hasFrameSessions(): boolean {
    return this.frameSessions.size > 0;
  }

  /** Session of the out-of-process iframe whose frame id (a frame owner's `frameId`) is `frameId`. */
  frameSession(frameId: string): string | undefined {
    return this.frameSessions.get(frameId);
  }

  isFrameSessionLive(sessionId: string): boolean {
    return this.sessionFrames.has(sessionId);
  }

  private onFrameAttached(info: AttachedToTarget, parent: string | undefined): void {
    const { sessionId, targetInfo } = info;
    if (targetInfo?.type === 'iframe') {
      this.frameSessions.set(targetInfo.targetId, sessionId);
      this.sessionFrames.set(sessionId, { frameId: targetInfo.targetId, parent });
      // Flattened auto-attach is per session: an iframe's own cross-site iframes need it too.
      void this.dbg.sendCommand('Target.setAutoAttach', FRAME_AUTO_ATTACH, sessionId).catch(() => undefined);
    }
    // Nothing is attached paused, but never leave a target waiting on a debugger that won't resume it.
    if (info.waitingForDebugger) {
      void this.dbg.sendCommand('Runtime.runIfWaitingForDebugger', undefined, sessionId).catch(() => undefined);
    }
  }

  private onFrameDetached(sessionId: string | undefined): void {
    const frame = sessionId ? this.sessionFrames.get(sessionId) : undefined;
    if (!sessionId || !frame) return;
    this.sessionFrames.delete(sessionId);
    if (this.frameSessions.get(frame.frameId) === sessionId) this.frameSessions.delete(frame.frameId);
    // A frame takes its own iframes with it; their sessions end with this one, reported or not.
    for (const [child, info] of [...this.sessionFrames]) {
      if (info.parent === sessionId) this.onFrameDetached(child);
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
    this.frameSessions.clear();
    this.sessionFrames.clear();
    try {
      if (this.dbg.isAttached()) this.dbg.detach();
    } catch {
      // webContents already gone
    }
  }
}
