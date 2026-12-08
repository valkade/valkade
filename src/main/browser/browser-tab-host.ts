/**
 * One live browser tab: its hidden offscreen window, frame transport (GPU shared texture or CPU
 * bitmap), paint scheduler, CDP and refs. Turns webContents events into coalesced
 * {@link BrowserTabState} pushes and enforces the navigation policy on every navigation the page
 * itself starts.
 */
import type { BrowserWindow, BrowserWindowConstructorOptions, ContextMenuParams, NavigationEntry, NativeImage, Rectangle, Session, WebContents } from 'electron';
import type {
  BrowserActor,
  BrowserContextAction,
  BrowserContextMenuEvent,
  BrowserFindResult,
  BrowserRenderMode,
  BrowserTabState,
  BrowserViewport,
} from '../../shared/browser/browser-ipc';
import { BROWSER_BLANK_URL, sanitizeBrowserSiteName, sanitizeBrowserTitle } from '../../shared/browser/browser-url';
import { contentWebPreferences, createBrowserHostWindow } from './browser-host-window';
import { CdpController, type CdpControllerHost } from './cdp/cdp-controller';
import { CdpSession, type ScreenMetrics } from './cdp/cdp-session';
import type { RefTable } from './cdp/element-refs';
import { fetchFaviconDataUrl } from './favicon';
import { CpuBitmapFrameTransport } from './frame/cpu-bitmap-transport';
import type { FrameTransport } from './frame/frame-transport';
import { PaintScheduler } from './frame/paint-scheduler';
import { SharedTextureFrameTransport } from './frame/shared-texture-transport';
import type { ControlArbiter } from './input/control-arbiter';
import { FrameInputRouter } from './input/frame-input';
import type { InputRouter, InputTarget } from './input/input-router';
import { checkNavigation, checkNavigationSync } from './navigation-policy';
import type { BrowserRecorder } from './recording/recorder';
import { readSiteName } from './site-name';

/** The tab's webContents as an input target that also reaches cross-site iframes (`frame-input.ts`). */
function tabInputTarget(wc: WebContents, frames: FrameInputRouter): InputTarget {
  return {
    isDestroyed: () => wc.isDestroyed(),
    sendInputEvent: (event) => wc.sendInputEvent(event),
    copy: () => wc.copy(),
    cut: () => wc.cut(),
    paste: () => wc.paste(),
    selectAll: () => wc.selectAll(),
    undo: () => wc.undo(),
    redo: () => wc.redo(),
    insertText: (text) => wc.insertText(text),
    dispatchToFrame: (event) => frames.dispatch(event),
  };
}

/** Origin of a URL, or '' when it has none (about:blank, invalid). */
function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

/** Up to 8K: a tab must fill an editor panel on ultrawide and HiDPI displays. */
export const VIEWPORT_LIMITS = { minWidth: 200, maxWidth: 7680, minHeight: 150, maxHeight: 4320 } as const;

const MAX_SAVED_HISTORY_ENTRIES = 50;
const MAX_SAVED_BACK_ENTRIES = 40;
const MAX_PAGE_STATE_CHARS = 262_144;

export interface SavedNavigationHistory {
  index: number;
  entries: NavigationEntry[];
}

export function clampViewport(v: BrowserViewport, maxScale: number): BrowserViewport {
  return {
    width: Math.round(Math.min(VIEWPORT_LIMITS.maxWidth, Math.max(VIEWPORT_LIMITS.minWidth, v.width))),
    height: Math.round(Math.min(VIEWPORT_LIMITS.maxHeight, Math.max(VIEWPORT_LIMITS.minHeight, v.height))),
    scaleFactor: Math.min(maxScale, Math.max(1, v.scaleFactor)),
  };
}

/** Filter and bound a Chromium navigation history snapshot for in-memory deload preservation. */
export function sanitizeSavedHistory(
  rawEntries: readonly NavigationEntry[],
  rawActiveIndex: number,
): SavedNavigationHistory | null {
  const safe: NavigationEntry[] = [];
  let active = -1;
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i]!;
    const verdict = checkNavigationSync(entry.url, 'user');
    if (verdict.allowed !== true) continue;
    const item: NavigationEntry = {
      url: verdict.url,
      title: sanitizeBrowserTitle(entry.title),
      ...(typeof entry.pageState === 'string' && entry.pageState.length <= MAX_PAGE_STATE_CHARS
        ? { pageState: entry.pageState }
        : {}),
    };
    if (i === rawActiveIndex) active = safe.length;
    safe.push(item);
  }
  if (!safe.length) return null;
  if (active < 0) active = safe.length - 1;
  if (safe.length <= MAX_SAVED_HISTORY_ENTRIES) {
    return { index: active, entries: safe };
  }
  const start = Math.max(0, Math.min(active - MAX_SAVED_BACK_ENTRIES, safe.length - MAX_SAVED_HISTORY_ENTRIES));
  const sliced = safe.slice(start, start + MAX_SAVED_HISTORY_ENTRIES);
  return { index: Math.max(0, Math.min(sliced.length - 1, active - start)), entries: sliced };
}

export interface BrowserTabHostDeps {
  tabId: string;
  session: Session;
  ephemeral: boolean;
  createdBy: BrowserTabState['createdBy'];
  openerTabId?: string;
  initialUrl?: string;
  initialTitle?: string;
  initialSiteName?: string;
  initialFaviconDataUrl?: string | null;
  viewport: BrowserViewport;
  /** The monitor pages should see; null leaves Chromium's offscreen defaults. */
  screenMetrics?(): ScreenMetrics | null;
  /** The tab's ref table; it outlives this host so refs keep numbering across deload/rebuild. */
  refs: RefTable;
  useSharedTexture: boolean;
  frameRate(): number;
  recordingFrameIntervalMs(): number;
  arbiter: ControlArbiter;
  router: InputRouter;
  recorder: BrowserRecorder;
  platform: NodeJS.Platform;
  emitState(state: BrowserTabState): void;
  emitCursor(cursor: string): void;
  emitContextMenu(event: BrowserContextMenuEvent): void;
  emitFindResult(result: BrowserFindResult): void;
  /** The page asked for a new window/tab (already policy-checked as a user navigation). */
  onWindowOpen(url: string, foreground: boolean): void;
  /**
   * The user's page asked for a popup window (`window.open` with a size, as sign-in buttons do).
   * When allowed, it opens as a real window around Chromium's own webContents so `window.opener`
   * keeps working (see `browser-popup-window.ts`). Asked first: Electron requires the window once allowed.
   */
  canOpenPopupWindow?(): boolean;
  openPopupWindow?(options: BrowserWindowConstructorOptions): WebContents;
  onAudioChange?(): void;
  onGpuError?(): void;
  onDestroyed(): void;
}

const STATE_COALESCE_MS = 16;
const WINDOW_OPEN_LIMIT = { count: 3, windowMs: 10_000 };

export class BrowserTabHost implements CdpControllerHost {
  readonly tabId: string;
  readonly window: BrowserWindow;
  readonly wc: WebContents;
  readonly renderMode: BrowserRenderMode;
  readonly transport: FrameTransport;
  readonly paint: PaintScheduler;
  readonly cdp: CdpSession;
  readonly refs: RefTable;
  readonly controller: CdpController;
  readonly platform: NodeJS.Platform;
  readonly input: InputTarget;
  private readonly useSharedTexture: boolean;
  private viewport: BrowserViewport;
  private state: BrowserTabState;
  private stateTimer: ReturnType<typeof setTimeout> | null = null;
  private httpStatus: number | undefined;
  private menus = new Map<string, ContextMenuParams>();
  private menuSeq = 0;
  private windowOpens: number[] = [];
  private readonly navigationStartListeners = new Set<() => void>();
  private readonly inPageNavigationListeners = new Set<() => void>();
  private readonly stopLoadingListeners = new Set<() => void>();
  private throttled = true;
  private recordingCaptureInFlight = false;
  private lastRecordingCaptureAt = 0;
  private siteNameSeq = 0;
  private destroyed = false;
  /** The monitor pages should see; applied before the first real page (see `prepareScreen`). */
  private readonly screenMetrics: ScreenMetrics | null;
  private screenPrep: Promise<void> | null = null;
  private screenPrepared = false;
  /** Loads currently waiting on `prepareScreen()`; hides the internal about:blank load lifecycle. */
  private pendingScreenLoads = 0;
  private loadSeq = 0;
  /** The renderer was started on about:blank; that entry is dropped once a real page commits. */
  private blankEntryPending = false;

  constructor(private readonly deps: BrowserTabHostDeps) {
    this.tabId = deps.tabId;
    this.platform = deps.platform;
    this.viewport = deps.viewport;
    this.refs = deps.refs;
    // Refs from the previous host's document are retired (STALE_REF), never re-pointed.
    this.refs.invalidate();
    this.useSharedTexture = deps.useSharedTexture;
    this.renderMode = deps.useSharedTexture ? 'gpu' : 'cpu';
    this.window = createBrowserHostWindow({
      session: deps.session,
      width: deps.viewport.width,
      height: deps.viewport.height,
      deviceScaleFactor: deps.viewport.scaleFactor,
      useSharedTexture: deps.useSharedTexture,
    });
    this.wc = this.window.webContents;
    this.paint = new PaintScheduler(this.wc, deps.frameRate);
    this.paint.setDemand('view', 0);
    const requestRepaint = () => this.paint.forceRepaint(this.useSharedTexture);
    this.transport = deps.useSharedTexture
      ? new SharedTextureFrameTransport({
          tabId: deps.tabId,
          scale: () => this.viewport.scaleFactor,
          onNeedRepaint: requestRepaint,
          ...(deps.onGpuError ? { onGpuError: deps.onGpuError } : {}),
        })
      : new CpuBitmapFrameTransport(() => this.viewport.scaleFactor, requestRepaint);
    this.cdp = new CdpSession(this.wc.debugger);
    this.input = tabInputTarget(this.wc, new FrameInputRouter(this.cdp, deps.platform));
    this.screenMetrics = deps.screenMetrics?.() ?? null;
    this.controller = new CdpController(this, deps.router);
    this.state = {
      tabId: deps.tabId,
      url: deps.initialUrl || BROWSER_BLANK_URL,
      title: sanitizeBrowserTitle(deps.initialTitle ?? ''),
      siteName: sanitizeBrowserSiteName(deps.initialSiteName ?? ''),
      faviconDataUrl: deps.initialFaviconDataUrl ?? null,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      ephemeral: deps.ephemeral,
      control: deps.arbiter.state(deps.tabId),
      crashed: false,
      lastError: null,
      blocked: null,
      audible: false,
      recording: deps.recorder.active,
      unloaded: false,
      renderMode: this.renderMode,
      viewport: { ...deps.viewport },
      createdBy: deps.createdBy,
      ...(deps.openerTabId ? { openerTabId: deps.openerTabId } : {}),
    };
    this.wire();
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  /** Device scale factor the page renders at; fixed for the life of the host window. */
  get scaleFactor(): number {
    return this.viewport.scaleFactor;
  }

  snapshotState(): BrowserTabState {
    return { ...this.state, control: this.deps.arbiter.state(this.tabId), viewport: { ...this.viewport } };
  }

  /** Load a URL the caller already policy-checked. */
  loadURL(url: string): Promise<void> {
    const seq = ++this.loadSeq;
    this.state.blocked = null;
    this.state.lastError = null;
    if (this.destroyed) return Promise.resolve();
    if (this.screenPrepared || !this.screenMetrics) {
      this.screenPrepared = true;
      return this.wc.loadURL(url);
    }
    return this.loadAfterScreenPrep(url, seq);
  }

  private async loadAfterScreenPrep(url: string, seq: number): Promise<void> {
    this.pendingScreenLoads++;
    let decremented = false;
    try {
      await this.prepareScreen();
      if (this.destroyed || seq !== this.loadSeq) return;
      this.pendingScreenLoads--;
      decremented = true;
      return await this.wc.loadURL(url);
    } finally {
      if (!decremented) {
        this.pendingScreenLoads--;
        if (this.pendingScreenLoads === 0 && !this.destroyed && !this.wc.isDestroyed() && !this.wc.isLoading() && this.state.loading) {
          this.state.loading = false;
          this.refreshHistory();
          this.scheduleState();
          for (const listener of this.stopLoadingListeners) listener();
        }
      }
    }
  }

  /** Restore a previously captured navigation stack (entries + scroll/form pageState). */
  async restoreHistory(history: SavedNavigationHistory): Promise<void> {
    this.state.blocked = null;
    this.state.lastError = null;
    // Electron only restores into a webContents that never loaded a page, so the override can't
    // come first here: the restored page sees the offscreen defaults, every later page the monitor.
    this.screenPrepared = true;
    this.screenPrep ??= Promise.resolve();
    const restored = this.wc.navigationHistory.restore({ entries: history.entries, index: history.index });
    if (this.screenMetrics) {
      void restored.then(
        () => this.applyScreenMetrics(),
        () => this.applyScreenMetrics(),
      );
    }
    return restored;
  }

  /**
   * Make pages see a real monitor instead of the offscreen view's own size at 0,0 (a headless
   * fingerprint Google's sign-in rejects). DevTools commands wait for a renderer, and one sent while
   * the first page loads lands after its scripts ran, so the renderer is started on about:blank,
   * the override applied, and the blank entry dropped when the real page commits. Overrides then
   * hold across navigations, including cross-site process swaps.
   */
  private prepareScreen(): Promise<void> {
    // Memoized: only a host's first load starts on about:blank (a restored host already set it).
    if (this.screenPrep) return this.screenPrep;
    if (!this.screenMetrics) {
      this.screenPrepared = true;
      this.screenPrep = Promise.resolve();
      return this.screenPrep;
    }
    this.screenPrep = (async () => {
      this.blankEntryPending = true;
      try {
        await this.wc.loadURL(BROWSER_BLANK_URL);
      } catch {
        this.blankEntryPending = false;
        this.screenPrepared = true;
        return;
      }
      await this.applyScreenMetrics();
      this.screenPrepared = true;
    })();
    return this.screenPrep;
  }

  private async applyScreenMetrics(): Promise<void> {
    if (!this.screenMetrics || this.destroyed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.cdp.setScreenMetrics(this.screenMetrics),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 2000); }),
      ]);
    } catch {
      // A page still loads without the override.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Drop the about:blank entry `prepareScreen` left, so Back never shows an empty page. */
  private dropBlankEntry(): void {
    this.blankEntryPending = false;
    try {
      const history = this.wc.navigationHistory;
      if (history.getActiveIndex() > 0 && history.getEntryAtIndex(0)?.url === BROWSER_BLANK_URL) {
        history.removeEntryAtIndex(0);
      }
    } catch {
      // torn down
    }
  }

  /** Snapshot the current navigation stack before deloading or rescaling this host. */
  captureHistory(): SavedNavigationHistory | null {
    if (this.destroyed || this.wc.isDestroyed()) return null;
    try {
      const history = this.wc.navigationHistory;
      return sanitizeSavedHistory(history.getAllEntries(), history.getActiveIndex());
    } catch {
      return null;
    }
  }

  canGoBack(): boolean {
    return !this.destroyed && !this.wc.isDestroyed() && this.wc.navigationHistory.canGoBack();
  }

  canGoForward(): boolean {
    return !this.destroyed && !this.wc.isDestroyed() && this.wc.navigationHistory.canGoForward();
  }

  history(action: 'back' | 'forward' | 'reload' | 'reload-hard' | 'stop'): void {
    const history = this.wc.navigationHistory;
    if (action === 'back' && history.canGoBack()) history.goBack();
    else if (action === 'forward' && history.canGoForward()) history.goForward();
    else if (action === 'reload') this.wc.reload();
    else if (action === 'reload-hard') this.wc.reloadIgnoringCache();
    else if (action === 'stop') this.wc.stop();
  }

  setViewport(viewport: BrowserViewport): void {
    const next = { ...viewport, scaleFactor: this.viewport.scaleFactor };
    if (next.width === this.viewport.width && next.height === this.viewport.height) return;
    this.viewport = next;
    this.window.setContentSize(next.width, next.height);
    this.transport.requestFullFrame();
    this.scheduleState();
  }

  /** Throttle background timers/rAF and free cached CPU frames when hidden; disable when active. */
  setBackgroundThrottling(throttled: boolean): void {
    if (this.destroyed || this.wc.isDestroyed() || this.throttled === throttled) return;
    this.throttled = throttled;
    try {
      this.wc.setBackgroundThrottling(throttled);
    } catch {
      // webContents torn down
    }
    if (throttled) {
      this.transport.releaseBufferedFrame();
      this.setFocused(false);
    }
  }

  /** Toggle native webContents focus and CDP focus emulation for carets/`:focus`. */
  setFocused(focused: boolean): void {
    if (this.destroyed || this.wc.isDestroyed()) return;
    if (focused) {
      try { this.wc.focus(); } catch { /* torn down */ }
    }
    void this.cdp.setFocusEmulation(focused).catch(() => undefined);
  }

  viewportCss(): { width: number; height: number } {
    return { width: this.viewport.width, height: this.viewport.height };
  }

  currentUrl(): string {
    return this.state.url;
  }

  title(): string {
    return this.state.title;
  }

  siteName(): string {
    return this.state.siteName;
  }

  faviconDataUrl(): string | null {
    return this.state.faviconDataUrl;
  }

  isAudible(): boolean {
    return this.state.audible;
  }

  lastHttpStatus(): number | undefined {
    return this.httpStatus;
  }

  isLoading(): boolean {
    return !this.destroyed && !this.wc.isDestroyed() && (this.pendingScreenLoads > 0 || this.wc.isLoading());
  }

  onNavigationStart(listener: () => void): () => void {
    this.navigationStartListeners.add(listener);
    return () => this.navigationStartListeners.delete(listener);
  }

  onInPageNavigation(listener: () => void): () => void {
    this.inPageNavigationListeners.add(listener);
    return () => this.inPageNavigationListeners.delete(listener);
  }

  onStopLoading(listener: () => void): () => void {
    this.stopLoadingListeners.add(listener);
    return () => this.stopLoadingListeners.delete(listener);
  }

  /** JPEG data URL of the current frame (dev-bridge preview, never used for the agent). */
  async capturePreview(): Promise<string | null> {
    this.paint.setDemand('preview', 2);
    try {
      const image = await this.wc.capturePage();
      return image.isEmpty() ? null : `data:image/jpeg;base64,${image.toJPEG(70).toString('base64')}`;
    } finally {
      this.paint.setDemand('preview', 0);
    }
  }

  /** Keep offscreen painting active while CDP captures an agent screenshot. */
  async withCapturePaint<T>(fn: () => Promise<T>): Promise<T> {
    this.paint.setDemand('capture', 2);
    try {
      return await fn();
    } finally {
      this.paint.setDemand('capture', 0);
    }
  }

  find(text: string, forward: boolean, findNext: boolean): void {
    if (!text) return this.stopFind();
    this.wc.findInPage(text.slice(0, 500), { forward, findNext });
  }

  stopFind(): void {
    this.wc.stopFindInPage('clearSelection');
  }

  /** Runs a context-menu action; returns a URL to open in a new tab when that is the action. */
  contextAction(menuId: string, action: BrowserContextAction, clipboardWrite: (text: string) => void): string | null {
    const params = this.menus.get(menuId);
    if (!params) return null;
    switch (action) {
      case 'back':
      case 'forward':
      case 'reload':
        this.history(action);
        return null;
      case 'cut':
        this.wc.cut();
        return null;
      case 'copy':
        this.wc.copy();
        return null;
      case 'paste':
        this.wc.paste();
        return null;
      case 'select-all':
        this.wc.selectAll();
        return null;
      case 'copy-link':
        if (params.linkURL) clipboardWrite(params.linkURL);
        return null;
      case 'copy-image-address':
        if (params.srcURL) clipboardWrite(params.srcURL);
        return null;
      case 'open-link-in-new-tab':
        return params.linkURL || null;
    }
  }

  setRecording(active: boolean): void {
    this.state.recording = active;
    this.scheduleState();
  }

  markBlocked(url: string, reason: string, actor: BrowserActor): void {
    this.state.blocked = { url: url.slice(0, 2048), reason, actor, at: Date.now() };
    this.scheduleState();
  }

  /** Control changed (lease, take-over): push immediately so the badge is never stale. */
  controlChanged(): void {
    this.scheduleState(true);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.cleanupResources();
    if (!this.window.isDestroyed()) this.window.destroy();
  }

  private cleanupResources(): void {
    this.destroyed = true;
    if (this.stateTimer) {
      clearTimeout(this.stateTimer);
      this.stateTimer = null;
    }
    this.transport.dispose();
    this.cdp.dispose();
    this.navigationStartListeners.clear();
    this.inPageNavigationListeners.clear();
    this.stopLoadingListeners.clear();
    this.menus.clear();
    void this.deps.recorder.close();
  }

  private sampleRecordingFrameAsync(): void {
    const now = Date.now();
    if (
      this.destroyed ||
      this.wc.isDestroyed() ||
      this.recordingCaptureInFlight ||
      now - this.lastRecordingCaptureAt < this.deps.recordingFrameIntervalMs()
    ) {
      return;
    }
    this.recordingCaptureInFlight = true;
    this.lastRecordingCaptureAt = now;
    void this.wc
      .capturePage()
      .then((captured) => {
        if (!this.destroyed && this.deps.recorder.active && !captured.isEmpty()) {
          this.deps.recorder.sampleFrame(captured);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.recordingCaptureInFlight = false;
      });
  }

  private scheduleState(immediate = false): void {
    if (this.destroyed) return;
    if (immediate) {
      if (this.stateTimer) clearTimeout(this.stateTimer);
      this.stateTimer = null;
      this.deps.emitState(this.snapshotState());
      return;
    }
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      if (!this.destroyed) this.deps.emitState(this.snapshotState());
    }, STATE_COALESCE_MS);
  }

  private actor(): BrowserActor {
    return this.deps.arbiter.state(this.tabId).mode;
  }

  /** Re-read the site's short name; a result for a page the tab has since left is dropped. */
  private refreshSiteName(): void {
    const seq = ++this.siteNameSeq;
    const pageUrl = this.state.url;
    if (!originOf(pageUrl)) return;
    void readSiteName(this.wc, this.deps.session, this.actor()).then((name) => {
      if (this.destroyed || seq !== this.siteNameSeq || originOf(this.state.url) !== originOf(pageUrl)) return;
      // Keep a known name when a same-site page declares none (e.g. a bare error or redirect page).
      if (!name || name === this.state.siteName) return;
      this.state.siteName = name;
      this.scheduleState();
    });
  }

  private refreshHistory(): void {
    const history = this.wc.navigationHistory;
    this.state.canGoBack = history.canGoBack();
    this.state.canGoForward = history.canGoForward();
  }

  private guardNavigation(event: { preventDefault(): void }, url: string, subframe: boolean): void {
    const actor = this.actor();
    const verdict = checkNavigationSync(url, actor, { subframe });
    if (verdict.allowed === false) {
      event.preventDefault();
      if (!subframe) this.markBlocked(url, verdict.reason, actor);
    }
  }

  private wire(): void {
    const wc = this.wc;
    wc.setWebRTCIPHandlingPolicy('default_public_interface_only');
    wc.setWindowOpenHandler(({ url, disposition }) => {
      const now = Date.now();
      this.windowOpens = this.windowOpens.filter((t) => now - t < WINDOW_OPEN_LIMIT.windowMs);
      if (this.windowOpens.length >= WINDOW_OPEN_LIMIT.count) return { action: 'deny' };
      const actor = this.actor();
      const foreground = disposition === 'foreground-tab' || disposition === 'new-window';
      const verdict = checkNavigationSync(url, actor);
      if (verdict.allowed === true) {
        this.windowOpens.push(now);
        // Agent-driven pages keep plain tabs: they need DNS checks, and the agent can't see a window.
        const { openPopupWindow } = this.deps;
        if (disposition === 'new-window' && actor === 'user' && openPopupWindow && this.deps.canOpenPopupWindow?.()) {
          return {
            action: 'allow',
            // The tab manager closes it with its tab; Electron's own rule would also close it when
            // the opener merely swaps renderer processes.
            outlivesOpener: true,
            overrideBrowserWindowOptions: { show: false, webPreferences: contentWebPreferences() },
            createWindow: (options) => openPopupWindow(options),
          };
        }
        this.deps.onWindowOpen(verdict.url, foreground);
      } else if (verdict.allowed === 'needs-dns') {
        // Agent tabs resolve hostnames first: deny the native window, open the tab once DNS passes.
        this.windowOpens.push(now);
        void checkNavigation(url, actor).then((resolved) => {
          if (resolved.allowed && !this.destroyed) this.deps.onWindowOpen(resolved.url, foreground);
        }, () => undefined);
      }
      return { action: 'deny' };
    });
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('will-prevent-unload', (event) => event.preventDefault());
    wc.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault();
      callback('');
    });
    wc.on('will-navigate', (details) => this.guardNavigation(details, details.url, !details.isMainFrame));
    wc.on('will-frame-navigate', (details) => this.guardNavigation(details, details.url, !details.isMainFrame));
    wc.on('will-redirect', (details) => this.guardNavigation(details, details.url, !details.isMainFrame));
    wc.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      if (this.pendingScreenLoads > 0 && details.url === BROWSER_BLANK_URL) return;
      this.refs.invalidate();
      for (const listener of this.navigationStartListeners) listener();
    });
    wc.on('did-start-loading', () => {
      this.state.loading = true;
      this.scheduleState();
    });
    wc.on('did-stop-loading', () => {
      if (this.pendingScreenLoads > 0) return;
      this.state.loading = false;
      this.refreshHistory();
      this.scheduleState();
      for (const listener of this.stopLoadingListeners) listener();
    });
    wc.on('did-navigate', (_event, url, httpResponseCode) => {
      // The about:blank that only started the renderer is not a page the tab ever showed.
      if (this.blankEntryPending) {
        if (url === BROWSER_BLANK_URL) return;
        this.dropBlankEntry();
      }
      // Same-site navigations keep the short name so the tab label does not flicker to the host.
      if (originOf(url) !== originOf(this.state.url)) this.state.siteName = '';
      this.state.url = url;
      this.state.faviconDataUrl = null;
      this.state.crashed = false;
      this.httpStatus = httpResponseCode > 0 ? httpResponseCode : undefined;
      this.refreshHistory();
      this.scheduleState();
      if (this.deps.recorder.active) {
        this.deps.recorder.record({ kind: 'navigation', url, ...(this.httpStatus ? { httpStatus: this.httpStatus } : {}) });
      }
    });
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      this.state.url = url;
      this.refreshHistory();
      this.scheduleState();
      for (const listener of this.inPageNavigationListeners) listener();
    });
    wc.on('dom-ready', () => this.refreshSiteName());
    wc.on('page-title-updated', (_event, title) => {
      this.state.title = sanitizeBrowserTitle(title);
      this.scheduleState();
    });
    wc.on('page-favicon-updated', (_event, favicons) => {
      const first = favicons.find((u) => /^https?:/i.test(u));
      if (!first) return;
      const pageUrl = this.state.url;
      const actor = this.actor();
      void fetchFaviconDataUrl(this.deps.session, first, actor).then((dataUrl) => {
        if (this.destroyed || this.state.url !== pageUrl) return;
        this.state.faviconDataUrl = dataUrl;
        this.scheduleState();
      });
    });
    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 ERR_ABORTED: superseded navigation or a download.
      if (!isMainFrame || errorCode === -3) return;
      this.state.lastError = { code: errorCode, description: errorDescription.slice(0, 200), url: validatedURL.slice(0, 2048) };
      this.scheduleState();
    });
    wc.on('render-process-gone', () => {
      this.state.crashed = true;
      this.state.loading = false;
      this.scheduleState(true);
    });
    wc.on('audio-state-changed', () => {
      this.state.audible = wc.isCurrentlyAudible();
      this.scheduleState();
      this.deps.onAudioChange?.();
    });
    wc.on('cursor-changed', (_event, type) => this.deps.emitCursor(type));
    wc.on('found-in-page', (_event, result) => {
      this.deps.emitFindResult({
        tabId: this.tabId,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate,
      });
    });
    wc.on('context-menu', (_event, params) => {
      if (this.actor() === 'agent') return;
      const menuId = String(++this.menuSeq);
      this.menus.clear();
      this.menus.set(menuId, params);
      this.deps.emitContextMenu({
        tabId: this.tabId,
        menuId,
        x: params.x,
        y: params.y,
        linkUrl: /^https?:/i.test(params.linkURL) ? params.linkURL.slice(0, 2048) : '',
        srcUrl: /^https?:/i.test(params.srcURL) ? params.srcURL.slice(0, 2048) : '',
        mediaType: params.mediaType,
        selectionText: params.selectionText.slice(0, 200),
        isEditable: params.isEditable,
        editFlags: {
          canCut: params.editFlags.canCut,
          canCopy: params.editFlags.canCopy,
          canPaste: params.editFlags.canPaste,
          canSelectAll: params.editFlags.canSelectAll,
        },
      });
    });
    wc.on('paint', (event, dirty: Rectangle, image: NativeImage) => {
      this.transport.onPaint(dirty, image, event.texture);
      if (this.deps.recorder.active) {
        if (!image.isEmpty()) this.deps.recorder.sampleFrame(image);
        else this.sampleRecordingFrameAsync();
      }
    });
    this.window.on('closed', () => {
      if (!this.destroyed) {
        this.cleanupResources();
      }
      this.deps.onDestroyed();
    });
  }
}
