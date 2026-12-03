/**
 * All integrated-browser tabs. Tabs are cheap records until something needs pixels or CDP; the
 * hidden host window is created lazily (restoring ten persisted tabs spawns no renderers),
 * background tabs are immediately throttled, and idle or excess background tabs are deloaded
 * (preserving URL, title, favicon and full navigation history) so memory stays bounded.
 */
import { MessageChannelMain, type BrowserWindow, type BrowserWindowConstructorOptions, type WebContents, type WebFrameMain } from 'electron';
import {
  BROWSER_IPC,
  type BrowserCaptureRect,
  type BrowserContextAction,
  type BrowserControlAction,
  type BrowserCreateTabRequest,
  type BrowserHistoryAction,
  type BrowserScreenshotCaptureEvent,
  type BrowserTabOpenedEvent,
  type BrowserTabState,
  type BrowserViewport,
} from '../../shared/browser/browser-ipc';
import type { BrowserInputEvent } from '../../shared/browser/browser-input';
import type { BrowserSettings } from '../../shared/browser/browser-settings';
import { isBrowserTabUuid } from '../../shared/browser/browser-tab-id';
import { BROWSER_BLANK_URL, normalizeBrowserUrl, resolveAddressBarInput, sanitizeBrowserTitle } from '../../shared/browser/browser-url';
import { randomUUID } from 'node:crypto';
import { disableGpuSharedTextureForSession, isGpuSharedTextureSupported } from './browser-host-window';
import { BrowserSessionRegistry } from './browser-session';
import type { BrowserTabLookup, BrowserTabRef } from './browser-tab-lookup';
import { BrowserTabHost, clampViewport, type BrowserTabHostDeps, type SavedNavigationHistory } from './browser-tab-host';
import type { ScreenMetrics } from './cdp/cdp-session';
import { RefTable } from './cdp/element-refs';
import { ControlArbiter } from './input/control-arbiter';
import { InputRouter } from './input/input-router';
import { checkNavigationSync } from './navigation-policy';
import { NOOP_RECORDER, type BrowserRecorder, type BrowserRecorderFactory } from './recording/recorder';
import { browserUserAgent } from './user-agent';

export const MAX_BROWSER_TABS = 20;
/** Page popup windows open at once, across all tabs. */
export const MAX_POPUP_WINDOWS = 4;

export interface BrowserTabManagerDeps {
  settings(): BrowserSettings;
  /** main → renderer push to the main window. */
  push(channel: string, payload: unknown): void;
  /** False once the main window is gone (no viewer can ever show a tab). */
  canCreateTabs(): boolean;
  recorders: BrowserRecorderFactory;
  platform: NodeJS.Platform;
  clipboardWrite(text: string): void;
  /** Injectable clock for deterministic tests; defaults to `Date.now`. */
  now?: () => number;
  /** Optional host factory for unit tests without spawning real Chromium windows. */
  createHost?: (deps: BrowserTabHostDeps) => BrowserTabHost;
  /** Optional GPU capability probe for unit tests. */
  gpuSupported?: (settingEnabled: boolean) => boolean;
  /** Mirror the tab UA into Electron's app-wide fallback so workers report it too (production only). */
  applyAppUserAgent?: (ua: string) => void;
  /** The monitor and window position tabs report to pages (production: the app window's display). */
  screenMetrics?: () => ScreenMetrics | null;
  /** Open a page popup as a real window (production: `createBrowserPopupWindow`); absent, popups are tabs. */
  createPopupWindow?: (options: BrowserWindowConstructorOptions, hooks: { onWindowOpen(url: string): void }) => BrowserWindow;
}

interface TabRecord {
  tabId: string;
  url: string;
  title: string;
  siteName: string;
  faviconDataUrl: string | null;
  savedHistory: SavedNavigationHistory | null;
  ephemeral: boolean;
  /** Family id requested (e.g. inherited from an ephemeral opener before first load). */
  desiredFamilyId?: string;
  /** Family id actually ref-counted in `BrowserSessionRegistry` for this tab (released once on close). */
  acquiredFamilyId?: string;
  createdBy: BrowserTabState['createdBy'];
  openerTabId?: string;
  host: BrowserTabHost | null;
  viewport: BrowserViewport;
  viewEpoch: number;
  visible: boolean;
  lastActiveAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  recorder: BrowserRecorder;
  /** Agent element refs outlive hosts so a ref from before a deload/rebuild can never alias. */
  refs: RefTable;
  /** A scale/GPU rebuild was deferred because an agent action was running; redo it when idle. */
  rebuildPending: boolean;
}

export type BrowserManagerResult<T = unknown> = { ok: true; value: T } | { ok: false; error: string };

export interface AttachViewOptions {
  /** Viewer preload registered Electron's `sharedTexture` receiver and can consume GPU VideoFrames. */
  supportsSharedTexture?: boolean;
}

export interface EnsureHostOptions {
  /** Skip loading `record.url` / restoring saved history because the caller will immediately navigate. */
  skipInitialLoad?: boolean;
  /** Override GPU shared-texture preference (e.g. `false` for viewers without a sharedTexture receiver). */
  preferSharedTexture?: boolean;
}

export class BrowserTabManager implements BrowserTabLookup {
  readonly arbiter = new ControlArbiter();
  readonly router: InputRouter;
  readonly sessions: BrowserSessionRegistry;
  private readonly tabs = new Map<string, TabRecord>();
  private readonly byContentsId = new Map<number, string>();
  private readonly agentBusyCounts = new Map<string, number>();
  /** Popup windows by opener tab; they close with the opener's page. */
  private readonly popupWindows = new Map<string, Set<BrowserWindow>>();
  private readonly now: () => number;
  private readonly createHost: (deps: BrowserTabHostDeps) => BrowserTabHost;
  private readonly gpuSupported: (settingEnabled: boolean) => boolean;
  private epochSeq = 0;
  private screenshotSeq = 0;

  constructor(private readonly deps: BrowserTabManagerDeps) {
    this.now = deps.now ?? Date.now;
    this.createHost = deps.createHost ?? ((hostDeps) => new BrowserTabHost(hostDeps));
    this.gpuSupported = deps.gpuSupported ?? isGpuSharedTextureSupported;
    this.router = new InputRouter({
      arbiter: this.arbiter,
      platform: deps.platform,
      recorder: (tabId) => this.tabs.get(tabId)?.recorder ?? null,
      includeTypedText: () => deps.settings().recording.includeTypedText,
      onAgentPointer: (tabId, pointer) => deps.push(BROWSER_IPC.agentPointer, { tabId, ...pointer }),
    });
    this.sessions = new BrowserSessionRegistry({
      tabs: this,
      userAgent: () => browserUserAgent(deps.settings().userAgent),
      ...(deps.applyAppUserAgent ? { applyAppUserAgent: deps.applyAppUserAgent } : {}),
      recordNetwork: () => deps.settings().recording.enabled,
      recorderFor: (tabId) => {
        const recorder = this.tabs.get(tabId)?.recorder;
        return recorder?.active ? recorder : null;
      },
      pushPermission: (request) => deps.push(BROWSER_IPC.permissionRequest, request),
      pushDownload: (event) => deps.push(BROWSER_IPC.download, event),
      notify: (notice) => deps.push(BROWSER_IPC.notice, notice),
      onBlocked: (tabId, url, reason, actor) => this.tabs.get(tabId)?.host?.markBlocked(url, reason, actor),
      onTabActivityChange: (tabId) => {
        const record = this.tabs.get(tabId);
        if (record) this.syncHostActivity(record);
      },
    });
    this.arbiter.onChange((tabId) => {
      const record = this.tabs.get(tabId);
      if (!record) return;
      if (this.arbiter.state(tabId).mode === 'agent') {
        this.sessions.permissions.denyForTab(tabId);
        record.lastActiveAt = this.now();
      }
      this.syncHostActivity(record);
      if (record.host) record.host.controlChanged();
      else this.pushState(record);
      if (record.recorder.active) record.recorder.record({ kind: 'control', control: this.arbiter.state(tabId) });
    });
  }

  // ---- BrowserTabLookup -------------------------------------------------------------------

  tabForWebContents(contents: WebContents | null | undefined): BrowserTabRef | null {
    if (!contents) return null;
    const tabId = this.byContentsId.get(contents.id);
    return tabId ? { tabId, actor: this.arbiter.state(tabId).mode } : null;
  }

  // ---- tabs ---------------------------------------------------------------------------------

  has(tabId: string): boolean {
    return this.tabs.has(tabId);
  }

  /** Number of tabs currently backed by a live Chromium host window. */
  liveHostCount(): number {
    let count = 0;
    for (const r of this.tabs.values()) {
      if (r.host && !r.host.isDestroyed) count++;
    }
    return count;
  }

  getState(tabId: string): BrowserTabState | null {
    const record = this.tabs.get(tabId);
    return record ? this.stateOf(record) : null;
  }

  listTabs(): BrowserTabState[] {
    return [...this.tabs.values()].map((r) => this.stateOf(r));
  }

  /** Notify the renderer viewer that an agent screenshot was just captured for subtle visual feedback. */
  notifyScreenshotCapture(tabId: string, opts: { rect?: BrowserCaptureRect; fullPage: boolean }): void {
    if (!this.tabs.has(tabId)) return;
    const event: BrowserScreenshotCaptureEvent = {
      tabId,
      fullPage: opts.fullPage,
      seq: ++this.screenshotSeq,
      ...(opts.rect ? { rect: opts.rect } : {}),
    };
    this.deps.push(BROWSER_IPC.screenshotCapture, event);
  }

  /** Pin/unpin a tab while an agent operation (such as snapshot) is running so it cannot auto-unload mid-call. */
  setAgentBusy(tabId: string, busy: boolean): void {
    const prev = this.agentBusyCounts.get(tabId) ?? 0;
    const next = busy ? prev + 1 : Math.max(0, prev - 1);
    if (next > 0) this.agentBusyCounts.set(tabId, next);
    else this.agentBusyCounts.delete(tabId);
    const record = this.tabs.get(tabId);
    if (record) {
      if (busy) record.lastActiveAt = this.now();
      if (next === 0 && record.rebuildPending) this.runDeferredRebuild(record);
      this.syncHostActivity(record);
    }
  }

  /** Register a tab (idempotent on `tabId`). The host is created on first view or agent use. */
  createTab(req: BrowserCreateTabRequest, createdBy: BrowserTabState['createdBy'] = 'user', extra: { openerTabId?: string; familyId?: string } = {}): BrowserManagerResult<BrowserTabState> {
    if (!isBrowserTabUuid(req.tabId)) return { ok: false, error: 'Invalid tab id.' };
    const existing = this.tabs.get(req.tabId);
    if (existing) return { ok: true, value: this.stateOf(existing) };
    if (!this.deps.canCreateTabs()) return { ok: false, error: 'The main window is not available.' };
    if (this.tabs.size >= MAX_BROWSER_TABS) return { ok: false, error: `At most ${MAX_BROWSER_TABS} browser tabs can be open.` };
    const settings = this.deps.settings();
    const url = req.url ? normalizeBrowserUrl(req.url) : settings.homepage;
    if (!url) return { ok: false, error: 'Invalid address.' };
    const viewport = clampViewport(req.viewport ?? { ...settings.agentViewport, scaleFactor: 1 }, settings.maxDeviceScaleFactor);
    const record: TabRecord = {
      tabId: req.tabId,
      url,
      title: sanitizeBrowserTitle(req.title),
      siteName: '',
      faviconDataUrl: null,
      savedHistory: null,
      ephemeral: req.ephemeral === true,
      createdBy,
      host: null,
      viewport,
      viewEpoch: 0,
      visible: false,
      lastActiveAt: this.now(),
      idleTimer: null,
      recorder: NOOP_RECORDER,
      refs: new RefTable(),
      rebuildPending: false,
      ...(extra.openerTabId ? { openerTabId: extra.openerTabId } : {}),
      ...(extra.familyId ? { desiredFamilyId: extra.familyId } : {}),
    };
    this.tabs.set(req.tabId, record);
    return { ok: true, value: this.stateOf(record) };
  }

  /** Open a tab the renderer did not ask for (page popup, agent, context menu) and announce it. */
  openTab(url: string, createdBy: 'agent' | 'page', opts: { openerTabId?: string; foreground?: boolean; viewport?: BrowserViewport } = {}): BrowserManagerResult<BrowserTabState> {
    const opener = opts.openerTabId ? this.tabs.get(opts.openerTabId) : undefined;
    const viewport = opts.viewport ?? opener?.viewport;
    const request: BrowserCreateTabRequest = { tabId: randomUUID(), url };
    if (opener?.ephemeral) request.ephemeral = true;
    if (viewport) request.viewport = viewport;
    const familyId = opener?.acquiredFamilyId ?? opener?.desiredFamilyId;
    // A private tab's popups share its in-memory profile (same logins, still never persisted).
    const created = this.createTab(request, createdBy, {
      ...(opener ? { openerTabId: opener.tabId } : {}),
      ...(familyId ? { familyId } : {}),
    });
    if (!created.ok) return created;
    const event: BrowserTabOpenedEvent = {
      tab: created.value,
      ...(opener ? { openerTabId: opener.tabId } : {}),
      foreground: opts.foreground === true,
    };
    this.deps.push(BROWSER_IPC.tabOpened, event);
    return created;
  }

  /** Whether one more page popup window may open. */
  canOpenPopupWindow(): boolean {
    if (!this.deps.createPopupWindow || !this.deps.canCreateTabs()) return false;
    let open = 0;
    for (const set of this.popupWindows.values()) open += set.size;
    return open < MAX_POPUP_WINDOWS;
  }

  /** Number of popup windows `openerTabId` has open. */
  popupWindowCount(openerTabId: string): number {
    return this.popupWindows.get(openerTabId)?.size ?? 0;
  }

  /** Show a page popup in its own window; returns its webContents for Electron's `createWindow`. */
  private openPopupWindow(openerTabId: string, options: BrowserWindowConstructorOptions): WebContents {
    const create = this.deps.createPopupWindow;
    if (!create) throw new Error('Popup windows are not available.');
    const win = create(options, {
      onWindowOpen: (url) => {
        if (this.tabs.has(openerTabId)) this.openTab(url, 'page', { openerTabId, foreground: true });
      },
    });
    let set = this.popupWindows.get(openerTabId);
    if (!set) {
      set = new Set();
      this.popupWindows.set(openerTabId, set);
    }
    set.add(win);
    const opener = this.tabs.get(openerTabId);
    if (opener) {
      opener.lastActiveAt = this.now();
      this.clearIdleTimer(opener);
    }
    win.once('closed', () => {
      const live = this.popupWindows.get(openerTabId);
      live?.delete(win);
      if (live && live.size === 0) this.popupWindows.delete(openerTabId);
      const record = this.tabs.get(openerTabId);
      // The opener may deload again now that nothing depends on its page.
      if (record) {
        record.lastActiveAt = this.now();
        this.scheduleIdleUnload(record);
      }
    });
    return win.webContents;
  }

  private closePopupWindows(openerTabId: string): void {
    const set = this.popupWindows.get(openerTabId);
    if (!set) return;
    this.popupWindows.delete(openerTabId);
    for (const win of set) {
      if (!win.isDestroyed()) win.destroy();
    }
  }

  /**
   * Deload a tab's Chromium host to reclaim RAM/VRAM while keeping the tab in the tab bar
   * (URL, title, favicon and full navigation history are preserved and restored on wake).
   */
  unloadTab(tabId: string, opts: { force?: boolean } = {}): boolean {
    const record = this.tabs.get(tabId);
    if (!record || !record.host || record.host.isDestroyed) return false;
    if (!opts.force && !this.canAutoUnload(record)) return false;
    this.dropHost(record, { notifyViewer: true });
    if (opts.force) this.sessions.permissions.denyForTab(tabId);
    this.pushState(record);
    return true;
  }

  closeTab(tabId: string): boolean {
    const record = this.tabs.get(tabId);
    if (!record) return false;
    this.clearIdleTimer(record);
    this.closePopupWindows(tabId);
    this.tabs.delete(tabId);
    this.agentBusyCounts.delete(tabId);
    this.sessions.permissions.denyForTab(tabId);
    this.arbiter.forget(tabId);
    this.router.forgetTab(tabId);
    if (record.host) {
      this.byContentsId.delete(record.host.wc.id);
      record.host.destroy();
    }
    record.savedHistory = null;
    if (record.acquiredFamilyId) {
      this.sessions.releaseEphemeral(record.acquiredFamilyId);
      record.acquiredFamilyId = undefined;
    }
    this.deps.push(BROWSER_IPC.tabClosed, { tabId });
    return true;
  }

  /** Close every tab not in `keep` (workspace switch). */
  releaseTabsNotIn(keep: ReadonlySet<string>): void {
    for (const tabId of [...this.tabs.keys()]) {
      if (!keep.has(tabId)) this.closeTab(tabId);
    }
  }

  destroyAll(): void {
    for (const tabId of [...this.tabs.keys()]) this.closeTab(tabId);
    this.sessions.permissions.denyAll();
  }

  /** The live host, creating it (and loading or restoring the tab's page) when needed. */
  ensureHost(tabId: string, opts: EnsureHostOptions = {}): BrowserTabHost | null {
    const record = this.tabs.get(tabId);
    if (!record) return null;
    record.lastActiveAt = this.now();
    if (record.host && !record.host.isDestroyed) {
      this.clearIdleTimer(record);
      return record.host;
    }
    const settings = this.deps.settings();
    let ses;
    if (record.ephemeral) {
      ses = record.acquiredFamilyId ? this.sessions.getEphemeral(record.acquiredFamilyId) : null;
      if (!ses) {
        const acquired = this.sessions.acquireEphemeral(record.desiredFamilyId);
        record.acquiredFamilyId = acquired.familyId;
        record.desiredFamilyId = acquired.familyId;
        ses = acquired.ses;
      }
    } else {
      ses = this.sessions.persistent();
    }
    const useSharedTexture =
      opts.preferSharedTexture === false ? false : this.gpuSupported(settings.hardwareAcceleration);
    record.recorder = settings.recording.enabled ? this.deps.recorders.forTab(tabId) : NOOP_RECORDER;
    const host = this.createHost({
      tabId,
      session: ses,
      ephemeral: record.ephemeral,
      createdBy: record.createdBy,
      ...(record.openerTabId ? { openerTabId: record.openerTabId } : {}),
      initialUrl: record.url,
      initialTitle: record.title,
      initialSiteName: record.siteName,
      initialFaviconDataUrl: record.faviconDataUrl,
      viewport: record.viewport,
      refs: record.refs,
      ...(this.deps.screenMetrics ? { screenMetrics: this.deps.screenMetrics } : {}),
      useSharedTexture,
      frameRate: () => this.deps.settings().frameRate,
      recordingFrameIntervalMs: () => this.deps.settings().recording.frameIntervalMs,
      arbiter: this.arbiter,
      router: this.router,
      recorder: record.recorder,
      platform: this.deps.platform,
      emitState: (state) => {
        const live = this.tabs.get(tabId);
        if (live) {
          live.url = state.url;
          live.title = state.title;
          live.siteName = state.siteName;
          live.faviconDataUrl = state.faviconDataUrl;
        }
        this.deps.push(BROWSER_IPC.tabState, state);
      },
      emitCursor: (cursor) => this.deps.push(BROWSER_IPC.cursor, { tabId, cursor }),
      emitContextMenu: (event) => this.deps.push(BROWSER_IPC.contextMenu, event),
      emitFindResult: (result) => this.deps.push(BROWSER_IPC.findResult, result),
      onWindowOpen: (url, foreground) => {
        this.openTab(url, 'page', { openerTabId: tabId, foreground });
      },
      ...(this.deps.createPopupWindow
        ? {
            canOpenPopupWindow: () => this.canOpenPopupWindow(),
            openPopupWindow: (options: BrowserWindowConstructorOptions) => this.openPopupWindow(tabId, options),
          }
        : {}),
      onAudioChange: () => {
        const live = this.tabs.get(tabId);
        if (live) this.syncHostActivity(live);
      },
      onGpuError: () => this.handleGpuFallback(tabId, host),
      onDestroyed: () => {
        const live = this.tabs.get(tabId);
        if (live?.host === host) {
          this.clearIdleTimer(live);
          live.host = null;
          this.byContentsId.delete(host.wc.id);
          this.closePopupWindows(tabId);
        }
      },
    });
    record.host = host;
    this.byContentsId.set(host.wc.id, tabId);
    this.enforceLiveHostLimit(tabId);
    this.syncHostActivity(record);
    if (!opts.skipInitialLoad) {
      const saved = record.savedHistory;
      record.savedHistory = null;
      const verdict = checkNavigationSync(record.url, 'user');
      const fallbackUrl = verdict.allowed === true ? verdict.url : BROWSER_BLANK_URL;
      if (saved && saved.entries.length > 0) {
        void host.restoreHistory(saved).catch(() => {
          if (!host.isDestroyed) void host.loadURL(fallbackUrl).catch(() => undefined);
        });
      } else {
        void host.loadURL(fallbackUrl).catch(() => undefined);
      }
    }
    return host;
  }

  // ---- view (renderer) ----------------------------------------------------------------------

  /** Stream frames of `tabId` to `viewer` (GPU shared texture when supported, else CPU MessagePort). */
  attachView(
    tabId: string,
    viewer: Pick<WebContents, 'postMessage'> & { mainFrame?: WebFrameMain },
    viewport: BrowserViewport,
    visible: boolean,
    opts: AttachViewOptions = {},
  ): BrowserManagerResult<{ epoch: number; state: BrowserTabState }> {
    const record = this.tabs.get(tabId);
    if (!record) return { ok: false, error: 'Unknown tab.' };
    const settings = this.deps.settings();
    const wanted = clampViewport(viewport, settings.maxDeviceScaleFactor);
    const sharedFrame = opts.supportsSharedTexture === true ? viewer.mainFrame : undefined;
    const wantSharedTexture = Boolean(sharedFrame) && this.gpuSupported(settings.hardwareAcceleration);

    // Offscreen rendering fixes scaleFactor and useSharedTexture when the host is created, so a
    // display scale change or GPU/CPU viewer mismatch recreates the host while preserving history.
    // Never mid agent action: that would silently replace the page it is acting on.
    if (record.host && !record.host.isDestroyed) {
      const scaleChanged = Math.abs(record.host.scaleFactor - wanted.scaleFactor) > 0.01;
      const gpuMismatch = record.host.renderMode === 'gpu' && !wantSharedTexture;
      if (scaleChanged || gpuMismatch) {
        if (this.isAgentBusy(tabId)) record.rebuildPending = true;
        else this.dropHost(record, { notifyViewer: false });
      }
    }
    if (!record.host) record.viewport = wanted;
    const host = this.ensureHost(tabId, { preferSharedTexture: wantSharedTexture });
    if (!host) return { ok: false, error: 'Unknown tab.' };
    record.viewport = { ...wanted, scaleFactor: host.scaleFactor };
    host.setViewport(record.viewport);
    const epoch = ++this.epochSeq;
    record.viewEpoch = epoch;
    const { port1, port2 } = new MessageChannelMain();
    try {
      viewer.postMessage(BROWSER_IPC.framePort, { tabId, epoch }, [port2]);
    } catch {
      port1.close();
      return { ok: false, error: 'The viewer is gone.' };
    }
    host.transport.attach(port1, epoch, host.renderMode === 'gpu' ? sharedFrame : undefined);
    this.setVisible(tabId, visible);
    return { ok: true, value: { epoch, state: host.snapshotState() } };
  }

  detachView(tabId: string, epoch: number): void {
    const record = this.tabs.get(tabId);
    if (!record || record.viewEpoch !== epoch) return;
    record.viewEpoch = 0;
    record.visible = false;
    record.lastActiveAt = this.now();
    record.host?.transport.detach();
    record.host?.paint.setDemand('view', 0);
    this.syncHostActivity(record);
  }

  setVisible(tabId: string, visible: boolean): void {
    const record = this.tabs.get(tabId);
    if (!record) return;
    record.visible = visible;
    record.lastActiveAt = this.now();
    const host = record.host;
    if (!host || host.isDestroyed) return;
    const started = host.paint.setDemand('view', visible ? this.deps.settings().frameRate : 0);
    host.paint.setDemand('recorder', record.recorder.active ? 2 : 0);
    this.syncHostActivity(record);
    // If startPainting() just ran, Chromium is already producing a fresh frame (GPU or CPU).
    // Otherwise (already painting or CPU cached bitmap), explicitly request a full frame.
    if (visible && (!started || host.renderMode === 'cpu')) {
      host.transport.requestFullFrame();
    }
  }

  setViewport(tabId: string, viewport: BrowserViewport): void {
    const record = this.tabs.get(tabId);
    if (!record) return;
    record.viewport = clampViewport({ ...viewport, scaleFactor: record.viewport.scaleFactor }, this.deps.settings().maxDeviceScaleFactor);
    record.host?.setViewport(record.viewport);
  }

  setUserFocus(tabId: string, focused: boolean): void {
    const record = this.tabs.get(tabId);
    const host = record?.host;
    if (!record || !host || host.isDestroyed) return;
    if (focused) record.lastActiveAt = this.now();
    host.setFocused(focused);
  }

  dispatchUserInput(tabId: string, event: BrowserInputEvent): void {
    const record = this.tabs.get(tabId);
    const host = record?.host;
    if (!record || !host || host.isDestroyed) return;
    record.lastActiveAt = this.now();
    void this.router.dispatchUser(tabId, host.input, event).catch(() => undefined);
  }

  // ---- user commands ----------------------------------------------------------------------

  navigateFromAddressBar(tabId: string, text: string): BrowserManagerResult<{ url: string }> {
    const record = this.tabs.get(tabId);
    if (!record) return { ok: false, error: 'Unknown tab.' };
    const resolved = resolveAddressBarInput(text, this.deps.settings().searchUrlTemplate);
    if (resolved.kind === 'blocked') return { ok: false, error: resolved.reason };
    const verdict = checkNavigationSync(resolved.url, this.arbiter.state(tabId).mode);
    if (verdict.allowed === false) return { ok: false, error: verdict.reason };
    record.lastActiveAt = this.now();
    const live = record.host && !record.host.isDestroyed ? record.host : null;
    record.url = resolved.url;
    record.savedHistory = null;
    if (live) void live.loadURL(resolved.url).catch(() => undefined);
    else this.ensureHost(tabId);
    return { ok: true, value: { url: resolved.url } };
  }

  history(tabId: string, action: BrowserHistoryAction): boolean {
    const record = this.tabs.get(tabId);
    if (!record) return false;
    record.lastActiveAt = this.now();
    const host = record.host && !record.host.isDestroyed ? record.host : null;
    if (host) {
      host.history(action);
      return true;
    }
    // Wake a deloaded tab on reload or saved back/forward navigation.
    if (action === 'stop') return true;
    if (action === 'back') {
      if (!record.savedHistory || record.savedHistory.index <= 0) return false;
      record.savedHistory.index--;
      const target = record.savedHistory.entries[record.savedHistory.index];
      if (target) {
        record.url = target.url;
        record.title = target.title;
      }
      this.ensureHost(tabId);
      return true;
    }
    if (action === 'forward') {
      if (!record.savedHistory || record.savedHistory.index >= record.savedHistory.entries.length - 1) return false;
      record.savedHistory.index++;
      const target = record.savedHistory.entries[record.savedHistory.index];
      if (target) {
        record.url = target.url;
        record.title = target.title;
      }
      this.ensureHost(tabId);
      return true;
    }
    this.ensureHost(tabId);
    return true;
  }

  control(tabId: string, action: BrowserControlAction): boolean {
    if (!this.tabs.has(tabId)) return false;
    if (action === 'take-over') this.arbiter.takeOver(tabId, 'user-button');
    else if (action === 'stop-agent') this.arbiter.takeOver(tabId, 'stop-requested');
    else this.arbiter.releaseToAgent(tabId);
    return true;
  }

  find(tabId: string, text: string, forward: boolean, findNext: boolean): void {
    this.tabs.get(tabId)?.host?.find(text, forward, findNext);
  }

  stopFind(tabId: string): void {
    this.tabs.get(tabId)?.host?.stopFind();
  }

  contextAction(tabId: string, menuId: string, action: BrowserContextAction): void {
    const host = this.tabs.get(tabId)?.host;
    if (!host) return;
    const openUrl = host.contextAction(menuId, action, this.deps.clipboardWrite);
    if (openUrl) {
      const verdict = checkNavigationSync(openUrl, 'user');
      if (verdict.allowed === true) this.openTab(verdict.url, 'page', { openerTabId: tabId, foreground: false });
    }
  }

  async capturePreview(tabId: string): Promise<string | null> {
    const host = this.ensureHost(tabId);
    return host ? host.capturePreview() : null;
  }

  // ---- internals ----------------------------------------------------------------------------

  private canAutoUnload(record: TabRecord): boolean {
    const host = record.host;
    if (!host || host.isDestroyed) return false;
    if (record.visible) return false;
    if (this.arbiter.state(record.tabId).mode === 'agent') return false;
    if (this.isAgentBusy(record.tabId)) return false;
    if (record.recorder.active) return false;
    if (host.isAudible()) return false;
    if (this.sessions.downloads.hasActiveForTab(record.tabId)) return false;
    if (this.sessions.permissions.hasPendingForTab(record.tabId)) return false;
    // A popup window (a sign-in in progress) still talks to this page through window.opener.
    if (this.popupWindowCount(record.tabId) > 0) return false;
    return true;
  }

  private syncHostActivity(record: TabRecord): void {
    const host = record.host;
    if (!host || host.isDestroyed) {
      this.clearIdleTimer(record);
      return;
    }
    const agentDriving = this.arbiter.state(record.tabId).mode === 'agent';
    const agentBusy = this.isAgentBusy(record.tabId);
    const active = record.visible || agentDriving || agentBusy || record.recorder.active;
    host.setBackgroundThrottling(!active);
    this.scheduleIdleUnload(record);
  }

  private scheduleIdleUnload(record: TabRecord): void {
    this.clearIdleTimer(record);
    if (!this.canAutoUnload(record)) return;
    const minutes = this.deps.settings().idleUnloadMinutes;
    if (minutes <= 0) return;
    record.idleTimer = setTimeout(() => {
      record.idleTimer = null;
      this.unloadTab(record.tabId);
    }, minutes * 60_000);
  }

  private clearIdleTimer(record: TabRecord): void {
    if (record.idleTimer) {
      clearTimeout(record.idleTimer);
      record.idleTimer = null;
    }
  }

  /** Keep live Chromium hosts within `maxActiveTabs` by deloading LRU eligible background tabs. */
  private enforceLiveHostLimit(protectedTabId?: string): void {
    const limit = Math.max(1, this.deps.settings().maxActiveTabs);
    let live = this.liveHostCount();
    if (live <= limit) return;
    const candidates: TabRecord[] = [];
    for (const record of this.tabs.values()) {
      if (record.tabId !== protectedTabId && this.canAutoUnload(record)) {
        candidates.push(record);
      }
    }
    candidates.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    for (const victim of candidates) {
      if (live <= limit) break;
      if (this.unloadTab(victim.tabId)) live--;
    }
  }

  private handleGpuFallback(tabId: string, failingHost: BrowserTabHost): void {
    disableGpuSharedTextureForSession();
    const record = this.tabs.get(tabId);
    if (!record || record.host !== failingHost) return;
    if (this.isAgentBusy(tabId)) {
      record.rebuildPending = true;
      return;
    }
    this.dropHost(record, { notifyViewer: true });
    this.pushState(record);
  }

  private isAgentBusy(tabId: string): boolean {
    return (this.agentBusyCounts.get(tabId) ?? 0) > 0;
  }

  /** The agent action that blocked a rebuild ended: drop the host so the viewer reattaches at its scale/mode. */
  private runDeferredRebuild(record: TabRecord): void {
    record.rebuildPending = false;
    // Without a viewer, the next attachView sees the mismatch and rebuilds by itself.
    if (!record.host || record.host.isDestroyed || record.viewEpoch === 0) return;
    this.dropHost(record, { notifyViewer: true });
    this.pushState(record);
  }

  /** Destroy a tab's host while preserving URL, title, favicon and navigation history. */
  private dropHost(record: TabRecord, opts: { notifyViewer: boolean }): void {
    const host = record.host;
    this.clearIdleTimer(record);
    record.rebuildPending = false;
    if (!host) return;
    record.url = host.currentUrl() || record.url;
    record.title = host.title() || record.title;
    record.siteName = host.siteName() || record.siteName;
    record.faviconDataUrl = host.faviconDataUrl() ?? record.faviconDataUrl;
    record.savedHistory = host.captureHistory() ?? record.savedHistory;
    record.host = null;
    // The page they were opened by is going away, so their window.opener would be dead.
    this.closePopupWindows(record.tabId);
    if (opts.notifyViewer) {
      record.viewEpoch = 0;
      record.visible = false;
      host.transport.notifyUnloaded();
    }
    this.byContentsId.delete(host.wc.id);
    host.destroy();
  }

  private stateOf(record: TabRecord): BrowserTabState {
    if (record.host && !record.host.isDestroyed) return record.host.snapshotState();
    const saved = record.savedHistory;
    return {
      tabId: record.tabId,
      url: record.url,
      title: sanitizeBrowserTitle(record.title),
      siteName: record.siteName,
      faviconDataUrl: record.faviconDataUrl,
      loading: false,
      canGoBack: !!saved && saved.index > 0,
      canGoForward: !!saved && saved.index < saved.entries.length - 1,
      ephemeral: record.ephemeral,
      control: this.arbiter.state(record.tabId),
      crashed: false,
      lastError: null,
      blocked: null,
      audible: false,
      recording: false,
      unloaded: true,
      renderMode: null,
      viewport: { ...record.viewport },
      createdBy: record.createdBy,
      ...(record.openerTabId ? { openerTabId: record.openerTabId } : {}),
    };
  }

  private pushState(record: TabRecord): void {
    this.deps.push(BROWSER_IPC.tabState, this.stateOf(record));
  }
}
