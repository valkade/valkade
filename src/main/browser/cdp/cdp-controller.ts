/**
 * Agent actions on one tab: snapshot, navigate, click/type by ref. Clicks and keys go through the
 * shared {@link InputRouter} (not CDP `Input.*`), so take-over and recording see them like user input.
 */
import type { BrowserModifier, BrowserMouseButton } from '../../../shared/browser/browser-input';
import type { BrowserCaptureRect } from '../../../shared/browser/browser-ipc';
import { BrowserAgentError } from '../browser-errors';
import {
  DEFAULT_AGENT_POINTER_MOTION,
  initialPointerOrigin,
  planPointerPath,
  randomDelay,
  type AgentPointerMotionConfig,
} from '../input/agent-pointer-motion';
import type { ControlLease } from '../input/control-arbiter';
import type { InputRouter, InputTarget } from '../input/input-router';
import { blockedAgentKeyReason, electronKeyCode, normalizeAgentKey } from '../input/input-translate';
import {
  buildAxSnapshot,
  DEFAULT_AX_SNAPSHOT_OPTIONS,
  extractMediaElementHints,
  type AXNode,
  type DomSnapshotPayload,
} from './ax-snapshot';
import type { CdpSession } from './cdp-session';
import { RefTable } from './element-refs';
import {
  controlVideo,
  inspectVideos,
  type VideoControlOptions,
  type VideoControlResult,
  type VideoInspectOptions,
  type VideoInspectResult,
} from './video-hook';
import {
  inspectVideoOverlays,
  type VideoOverlayInspectOptions,
  type VideoOverlayInspectResult,
} from './video-overlays';

export type AgentScrollDirection = 'down' | 'up' | 'left' | 'right';
export type AgentHistoryAction = 'back' | 'forward' | 'reload';

/** What the controller needs from its tab host. */
export interface CdpControllerHost {
  readonly tabId: string;
  readonly cdp: CdpSession;
  readonly refs: RefTable;
  readonly input: InputTarget;
  readonly platform: NodeJS.Platform;
  /** Device pixels per CSS pixel the tab renders at. */
  readonly scaleFactor: number;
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
  /** Keep offscreen painting active while capturing a screenshot. */
  withCapturePaint?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface SnapshotResult {
  text: string;
  refCount: number;
  truncated: boolean;
  generation: number;
  refs: Record<string, string>;
}

export interface ScreenshotResult {
  /** Base64-encoded PNG bytes captured from Chromium. */
  pngBase64: string;
  width: number;
  height: number;
  fullPage: boolean;
  ref?: string;
  label?: string;
  /** Visible element bounds in viewport CSS px when captured by ref. */
  viewportRect?: BrowserCaptureRect;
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

export interface CdpControllerOptions {
  motion?: Partial<AgentPointerMotionConfig>;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const SENSITIVE_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/i;
const NAVIGATION_TIMEOUT_MS = 30_000;
const SETTLE_START_MS = 400;
const SETTLE_MAX_MS = 5000;
const WAIT_POLL_MS = 200;
export const WAIT_MIN_MS = 100;
export const WAIT_MAX_MS = 15_000;
export const SCROLL_MIN_PX = 1;
export const SCROLL_MAX_PX = 5000;
export const SCREENSHOT_MAX_FULL_PAGE_HEIGHT = 4096;
export const SCREENSHOT_MAX_FULL_PAGE_WIDTH = 4096;
const SCREENSHOT_TIMEOUT_MS = 15_000;
const SCREENSHOT_MAX_PNG_BYTES = 12 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function readPngDimensions(png: Buffer): { width: number; height: number } | null {
  if (
    png.length < 33 ||
    png.length > SCREENSHOT_MAX_PNG_BYTES ||
    !png.subarray(0, 8).equals(PNG_SIGNATURE) ||
    png.readUInt32BE(8) !== 13 ||
    png.toString('ascii', 12, 16) !== 'IHDR'
  ) {
    return null;
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height || width * height > 64 * 1024 * 1024) return null;
  return { width, height };
}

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
  private readonly motion: AgentPointerMotionConfig;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    private readonly host: CdpControllerHost,
    private readonly router: InputRouter,
    opts: CdpControllerOptions = {},
  ) {
    this.motion = { ...DEFAULT_AGENT_POINTER_MOTION, ...opts.motion };
    this.random = opts.random ?? Math.random;
    this.sleep = opts.sleep ?? wait;
  }

  async snapshot(opts: { maxChars?: number } = {}): Promise<SnapshotResult> {
    const [{ nodes }, domSnap] = await Promise.all([
      this.host.cdp.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree'),
      this.host.cdp
        .send<DomSnapshotPayload>('DOMSnapshot.captureSnapshot', { computedStyles: ['visibility', 'opacity'] })
        .catch(() => null),
    ]);
    const mediaHints = extractMediaElementHints(domSnap, this.host.scaleFactor);
    const snap = buildAxSnapshot(nodes, this.host.refs, {
      ...DEFAULT_AX_SNAPSHOT_OPTIONS,
      ...(opts.maxChars ? { maxChars: Math.min(opts.maxChars, DEFAULT_AX_SNAPSHOT_OPTIONS.maxChars) } : {}),
      ...(mediaHints.length ? { mediaHints } : {}),
    });
    return { ...snap, generation: this.host.refs.generation };
  }

  async screenshot(opts: { fullPage?: boolean; ref?: string; expectLabel?: string; allowScroll?: boolean } = {}): Promise<ScreenshotResult> {
    const ref = opts.ref?.trim() || undefined;
    const fullPage = !ref && opts.fullPage === true;
    const backendNodeId = ref ? this.resolve(ref, opts.expectLabel) : undefined;
    const label = ref ? (this.host.refs.label(ref) ?? undefined) : undefined;
    const capture = async (): Promise<ScreenshotResult> => {
      const params: Record<string, unknown> = { format: 'png', fromSurface: true };
      let viewportRect: BrowserCaptureRect | undefined;
      if (backendNodeId !== undefined) {
        const target = await this.elementClipFor(backendNodeId, opts.allowScroll !== false);
        params['captureBeyondViewport'] = true;
        params['clip'] = target.clip;
        viewportRect = target.viewportRect;
      } else if (fullPage) {
        const viewport = this.host.viewportCss();
        let width = Math.max(1, Math.min(SCREENSHOT_MAX_FULL_PAGE_WIDTH, Math.round(viewport.width || 1280)));
        let height = Math.max(1, Math.min(SCREENSHOT_MAX_FULL_PAGE_HEIGHT, Math.round(viewport.height || 800)));
        try {
          const metrics = await this.host.cdp.send<{
            cssContentSize?: { width?: number; height?: number };
            contentSize?: { width?: number; height?: number };
          }>('Page.getLayoutMetrics');
          const content = metrics.cssContentSize ?? metrics.contentSize;
          if (content?.width && Number.isFinite(content.width) && content.width > 0) {
            width = Math.max(1, Math.min(SCREENSHOT_MAX_FULL_PAGE_WIDTH, Math.ceil(content.width)));
          }
          if (content?.height && Number.isFinite(content.height) && content.height > 0) {
            height = Math.max(1, Math.min(SCREENSHOT_MAX_FULL_PAGE_HEIGHT, Math.ceil(content.height)));
          }
        } catch {
          // Fall back to viewport dimensions if layout metrics are unavailable.
        }
        params['captureBeyondViewport'] = true;
        // Render the clip at CSS pixels: a 4096px-tall page at 3x DPR would be 12288 device px.
        const dpr = Number.isFinite(this.host.scaleFactor) && this.host.scaleFactor > 0 ? this.host.scaleFactor : 1;
        params['clip'] = { x: 0, y: 0, width, height, scale: 1 / dpr };
      }
      const { data } = await this.host.cdp.send<{ data?: string }>(
        'Page.captureScreenshot',
        params,
        SCREENSHOT_TIMEOUT_MS,
      );
      if (typeof data !== 'string' || !data) {
        throw new BrowserAgentError('CDP_ERROR', 'Chromium returned an empty screenshot.');
      }
      const png = Buffer.from(data, 'base64');
      const dims = readPngDimensions(png);
      if (!dims) {
        throw new BrowserAgentError('CDP_ERROR', 'Chromium returned an invalid PNG screenshot.');
      }
      return {
        pngBase64: data,
        width: dims.width,
        height: dims.height,
        fullPage,
        ...(ref ? { ref } : {}),
        ...(label ? { label } : {}),
        ...(viewportRect ? { viewportRect } : {}),
      };
    };
    return this.host.withCapturePaint ? this.host.withCapturePaint(capture) : capture();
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
    const landed = await this.movePointer(lease, point, button);
    await this.sleep(randomDelay(this.motion.preClickPauseMs, this.random), lease.signal);
    const base = { x: landed.x, y: landed.y, modifiers: [] as BrowserModifier[] };
    const nav = this.watchNavigation();
    try {
      for (let count = 1; count <= clickCount; count++) {
        if (count > 1) {
          await this.sleep(randomDelay(this.motion.interClickPauseMs, this.random), lease.signal);
        }
        await this.router.dispatchAgent(this.host.tabId, this.host.input, lease, { kind: 'mouse', type: 'down', button, buttons: [button], clickCount: count, ...base });
        await this.sleep(randomDelay(this.motion.clickHoldMs, this.random), lease.signal);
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
    await this.movePointer(lease, point);
    await this.sleep(randomDelay(this.motion.hoverSettleMs, this.random), lease.signal);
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
    const landed = await this.movePointer(lease, point);
    await this.sleep(randomDelay(this.motion.preWheelPauseMs, this.random), lease.signal);
    await this.router.dispatchAgent(this.host.tabId, this.host.input, lease, {
      kind: 'wheel',
      x: landed.x,
      y: landed.y,
      deltaX,
      deltaY,
      modifiers: [],
    });
    await this.sleep(randomDelay(this.motion.scrollSettleMs, this.random), lease.signal);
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
      // Poll AX text with a scratch RefTable (and no DOMSnapshot) so waiting never mutates
      // live RefTable labels or pays full DOM snapshot cost on every 200ms poll.
      const { nodes } = await this.host.cdp.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree');
      const snap = buildAxSnapshot(nodes, new RefTable(), DEFAULT_AX_SNAPSHOT_OPTIONS);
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

  /** Read-only HTML5 `<video>` inspection via an isolated-world CDP hook. */
  async videoState(opts: VideoInspectOptions & { expectLabel?: string } = {}): Promise<VideoInspectResult> {
    const ref = opts.ref?.trim() || undefined;
    if (ref) this.resolve(ref, opts.expectLabel);
    return inspectVideos(this.host.cdp, this.host.refs, {
      ...(ref ? { ref } : {}),
      ...(opts.videoIndex !== undefined ? { videoIndex: opts.videoIndex } : {}),
      ...(opts.includeCues !== undefined ? { includeCues: opts.includeCues } : {}),
      ...(opts.includeControls !== undefined ? { includeControls: opts.includeControls } : {}),
    });
  }

  /** Read-only inspection of video player overlays (skip buttons, ad close buttons, countdowns, ad badges). */
  async videoOverlays(opts: VideoOverlayInspectOptions & { expectLabel?: string } = {}): Promise<VideoOverlayInspectResult> {
    const ref = opts.ref?.trim() || undefined;
    if (ref) this.resolve(ref, opts.expectLabel);
    return inspectVideoOverlays(this.host.cdp, this.host.refs, {
      ...(ref ? { ref } : {}),
      ...(opts.videoIndex !== undefined ? { videoIndex: opts.videoIndex } : {}),
    });
  }

  /** Mutating HTML5 `<video>` control via an isolated-world CDP hook (with userGesture). */
  async videoControl(
    lease: ControlLease,
    opts: VideoControlOptions & { expectLabel?: string },
  ): Promise<VideoControlResult> {
    this.assertLive(lease);
    const ref = opts.ref?.trim() || undefined;
    if (ref) this.resolve(ref, opts.expectLabel);
    const result = await controlVideo(this.host.cdp, this.host.refs, {
      ...opts,
      ...(ref ? { ref } : {}),
      signal: lease.signal,
    });
    this.assertLive(lease);
    return result;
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

  /** Smoothly glide the agent cursor to the exact target DIP pixel along a randomized curve. */
  private async movePointer(
    lease: ControlLease,
    target: { x: number; y: number },
    button: BrowserMouseButton = 'left',
  ): Promise<{ x: number; y: number }> {
    const viewport = this.host.viewportCss();
    const maxX = Math.max(0, Math.floor(viewport.width) - 1);
    const maxY = Math.max(0, Math.floor(viewport.height) - 1);
    const targetX = viewport.width > 0 ? Math.max(0, Math.min(maxX, Math.round(target.x))) : Math.max(0, Math.round(target.x));
    const targetY = viewport.height > 0 ? Math.max(0, Math.min(maxY, Math.round(target.y))) : Math.max(0, Math.round(target.y));
    const existing = this.router.agentPointer(this.host.tabId);
    const origin = existing
      ? { x: existing.x, y: existing.y }
      : initialPointerOrigin({ x: targetX, y: targetY }, viewport, this.random);

    const dispatchMove = (x: number, y: number) =>
      this.router.dispatchAgent(this.host.tabId, this.host.input, lease, {
        kind: 'mouse',
        type: 'move',
        button,
        buttons: [],
        clickCount: 0,
        x,
        y,
        modifiers: [],
      });

    if (!existing) {
      await dispatchMove(origin.x, origin.y);
    }

    const steps = planPointerPath(origin, { x: targetX, y: targetY }, viewport, this.motion, this.random);
    if (steps.length === 0) {
      if (existing) await dispatchMove(targetX, targetY);
      return { x: targetX, y: targetY };
    }

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const delayMs = i === 0 && !existing ? randomDelay(this.motion.stepDelayMs, this.random) : step.delayMs;
      if (delayMs > 0) await this.sleep(delayMs, lease.signal);
      await dispatchMove(step.x, step.y);
    }
    return { x: targetX, y: targetY };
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

  /** Document-space CSS clip rect for an element, optionally scrolled into view so lazy images paint. */
  private async elementClipFor(
    backendNodeId: number,
    allowScroll = true,
  ): Promise<{
    clip: { x: number; y: number; width: number; height: number; scale: number };
    viewportRect?: BrowserCaptureRect;
  }> {
    const boxFromQuads = (quads: number[][]): { minX: number; minY: number; maxX: number; maxY: number } | null => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const quad of quads) {
        if (!Array.isArray(quad) || quad.length < 8) continue;
        for (let i = 0; i < 8; i += 2) {
          const qx = quad[i]!;
          const qy = quad[i + 1]!;
          if (!Number.isFinite(qx) || !Number.isFinite(qy)) continue;
          if (qx < minX) minX = qx;
          if (qx > maxX) maxX = qx;
          if (qy < minY) minY = qy;
          if (qy > maxY) maxY = qy;
        }
      }
      if (!Number.isFinite(minX) || !Number.isFinite(minY) || maxX - minX < 1 || maxY - minY < 1) {
        return null;
      }
      return { minX, minY, maxX, maxY };
    };

    const readElementBox = async (): Promise<{ minX: number; minY: number; maxX: number; maxY: number } | null> => {
      try {
        const res = await this.host.cdp.send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId });
        if (Array.isArray(res?.quads)) {
          const box = boxFromQuads(res.quads);
          if (box) return box;
        }
      } catch {
        // Fall back to box model below.
      }
      try {
        const res = await this.host.cdp.send<{ model?: { content?: number[]; border?: number[] } }>('DOM.getBoxModel', { backendNodeId });
        const contentBox = Array.isArray(res?.model?.content) ? boxFromQuads([res.model.content]) : null;
        if (contentBox) return contentBox;
        const borderBox = Array.isArray(res?.model?.border) ? boxFromQuads([res.model.border]) : null;
        if (borderBox) return borderBox;
      } catch {
        // Handled as NOT_INTERACTABLE below.
      }
      return null;
    };

    const vp = this.host.viewportCss();
    if (allowScroll) {
      await this.host.cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => undefined);
    }
    const box = await readElementBox();
    if (!box) {
      throw new BrowserAgentError('NOT_INTERACTABLE', 'That element has no visible box to screenshot; take a new snapshot.');
    }
    const { minX, minY, maxX, maxY } = box;
    let pageX = 0;
    let pageY = 0;
    try {
      const metrics = await this.host.cdp.send<{
        cssLayoutViewport?: { pageX?: number; pageY?: number };
        cssVisualViewport?: { pageX?: number; pageY?: number };
      }>('Page.getLayoutMetrics');
      const layoutVp = metrics?.cssVisualViewport ?? metrics?.cssLayoutViewport;
      if (layoutVp?.pageX && Number.isFinite(layoutVp.pageX)) pageX = layoutVp.pageX;
      if (layoutVp?.pageY && Number.isFinite(layoutVp.pageY)) pageY = layoutVp.pageY;
    } catch {
      // Fall back to (0, 0) if layout metrics are unavailable.
    }
    const x = Math.max(0, minX + pageX);
    const y = Math.max(0, minY + pageY);
    const rawWidth = maxX + pageX - x;
    const rawHeight = maxY + pageY - y;
    if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth < 1 || rawHeight < 1) {
      throw new BrowserAgentError('NOT_INTERACTABLE', 'That element is outside the visible document; take a new snapshot.');
    }
    const width = Math.min(SCREENSHOT_MAX_FULL_PAGE_WIDTH, rawWidth);
    const height = Math.min(SCREENSHOT_MAX_FULL_PAGE_HEIGHT, rawHeight);
    const dpr = Number.isFinite(this.host.scaleFactor) && this.host.scaleFactor > 0 ? this.host.scaleFactor : 1;
    const maxOutEdge = Math.max(width * dpr, height * dpr);
    const scale = maxOutEdge > SCREENSHOT_MAX_FULL_PAGE_HEIGHT ? SCREENSHOT_MAX_FULL_PAGE_HEIGHT / maxOutEdge : 1;
    const vx1 = Math.max(0, minX);
    const vy1 = Math.max(0, minY);
    const vx2 = vp.width > 0 ? Math.min(vp.width, maxX) : maxX;
    const vy2 = vp.height > 0 ? Math.min(vp.height, maxY) : maxY;
    const viewportRect =
      vx2 - vx1 >= 1 && vy2 - vy1 >= 1
        ? {
            x: Math.round(vx1),
            y: Math.round(vy1),
            width: Math.max(1, Math.round(vx2 - vx1)),
            height: Math.max(1, Math.round(vy2 - vy1)),
          }
        : undefined;
    return { clip: { x, y, width, height, scale }, ...(viewportRect ? { viewportRect } : {}) };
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
