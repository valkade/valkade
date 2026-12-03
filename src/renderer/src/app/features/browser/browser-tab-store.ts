/**
 * Renderer state of integrated-browser tabs, fed by main's pushes. Pages live in the main process;
 * this store only mirrors their state and forwards commands. Root-provided so the editor grid
 * (tab titles, icons) and every `<app-browser-view>` share one copy.
 */
import { computed, inject, Injectable, signal } from '@angular/core';
import { Subject } from 'rxjs';
import type {
  BrowserCaptureRect,
  BrowserContextAction,
  BrowserContextMenuEvent,
  BrowserControlAction,
  BrowserCreateTabRequest,
  BrowserDownloadEvent,
  BrowserFindResult,
  BrowserHistoryAction,
  BrowserNotice,
  BrowserPermissionRequest,
  BrowserResult,
  BrowserTabOpenedEvent,
  BrowserTabState,
} from '@shared/browser/browser-ipc';
import type { BrowserApi } from '../../../../../preload/apis/browser-api';
import { ElectronService } from '../../core/electron.service';

/** What editor-grid tabs mirror from a live browser tab (label + persistence). */
export interface BrowserTabMeta {
  url: string;
  title: string;
  siteName: string;
}

const UNAVAILABLE = { ok: false as const, error: 'unavailable' };
const MAX_NOTICES = 4;
const MAX_DOWNLOADS = 5;
const NOTICE_TTL_MS = 8000;

export interface BrowserNoticeEntry extends BrowserNotice {
  id: number;
}

export interface AgentPointerMirror {
  x: number;
  y: number;
  pressed: boolean;
  clickSeq: number;
  at: number;
}

export interface ScreenshotCaptureMirror {
  rect?: BrowserCaptureRect;
  fullPage: boolean;
  seq: number;
  at: number;
}

function withEntry<K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> {
  const next = new Map(map);
  next.set(key, value);
  return next;
}

function withoutEntry<K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

@Injectable({ providedIn: 'root' })
export class BrowserTabStore {
  private readonly electron = inject(ElectronService);
  private readonly statesSignal = signal<ReadonlyMap<string, BrowserTabState>>(new Map());
  private readonly creates = new Map<string, Promise<BrowserResult<{ tab: BrowserTabState }>>>();
  private noticeSeq = 0;

  readonly states = this.statesSignal.asReadonly();
  readonly cursors = signal<ReadonlyMap<string, string>>(new Map());
  readonly agentPointers = signal<ReadonlyMap<string, AgentPointerMirror>>(new Map());
  readonly screenshotCaptures = signal<ReadonlyMap<string, ScreenshotCaptureMirror>>(new Map());
  readonly findResults = signal<ReadonlyMap<string, BrowserFindResult>>(new Map());
  readonly permissionRequests = signal<readonly BrowserPermissionRequest[]>([]);
  readonly contextMenu = signal<BrowserContextMenuEvent | null>(null);
  readonly downloads = signal<readonly BrowserDownloadEvent[]>([]);
  readonly notices = signal<readonly BrowserNoticeEntry[]>([]);

  /** Tabs main opened on its own (page popups, agent, "open link in new tab"). */
  readonly tabOpened$ = new Subject<BrowserTabOpenedEvent>();
  readonly tabClosed$ = new Subject<string>();

  /** Committed URL, title and site short name per tab, for syncing editor-grid tab labels and persistence. */
  readonly committedMeta = computed(() => {
    const out = new Map<string, BrowserTabMeta>();
    for (const [id, state] of this.statesSignal()) out.set(id, { url: state.url, title: state.title, siteName: state.siteName });
    return out as ReadonlyMap<string, BrowserTabMeta>;
  });

  constructor() {
    const api = this.api;
    if (!api) return;
    api.onBrowserTabState?.((state) => this.applyState(state));
    api.onBrowserTabOpened?.((event) => {
      this.applyState(event.tab);
      this.tabOpened$.next(event);
    });
    api.onBrowserTabClosed?.(({ tabId }) => this.forget(tabId));
    api.onBrowserCursor?.(({ tabId, cursor }) => this.cursors.update((m) => withEntry(m, tabId, cursor)));
    api.onBrowserAgentPointer?.(({ tabId, x, y, pressed, clickSeq }) =>
      this.agentPointers.update((m) => withEntry(m, tabId, { x, y, pressed, clickSeq, at: Date.now() })),
    );
    api.onBrowserScreenshotCapture?.(({ tabId, rect, fullPage, seq }) =>
      this.screenshotCaptures.update((m) =>
        withEntry(m, tabId, { ...(rect ? { rect } : {}), fullPage, seq, at: Date.now() }),
      ),
    );
    api.onBrowserFindResult?.((result) => this.findResults.update((m) => withEntry(m, result.tabId, result)));
    api.onBrowserPermissionRequest?.((request) => this.permissionRequests.update((list) => [...list, request]));
    api.onBrowserContextMenu?.((event) => this.contextMenu.set(event));
    api.onBrowserDownload?.((event) => this.downloads.update((list) => {
      const rest = list.filter((d) => d.downloadId !== event.downloadId);
      return [event, ...rest].slice(0, MAX_DOWNLOADS);
    }));
    api.onBrowserNotice?.((notice) => this.pushNotice(notice));
    void api.listBrowserTabs?.()?.then((result) => {
      if (result.ok) for (const tab of result.tabs) this.applyState(tab);
    });
  }

  get available(): boolean {
    return !!this.api;
  }

  /** Raw API for `<app-browser-view>` (attach, input, viewport); undefined outside Electron. */
  get api(): BrowserApi | undefined {
    return this.electron.browser;
  }

  state(tabId: string): BrowserTabState | undefined {
    return this.statesSignal().get(tabId);
  }

  /** Create (or adopt) the main-side tab; concurrent calls for one id share a request. */
  ensureTab(req: BrowserCreateTabRequest): Promise<BrowserResult<{ tab: BrowserTabState }>> {
    const api = this.api;
    if (!api) return Promise.resolve(UNAVAILABLE);
    const existing = this.creates.get(req.tabId);
    if (existing) return existing;
    const request = (api.createBrowserTab?.(req) ?? Promise.resolve(UNAVAILABLE)).then((result) => {
      if (result.ok) this.applyState(result.tab);
      return result;
    }).finally(() => this.creates.delete(req.tabId));
    this.creates.set(req.tabId, request);
    return request;
  }

  closeTab(tabId: string): void {
    this.forget(tabId);
    void this.api?.closeBrowserTab?.(tabId);
  }

  /** Deload a background tab's Chromium host to reclaim memory (reloads automatically when viewed). */
  unloadTab(tabId: string): void {
    void this.api?.unloadBrowserTab?.(tabId);
  }

  /** Close main-side tabs that no grid slot shows any more (workspace switch). */
  releaseTabsNotIn(keep: ReadonlySet<string>): void {
    for (const tabId of [...this.statesSignal().keys()]) {
      if (!keep.has(tabId)) this.closeTab(tabId);
    }
  }

  async navigate(tabId: string, text: string): Promise<BrowserResult<{ url: string }>> {
    const result = (await this.api?.navigateBrowserTab?.(tabId, text)) ?? UNAVAILABLE;
    if (!result.ok) this.pushNotice({ tabId, level: 'warning', message: result.error });
    return result;
  }

  history(tabId: string, action: BrowserHistoryAction): void {
    void this.api?.browserTabHistory?.(tabId, action);
  }

  control(tabId: string, action: BrowserControlAction): void {
    void this.api?.browserTabControl?.(tabId, action);
  }

  respondPermission(requestId: string, allow: boolean, remember: boolean): void {
    this.permissionRequests.update((list) => list.filter((r) => r.requestId !== requestId));
    void this.api?.respondBrowserPermission?.(requestId, allow, remember);
  }

  find(tabId: string, text: string, forward: boolean, findNext: boolean): void {
    void this.api?.findInBrowserTab?.({ tabId, text, forward, findNext });
  }

  stopFind(tabId: string): void {
    this.findResults.update((m) => withoutEntry(m, tabId));
    void this.api?.stopFindInBrowserTab?.(tabId);
  }

  contextAction(tabId: string, menuId: string, action: BrowserContextAction): void {
    this.contextMenu.set(null);
    void this.api?.browserContextAction?.(tabId, menuId, action);
  }

  dismissContextMenu(): void {
    this.contextMenu.set(null);
  }

  showDownload(downloadId: string): void {
    void this.api?.showBrowserDownload?.(downloadId);
  }

  /** Open the tab's page in the OS browser (e.g. after Google refuses sign-in here). */
  async openInSystemBrowser(tabId: string): Promise<void> {
    const result = (await this.api?.openBrowserTabInSystemBrowser?.(tabId)) ?? UNAVAILABLE;
    if (!result.ok) this.pushNotice({ tabId, level: 'warning', message: result.error });
  }

  dismissDownload(downloadId: string): void {
    this.downloads.update((list) => list.filter((d) => d.downloadId !== downloadId));
  }

  dismissNotice(id: number): void {
    this.notices.update((list) => list.filter((n) => n.id !== id));
  }

  private pushNotice(notice: BrowserNotice): void {
    const entry: BrowserNoticeEntry = { ...notice, id: ++this.noticeSeq };
    this.notices.update((list) => [...list, entry].slice(-MAX_NOTICES));
    setTimeout(() => this.dismissNotice(entry.id), NOTICE_TTL_MS);
  }

  private applyState(state: BrowserTabState): void {
    this.statesSignal.update((m) => withEntry(m, state.tabId, state));
  }

  private forget(tabId: string): void {
    const had = this.statesSignal().has(tabId);
    this.statesSignal.update((m) => withoutEntry(m, tabId));
    this.cursors.update((m) => withoutEntry(m, tabId));
    this.agentPointers.update((m) => withoutEntry(m, tabId));
    this.screenshotCaptures.update((m) => withoutEntry(m, tabId));
    this.findResults.update((m) => withoutEntry(m, tabId));
    this.permissionRequests.update((list) => list.filter((r) => r.tabId !== tabId));
    if (this.contextMenu()?.tabId === tabId) this.contextMenu.set(null);
    if (had) this.tabClosed$.next(tabId);
  }
}
