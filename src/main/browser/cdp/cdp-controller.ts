/**
 * Agent actions on one tab: snapshot, navigate, click/type by ref. Clicks and keys go through the
 * shared {@link InputRouter} (not CDP `Input.*`), so take-over and recording see them like user input.
 */
import type { BrowserModifier, BrowserMouseButton } from '../../../shared/browser/browser-input';
import { BrowserAgentError } from '../browser-errors';
import type { ControlLease } from '../input/control-arbiter';
import type { InputRouter, InputTarget } from '../input/input-router';
import { blockedAgentKeyReason, electronKeyCode, normalizeAgentKey } from '../input/input-translate';
import { buildAxSnapshot, DEFAULT_AX_SNAPSHOT_OPTIONS, type AXNode } from './ax-snapshot';
import type { CdpSession } from './cdp-session';
import type { RefTable } from './element-refs';

export type AgentScrollDirection = 'down' | 'up' | 'left' | 'right';
export type AgentHistoryAction = 'back' | 'forward' | 'reload';

/** What the controller needs from its tab host. */
export interface CdpControllerHost {
  readonly tabId: string;
  readonly cdp: CdpSession;
  readonly refs: RefTable;
  readonly input: InputTarget;
  readonly platform: NodeJS.Platform;
  viewportCss(): { width: number; height: number };
  loadURL(url: string): Promise<void>;
  history(action: 'back' | 'forward' | 'reload' | 'reload-hard' | 'stop'): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  currentUrl(): string;
  title(): string;
  lastHttpStatus(): number | undefined;
  isLoading(): boolean;
  /** Main-frame, cross-document navigation started. */
  onNavigationStart(listener: () => void): () => void;
  /** Main-frame, same-document navigation completed (hash / pushState / popstate). */
  onInPageNavigation(listener: () => void): () => void;
  onStopLoading(listener: () => void): () => void;
}

export interface SnapshotResult {
  text: string;
  refCount: number;
  truncated: boolean;
  generation: number;
  refs: Record<string, string>;
}

export interface PageResult {
  url: string;
  title: string;
  httpStatus?: number;
  navigated?: boolean;
}

export interface WaitResult extends PageResult {
  matched: boolean;
}

const SENSITIVE_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/i;
const NAVIGATION_TIMEOUT_MS = 30_000;
const SETTLE_START_MS = 400;
const SETTLE_MAX_MS = 5000;
const HOVER_SETTLE_MS = 150;
const SCROLL_SETTLE_MS = 150;
const WAIT_POLL_MS = 200;
export const WAIT_MIN_MS = 100;
export const WAIT_MAX_MS = 15_000;
export const SCROLL_MIN_PX = 1;
export const SCROLL_MAX_PX = 5000;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class CdpController {
  constructor(private readonly host: CdpControllerHost, private readonly router: InputRouter) {}

  async snapshot(opts: { maxChars?: number } = {}): Promise<SnapshotResult> {
    const { nodes } = await this.host.cdp.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree');
    const snap = buildAxSnapshot(nodes, this.host.refs, {
      ...DEFAULT_AX_SNAPSHOT_OPTIONS,
      ...(opts.maxChars ? { maxChars: Math.min(opts.maxChars, DEFAULT_AX_SNAPSHOT_OPTIONS.maxChars) } : {}),
    });
    return { ...snap, generation: this.host.refs.generation };
  }

  async navigate(lease: ControlLease, url: string, timeoutMs = NAVIGATION_TIMEOUT_MS): Promise<PageResult> {
    this.assertLive(lease);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        this.host.loadURL(url),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BrowserAgentError('TIMEOUT', 'The page did not finish loading in time.')), timeoutMs);
        }),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(lease.signal.reason);
          lease.signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (error) {
      if (error instanceof BrowserAgentError) throw error;
      const code = (error as { errno?: number; code?: string }).errno;
      // ERR_ABORTED: replaced by another navigation or turned into a download; the tab state says which.
      if (code !== -3) {
        throw new BrowserAgentError('NAVIGATION_FAILED', `Navigation failed: ${(error as { code?: string }).code ?? 'unknown error'}.`);
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) lease.signal.removeEventListener('abort', onAbort);
    }
    return this.page(true);
  }

  async click(lease: ControlLease, ref: string, opts: { expectLabel?: string; clickCount?: 1 | 2; button?: BrowserMouseButton } = {}): Promise<PageResult> {
    this.assertLive(lease);
    const node = this.resolve(ref, opts.expectLabel);
    const point = await this.pointFor(node);
    const button = opts.button ?? 'left';
    const clickCount = opts.clickCount ?? 1;
    const base = { x: point.x, y: point.y, modifiers: [] as BrowserModifier[] };
    const nav = this.watchNavigation();
    try {
      await this.router.dispatchAgent(this.host.tabId, this.host.input, lease, { kind: 'mouse', type: 'move', button, buttons: [], clickCount: 0, ...base });
      for (let count = 1; count <= clickCount; count++) {
        await this.router.dispatchAgent(this.host.tabId, this.host.input, lease, { kind: 'mouse', type: 'down', button, buttons: [button], clickCount: count, ...base });
        await this.router.dispatchAgent(this.host.tabId, this.host.input, lease, { kind: 'mouse', type: 'up', button, buttons: [], clickCount: count, ...base });
      }
      return { ...this.page(), navigated: await nav.wait(lease.signal) };
    } finally {
      nav.dispose();
    }
  }

  async hover(lease: ControlLease, ref: string, opts: { expectLabel?: string } = {}): Promise<PageResult> {
    this.assertLive(lease);
    const node = this.resolve(ref, opts.expectLabel);
    const point = await this.pointFor(node);
    await this.router.dispatchAgent(this.host.tabId, this.host.input, lease, {
      kind: 'mouse',
      type: 'move',
      button: 'left',
      buttons: [],
      clickCount: 0,
      x: point.x,
      y: point.y,
      modifiers: [],
    });
    await wait(HOVER_SETTLE_MS, lease.signal);
    return this.page();
  }

  async scroll(
    lease: ControlLease,
    opts: { direction: AgentScrollDirection; amount: number; ref?: string; expectLabel?: string },
  ): Promise<PageResult> {
    this.assertLive(lease);
    const amount = Math.max(SCROLL_MIN_PX, Math.min(SCROLL_MAX_PX, Math.round(opts.amount)));
    let point: { x: number; y: number };
    if (opts.ref) {
      const node = this.resolve(opts.ref, opts.expectLabel);
      point = await this.pointFor(node);
    } else {
      const { width, height } = this.host.viewportCss();
      point = { x: Math.max(1, Math.round(width / 2)), y: Math.max(1, Math.round(height / 2)) };
    }
    const deltaX = opts.direction === 'right' ? amount : opts.direction === 'left' ? -amount : 0;
    const deltaY = opts.direction === 'down' ? amount : opts.direction === 'up' ? -amount : 0;
    await this.router.dispatchAgent(this.host.tabId, this.host.input, lease, {
      kind: 'mouse',
      type: 'move',
      button: 'left',
      buttons: [],
      clickCount: 0,
      x: point.x,
      y: point.y,
      modifiers: [],
    });
    await this.router.dispatchAgent(this.host.tabId, this.host.input, lease, {
      kind: 'wheel',
      x: point.x,
      y: point.y,
      deltaX,
      deltaY,
      modifiers: [],
    });
    await wait(SCROLL_SETTLE_MS, lease.signal);
    return this.page();
  }

  async pressKey(lease: ControlLease, rawKey: string, modifiers: BrowserModifier[] = []): Promise<PageResult> {
    this.assertLive(lease);
    const key = normalizeAgentKey(rawKey);
    if (!key || !electronKeyCode(key, '')) {
      throw new BrowserAgentError('NOT_INTERACTABLE', `Unsupported key "${rawKey}".`);
    }
    const blocked = blockedAgentKeyReason(key, modifiers);
    if (blocked) {
      throw new BrowserAgentError('POLICY_BLOCKED', blocked);
    }
    await this.host.cdp.setFocusEmulation(true);
    const tab = this.host.tabId;
    const target = this.host.input;
    const nav = this.watchNavigation();
    try {
      await this.router.dispatchAgent(tab, target, lease, { kind: 'key', type: 'down', key, code: '', modifiers, repeat: false });
      await this.router.dispatchAgent(tab, target, lease, { kind: 'key', type: 'up', key, code: '', modifiers, repeat: false });
      return { ...this.page(), navigated: await nav.wait(lease.signal) };
    } finally {
      nav.dispose();
    }
  }

  async history(lease: ControlLease, action: AgentHistoryAction, timeoutMs = NAVIGATION_TIMEOUT_MS): Promise<PageResult> {
    this.assertLive(lease);
    if (action === 'back' && !this.host.canGoBack()) return this.page(false);
    if (action === 'forward' && !this.host.canGoForward()) return this.page(false);
    const navigated = await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      let started = false;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      let loadTimer: ReturnType<typeof setTimeout> | undefined;
      let inPageTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (settleTimer) clearTimeout(settleTimer);
        if (loadTimer) clearTimeout(loadTimer);
        if (inPageTimer) clearTimeout(inPageTimer);
        offStart();
        offInPage();
        offStop();
        lease.signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(lease.signal.reason instanceof BrowserAgentError
        ? lease.signal.reason
        : new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.')));
      const offStart = this.host.onNavigationStart(() => {
        started = true;
      });
      const offStop = this.host.onStopLoading(() => {
        if (started || action === 'reload') finish(() => resolve(true));
      });
      const offInPage = this.host.onInPageNavigation(() => {
        if (!started && !inPageTimer) {
          inPageTimer = setTimeout(() => finish(() => resolve(true)), 50);
        }
      });
      lease.signal.addEventListener('abort', onAbort, { once: true });
      this.host.history(action);
      if (!settled) {
        loadTimer = setTimeout(
          () => finish(() => reject(new BrowserAgentError('TIMEOUT', 'The page did not finish loading in time.'))),
          timeoutMs,
        );
        settleTimer = setTimeout(() => {
          if (!this.host.isLoading()) {
            finish(() => resolve(started || action === 'reload'));
          }
        }, SETTLE_START_MS);
      }
    });
    return this.page(navigated);
  }

  /** Read-only wait for load completion, URL substring, and/or case-insensitive snapshot text. */
  async waitFor(
    opts: { text?: string; urlContains?: string; timeoutMs?: number },
    checkPolicy: () => Promise<void>,
  ): Promise<WaitResult> {
    const timeoutMs = Math.max(WAIT_MIN_MS, Math.min(WAIT_MAX_MS, Math.round(opts.timeoutMs ?? 5000)));
    const wantText = opts.text?.trim() ? opts.text.trim().toLowerCase() : '';
    const wantUrl = opts.urlContains?.trim() || '';
    const deadline = Date.now() + timeoutMs;

    const matchesNow = async (): Promise<boolean> => {
      await checkPolicy();
      if (!wantText && !wantUrl) {
        return !this.host.isLoading();
      }
      if (wantUrl && !this.host.currentUrl().includes(wantUrl)) {
        return false;
      }
      if (!wantText) {
        return true;
      }
      const snap = await this.snapshot();
      return snap.text.toLowerCase().includes(wantText);
    };

    while (true) {
      if (await matchesNow()) {
        return { ...this.page(), matched: true };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { ...this.page(), matched: false };
      }
      await wait(Math.min(WAIT_POLL_MS, remaining));
    }
  }

  async type(lease: ControlLease, ref: string, text: string, opts: { expectLabel?: string; submit?: boolean; clear?: boolean } = {}): Promise<PageResult> {
    this.assertLive(lease);
    const node = this.resolve(ref, opts.expectLabel);
    await this.assertNotSensitive(node);
    await this.host.cdp.setFocusEmulation(true);
    await this.host.cdp.send('DOM.focus', { backendNodeId: node });
    const tab = this.host.tabId;
    const target = this.host.input;
    if (opts.clear !== false) {
      const selectAll: BrowserModifier[] = this.host.platform === 'darwin' ? ['meta'] : ['control'];
      await this.router.dispatchAgent(tab, target, lease, { kind: 'key', type: 'down', key: 'a', code: 'KeyA', modifiers: selectAll, repeat: false });
      await this.router.dispatchAgent(tab, target, lease, { kind: 'key', type: 'up', key: 'a', code: 'KeyA', modifiers: selectAll, repeat: false });
      await this.router.dispatchAgent(tab, target, lease, { kind: 'key', type: 'down', key: 'Backspace', code: 'Backspace', modifiers: [], repeat: false });
      await this.router.dispatchAgent(tab, target, lease, { kind: 'key', type: 'up', key: 'Backspace', code: 'Backspace', modifiers: [], repeat: false });
    }
    await this.router.typeText(tab, target, lease, text);
    if (!opts.submit) {
      return { ...this.page(), navigated: false };
    }
    const nav = this.watchNavigation();
    try {
      await this.router.dispatchAgent(tab, target, lease, { kind: 'key', type: 'down', key: 'Enter', code: 'Enter', modifiers: [], repeat: false });
      await this.router.dispatchAgent(tab, target, lease, { kind: 'key', type: 'up', key: 'Enter', code: 'Enter', modifiers: [], repeat: false });
      return { ...this.page(), navigated: await nav.wait(lease.signal) };
    } finally {
      nav.dispose();
    }
  }

  private page(navigated?: boolean): PageResult {
    const status = this.host.lastHttpStatus();
    return {
      url: this.host.currentUrl(),
      title: this.host.title(),
      ...(status !== undefined ? { httpStatus: status } : {}),
      ...(navigated !== undefined ? { navigated } : {}),
    };
  }

  private assertLive(lease: ControlLease): void {
    if (lease.signal.aborted) {
      throw lease.signal.reason instanceof BrowserAgentError
        ? lease.signal.reason
        : new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.');
    }
  }

  private resolve(ref: string, expectLabel?: string): number {
    const node = this.host.refs.resolve(ref);
    if (expectLabel && this.host.refs.label(ref) !== expectLabel) {
      throw new BrowserAgentError('STALE_REF', `Ref ${ref} no longer points at ${expectLabel}; take a new snapshot.`);
    }
    return node;
  }

  /** Center of the element's first content quad, in viewport CSS px, after scrolling it into view. */
  private async pointFor(backendNodeId: number): Promise<{ x: number; y: number }> {
    await this.host.cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => undefined);
    let quads: number[][];
    try {
      ({ quads } = await this.host.cdp.send<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId }));
    } catch {
      throw new BrowserAgentError('NOT_INTERACTABLE', 'That element has no visible box; take a new snapshot.');
    }
    const quad = quads.find((q) => q.length >= 8);
    if (!quad) throw new BrowserAgentError('NOT_INTERACTABLE', 'That element is not visible.');
    const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
    const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
    const { width, height } = this.host.viewportCss();
    if (x < 0 || y < 0 || x >= width || y >= height) {
      throw new BrowserAgentError('NOT_INTERACTABLE', 'That element is outside the visible page.');
    }
    return { x, y };
  }

  private async assertNotSensitive(backendNodeId: number): Promise<void> {
    const { node } = await this.host.cdp.send<{ node: { nodeName?: string; attributes?: string[] } }>('DOM.describeNode', { backendNodeId });
    const attrs = new Map<string, string>();
    const list = node.attributes ?? [];
    for (let i = 0; i + 1 < list.length; i += 2) attrs.set(list[i]!.toLowerCase(), list[i + 1]!);
    const type = (attrs.get('type') ?? '').toLowerCase();
    if ((node.nodeName ?? '').toUpperCase() === 'INPUT' && type === 'password') {
      throw new BrowserAgentError('SENSITIVE_FIELD', 'That is a password field.');
    }
    if (SENSITIVE_AUTOCOMPLETE.test(attrs.get('autocomplete') ?? '')) {
      throw new BrowserAgentError('SENSITIVE_FIELD', 'That field holds a password, one-time code or card detail.');
    }
  }

  /** Arm before acting; callers MUST call `dispose()` in a `finally` block. */
  private watchNavigation(): { wait: (signal: AbortSignal) => Promise<boolean>; dispose: () => void } {
    let started = false;
    let disposed = false;
    const off = this.host.onNavigationStart(() => {
      started = true;
    });
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      off();
    };
    return {
      dispose,
      wait: async (signal) => {
        try {
          await wait(SETTLE_START_MS, signal);
          if (!started) return false;
          if (this.host.isLoading()) {
            await new Promise<void>((resolve, reject) => {
              if (signal.aborted) {
                reject(signal.reason ?? new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.'));
                return;
              }
              const timer = setTimeout(done, SETTLE_MAX_MS);
              const offStop = this.host.onStopLoading(done);
              const onAbort = () => {
                clearTimeout(timer);
                offStop();
                reject(signal.reason ?? new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.'));
              };
              signal.addEventListener('abort', onAbort, { once: true });
              function done(): void {
                clearTimeout(timer);
                offStop();
                signal.removeEventListener('abort', onAbort);
                resolve();
              }
            });
          }
          return true;
        } finally {
          dispose();
        }
      },
    };
  }
}
