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

export class CdpSession {
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  private wired = false;
  private ready: Promise<void> | null = null;
  private focusEmulated = false;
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
