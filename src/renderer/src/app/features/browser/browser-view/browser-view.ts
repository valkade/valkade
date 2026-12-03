/**
 * One integrated-browser tab in an editor-grid slot: toolbar, the canvas the page's frames are
 * painted on, and the input capture that forwards mouse/wheel/keys to main. The page itself runs
 * in a hidden offscreen Chromium window in the main process.
 */
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
  viewChild,
  ViewEncapsulation,
} from '@angular/core';
import { LucideAngularModule } from 'lucide-angular';
import type { BrowserCaptureRect, BrowserContextAction, BrowserPermissionKind, BrowserViewport } from '@shared/browser/browser-ipc';
import type { BrowserInputEvent } from '@shared/browser/browser-input';
import { BROWSER_BLANK_URL } from '@shared/browser/browser-url';
import { isSignInRejectedUrl } from '@shared/browser/sign-in-rejection';
import type { ChatFileTabBrowser } from '../../shell/app-chat-file-tabs';
import { BrowserFramePortBroker } from '../browser-frame-port-broker';
import { BrowserTabStore } from '../browser-tab-store';
import {
  browserShortcutFor,
  ClickCounter,
  cssCursor,
  isAppAccelerator,
  keyToBrowserInput,
  mouseHistoryAction,
  pointerToBrowserInput,
  wheelToBrowserInput,
  type BrowserShortcut,
} from './browser-input-capture';
import { createFramePainter, type FramePainter } from './frame-painter';
import { PortFrameSource, SnapshotPollFrameSource, type FrameGeometry, type FrameSource } from './frame-source';

const VIEWPORT_THROTTLE_MS = 50;
/** Animation frames to wait for a just-shown panel to get a real size before attaching. */
const SIZE_WAIT_FRAMES = 30;
const AGENT_RIPPLE_TTL_MS = 420;
const MAX_AGENT_RIPPLES = 4;
const CAPTURE_FX_TTL_MS = 560;
const CAPTURE_FX_STALE_MS = 400;
const MAX_CAPTURE_FX = 3;
const PERMISSION_LABELS: Record<BrowserPermissionKind, string> = {
  media: 'your camera or microphone',
  geolocation: 'your location',
  'clipboard-read': 'your clipboard',
};

interface MenuItem {
  action: BrowserContextAction;
  label: string;
  disabled?: boolean;
}

function displayUrl(url: string | undefined): string {
  return !url || url === BROWSER_BLANK_URL ? '' : url;
}

@Component({
  selector: 'app-browser-view',
  imports: [LucideAngularModule],
  templateUrl: './browser-view.html',
  styleUrl: './browser-view.css',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BrowserViewComponent {
  private readonly store = inject(BrowserTabStore);
  private readonly portBroker = inject(BrowserFramePortBroker);
  private readonly destroyRef = inject(DestroyRef);
  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly tab = input<ChatFileTabBrowser | null>(null);
  /** The panel is shown (active tab of its slot, chat not covering it). */
  readonly visible = input(false);
  /** The slot holding this view has focus. */
  readonly focused = input(false);
  /** The user clicked into the page (the shell focuses this slot). */
  readonly surfaceFocused = output<void>();

  private readonly stageRef = viewChild.required<ElementRef<HTMLElement>>('stage');
  private readonly canvasRef = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly keySinkRef = viewChild.required<ElementRef<HTMLTextAreaElement>>('keySink');
  private readonly addressRef = viewChild<ElementRef<HTMLInputElement>>('address');
  private readonly findInputRef = viewChild<ElementRef<HTMLInputElement>>('findInput');

  protected readonly tabId = computed(() => this.tab()?.id ?? null);
  protected readonly state = computed(() => {
    const id = this.tabId();
    return id ? this.store.states().get(id) ?? null : null;
  });
  protected readonly url = computed(() => this.state()?.url ?? this.tab()?.url ?? BROWSER_BLANK_URL);
  protected readonly secure = computed(() => this.url().startsWith('https:'));
  /** Google refused sign-in in this embedded browser; offer the system browser instead. */
  protected readonly signInRejected = computed(() => isSignInRejectedUrl(this.url()));
  protected readonly loading = computed(() => !!this.state()?.loading);
  protected readonly agentDriving = computed(() => this.state()?.control.mode === 'agent');
  protected readonly userHold = computed(() => !!this.state()?.control.userHold);
  protected readonly agentLabel = computed(() => this.state()?.control.agentLabel ?? 'Agent');
  protected readonly cursor = computed(() => {
    const id = this.tabId();
    return this.agentDriving() ? 'default' : cssCursor(id ? this.store.cursors().get(id) : undefined);
  });
  protected readonly agentPointer = computed(() => {
    const id = this.tabId();
    return id && this.agentDriving() ? this.store.agentPointers().get(id) ?? null : null;
  });
  protected readonly agentCursorKind = computed<'default' | 'pointer' | 'text'>(() => {
    const id = this.tabId();
    const mapped = cssCursor(id ? this.store.cursors().get(id) : undefined);
    if (mapped === 'pointer') return 'pointer';
    if (mapped === 'text') return 'text';
    return 'default';
  });
  protected readonly agentRipples = signal<readonly { id: number; x: number; y: number }[]>([]);
  protected readonly captureEffects = signal<readonly { id: number; rect?: BrowserCaptureRect }[]>([]);
  protected readonly screenshotCapture = computed(() => {
    const id = this.tabId();
    return id ? this.store.screenshotCaptures().get(id) ?? null : null;
  });
  protected readonly permission = computed(() => {
    const id = this.tabId();
    return this.store.permissionRequests().find((r) => r.tabId === id) ?? null;
  });
  protected readonly permissionLabel = computed(() => {
    const p = this.permission();
    return p ? PERMISSION_LABELS[p.permission] : '';
  });
  protected readonly menu = computed(() => {
    const m = this.store.contextMenu();
    return m && m.tabId === this.tabId() ? m : null;
  });
  protected readonly menuPosition = computed(() => {
    const m = this.menu();
    if (!m) return { left: 0, top: 0 };
    const stage = this.stageRef()?.nativeElement;
    const stageW = stage?.clientWidth || this.viewport.width || 800;
    const stageH = stage?.clientHeight || this.viewport.height || 600;
    const menuW = 190;
    const menuH = Math.max(40, this.menuItems().length * 30 + 12);
    return {
      left: Math.max(4, Math.min(m.x, Math.max(4, stageW - menuW - 4))),
      top: Math.max(4, Math.min(m.y, Math.max(4, stageH - menuH - 4))),
    };
  });
  protected readonly menuItems = computed<MenuItem[]>(() => {
    const m = this.menu();
    if (!m) return [];
    const items: MenuItem[] = [];
    if (m.linkUrl) items.push({ action: 'open-link-in-new-tab', label: 'Open link in new tab' }, { action: 'copy-link', label: 'Copy link address' });
    if (m.srcUrl) items.push({ action: 'copy-image-address', label: 'Copy image address' });
    if (m.isEditable) {
      items.push(
        { action: 'cut', label: 'Cut', disabled: !m.editFlags.canCut },
        { action: 'copy', label: 'Copy', disabled: !m.editFlags.canCopy },
        { action: 'paste', label: 'Paste', disabled: !m.editFlags.canPaste },
        { action: 'select-all', label: 'Select all', disabled: !m.editFlags.canSelectAll },
      );
    } else if (m.selectionText) {
      items.push({ action: 'copy', label: 'Copy' });
    }
    const state = this.state();
    items.push(
      { action: 'back', label: 'Back', disabled: !state?.canGoBack },
      { action: 'forward', label: 'Forward', disabled: !state?.canGoForward },
      { action: 'reload', label: 'Reload' },
    );
    return items;
  });
  protected readonly findResult = computed(() => {
    const id = this.tabId();
    return id ? this.store.findResults().get(id) ?? null : null;
  });
  protected readonly notices = computed(() => this.store.notices().filter((n) => n.tabId === this.tabId()));
  protected readonly download = computed(() => this.store.downloads().find((d) => d.tabId === this.tabId()) ?? null);

  protected readonly addressEditing = signal(false);
  protected readonly addressDraft = signal('');
  private readonly pendingAddress = signal<{
    seq: number;
    tabId: string;
    url: string;
    baselineUrl: string;
    baselineError: { code: number; description: string; url: string } | null;
    baselineBlockedAt: number | null;
    sawLoading: boolean;
  } | null>(null);
  private pendingAddressSeq = 0;
  protected readonly addressText = computed(() => {
    if (this.addressEditing()) return this.addressDraft();
    const pending = this.pendingAddress();
    if (pending && pending.tabId === this.tabId()) return pending.url;
    return displayUrl(this.url());
  });
  protected readonly findOpen = signal(false);
  protected readonly findText = signal('');
  protected readonly framesUnavailable = signal(false);
  protected readonly connected = signal(false);
  private readonly documentHidden = signal(typeof document !== 'undefined' && document.visibilityState === 'hidden');
  /** True only when the tab is active in its slot AND the app window itself is visible. */
  private readonly effectiveVisible = computed(() => this.visible() && !this.documentHidden());
  /** Page size in CSS px of the latest frame: the canvas shows it 1:1 instead of stretching it. */
  protected readonly frameCssSize = signal<{ width: number; height: number } | null>(null);
  /** The tab renders at this display's pixel ratio, so device pixels map 1:1 (no resampling). */
  protected readonly frameMatchesDisplay = signal(true);
  /** One-element key for the canvas `@for`: bumping it renders a fresh `<canvas>`. */
  private readonly canvasGeneration = signal(0);
  protected readonly canvasGenerations = computed(() => [this.canvasGeneration()]);

  private readonly platform: 'mac' | 'other' = /mac/i.test(navigator.platform) ? 'mac' : 'other';
  private painter: FramePainter | null = null;
  private source: FrameSource | null = null;
  private attached: { tabId: string; epoch: number } | null = null;
  private connecting: string | null = null;
  /** Bumped by every connect(); a call that is no longer the latest gives back what it acquired. */
  private connectSeq = 0;
  private destroyed = false;
  private dprChangedWhileConnecting = false;
  private viewport: BrowserViewport = { width: 0, height: 0, scaleFactor: 1 };
  private viewportTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly clicks = new ClickCounter();
  private pendingMove: PointerEvent | null = null;
  private moveFrame = 0;
  private composing = false;
  private geometry: FrameGeometry | null = null;
  private dprQuery: MediaQueryList | null = null;
  /** Canvas whose GL context was lost (or that could not get a painter): never painted again. */
  private deadCanvas: HTMLCanvasElement | null = null;
  private canvas2dOnly = false;
  /** Button of the pointerdown sent to the page, until its pointerup (or cancel). */
  private heldButton: number | null = null;
  /** Mouse back/forward button pressed inside the view; the navigation runs on its release. */
  private heldHistoryButton: number | null = null;
  private rippleSeq = 0;
  private lastRippleKey: { tabId: string; clickSeq: number } | null = null;
  private readonly rippleTimers = new Set<ReturnType<typeof setTimeout>>();
  private captureFxSeq = 0;
  private lastCaptureKey: { tabId: string; seq: number } | null = null;
  private readonly captureFxTimers = new Set<ReturnType<typeof setTimeout>>();

  private readonly onDocumentVisibility = (): void => {
    this.documentHidden.set(document.visibilityState === 'hidden');
  };

  constructor() {
    effect(() => {
      const id = this.tabId();
      const visible = this.effectiveVisible();
      untracked(() => this.sync(id, visible));
    });
    effect(() => {
      const id = this.tabId();
      const url = this.url();
      const state = this.state();
      const pending = untracked(() => this.pendingAddress());
      if (!pending) return;
      const newError = !!state?.lastError && state.lastError !== pending.baselineError;
      const newBlocked = !!state?.blocked && state.blocked.at !== pending.baselineBlockedAt;
      if (pending.tabId !== id || url !== pending.baselineUrl || newError || newBlocked) {
        this.pendingAddress.set(null);
        return;
      }
      if (state?.loading && !pending.sawLoading) {
        this.pendingAddress.set({ ...pending, sawLoading: true });
      } else if (pending.sawLoading && !state?.loading) {
        this.pendingAddress.set(null);
      }
    });
    effect(() => {
      const id = this.tabId();
      const pointer = this.agentPointer();
      untracked(() => this.syncAgentRipple(id, pointer));
    });
    effect(() => {
      const id = this.tabId();
      const capture = this.screenshotCapture();
      untracked(() => this.syncCaptureEffect(id, capture));
    });
    effect(() => {
      const editing = this.addressEditing();
      const text = this.addressText();
      const el = this.addressRef()?.nativeElement;
      if (el && !editing && el.value !== text) el.value = text;
    });
    afterNextRender(() => {
      this.wireStage();
      this.wireHistoryButtons();
      this.watchDevicePixelRatio();
      document.addEventListener('visibilitychange', this.onDocumentVisibility);
    });
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.disconnect();
      if (this.viewportTimer) clearTimeout(this.viewportTimer);
      if (this.moveFrame) cancelAnimationFrame(this.moveFrame);
      this.clearAgentRipples();
      this.clearCaptureEffects();
      this.dprQuery?.removeEventListener('change', this.onDprChange);
      document.removeEventListener('visibilitychange', this.onDocumentVisibility);
      this.painter?.dispose();
    });
  }

  /** Ctrl/Cmd+F from the shell while this tab is active. */
  openFind(): void {
    this.findOpen.set(true);
    setTimeout(() => {
      const el = this.findInputRef()?.nativeElement;
      el?.focus();
      el?.select();
    });
  }

  private syncAgentRipple(tabId: string | null, pointer: { x: number; y: number; clickSeq: number; at: number } | null): void {
    if (!tabId || !pointer) {
      if (this.lastRippleKey) {
        this.lastRippleKey = null;
        this.clearAgentRipples();
      }
      return;
    }
    if (!this.lastRippleKey || this.lastRippleKey.tabId !== tabId) {
      this.clearAgentRipples();
      this.lastRippleKey = { tabId, clickSeq: pointer.clickSeq };
      if (pointer.clickSeq > 0 && Date.now() - pointer.at < 250) {
        this.spawnAgentRipple(pointer.x, pointer.y);
      }
      return;
    }
    if (pointer.clickSeq > this.lastRippleKey.clickSeq) {
      this.lastRippleKey = { tabId, clickSeq: pointer.clickSeq };
      this.spawnAgentRipple(pointer.x, pointer.y);
    }
  }

  private spawnAgentRipple(x: number, y: number): void {
    const id = ++this.rippleSeq;
    this.agentRipples.update((list) => [...list, { id, x, y }].slice(-MAX_AGENT_RIPPLES));
    const timer = setTimeout(() => {
      this.rippleTimers.delete(timer);
      this.agentRipples.update((list) => list.filter((r) => r.id !== id));
    }, AGENT_RIPPLE_TTL_MS);
    this.rippleTimers.add(timer);
  }

  private clearAgentRipples(): void {
    for (const timer of this.rippleTimers) clearTimeout(timer);
    this.rippleTimers.clear();
    if (this.agentRipples().length > 0) this.agentRipples.set([]);
  }

  private syncCaptureEffect(
    tabId: string | null,
    capture: { rect?: BrowserCaptureRect; seq: number; at: number } | null,
  ): void {
    if (!tabId || !capture) {
      if (this.lastCaptureKey) {
        this.lastCaptureKey = null;
        this.clearCaptureEffects();
      }
      return;
    }
    if (!this.lastCaptureKey || this.lastCaptureKey.tabId !== tabId) {
      this.clearCaptureEffects();
      this.lastCaptureKey = { tabId, seq: capture.seq };
      if (capture.seq > 0 && Date.now() - capture.at < CAPTURE_FX_STALE_MS) {
        this.spawnCaptureEffect(capture.rect);
      }
      return;
    }
    if (capture.seq > this.lastCaptureKey.seq) {
      this.lastCaptureKey = { tabId, seq: capture.seq };
      this.spawnCaptureEffect(capture.rect);
    }
  }

  private spawnCaptureEffect(rect?: BrowserCaptureRect): void {
    const id = ++this.captureFxSeq;
    const entry = rect ? { id, rect } : { id };
    this.captureEffects.update((list) => [...list, entry].slice(-MAX_CAPTURE_FX));
    const timer = setTimeout(() => {
      this.captureFxTimers.delete(timer);
      this.captureEffects.update((list) => list.filter((fx) => fx.id !== id));
    }, CAPTURE_FX_TTL_MS);
    this.captureFxTimers.add(timer);
  }

  private clearCaptureEffects(): void {
    for (const timer of this.captureFxTimers) clearTimeout(timer);
    this.captureFxTimers.clear();
    if (this.captureEffects().length > 0) this.captureEffects.set([]);
  }

  // ---- toolbar ------------------------------------------------------------------------------

  protected back(): void {
    this.command('back');
  }

  protected forward(): void {
    this.command('forward');
  }

  protected reloadOrStop(): void {
    this.command(this.loading() ? 'stop' : 'reload');
  }

  protected onAddressFocus(): void {
    this.addressDraft.set(this.addressText());
    this.addressEditing.set(true);
    setTimeout(() => this.addressRef()?.nativeElement.select());
  }

  protected onAddressInput(event: Event): void {
    this.addressDraft.set((event.target as HTMLInputElement).value);
  }

  protected onAddressBlur(): void {
    this.addressEditing.set(false);
  }

  protected onAddressKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      this.addressEditing.set(false);
      this.focusPage();
    }
  }

  protected async submitAddress(event: Event): Promise<void> {
    event.preventDefault();
    const id = this.tabId();
    const text = this.addressDraft().trim();
    if (!id || !text) return;
    const seq = ++this.pendingAddressSeq;
    const baselineState = this.state();
    const baselineUrl = this.url();
    this.pendingAddress.set({
      seq,
      tabId: id,
      url: text,
      baselineUrl,
      baselineError: baselineState?.lastError ?? null,
      baselineBlockedAt: baselineState?.blocked?.at ?? null,
      sawLoading: false,
    });
    this.addressEditing.set(false);
    this.focusPage();
    if (!this.attached && !this.connecting) await this.store.ensureTab({ tabId: id, url: this.tab()?.url ?? BROWSER_BLANK_URL });
    const result = await this.store.navigate(id, text);
    const current = this.pendingAddress();
    if (!current || current.seq !== seq) return;
    if (!result.ok) {
      this.pendingAddress.set(null);
      return;
    }
    if (this.url() === baselineUrl) {
      const resolved = displayUrl(result.url);
      this.pendingAddress.set({ ...current, url: resolved || text });
    } else {
      this.pendingAddress.set(null);
    }
  }

  protected takeOver(): void {
    const id = this.tabId();
    if (id) this.store.control(id, 'take-over');
  }

  protected stopAgent(): void {
    const id = this.tabId();
    if (id) this.store.control(id, 'stop-agent');
  }

  protected releaseToAgent(): void {
    const id = this.tabId();
    if (id) this.store.control(id, 'release-to-agent');
  }

  // ---- overlays -----------------------------------------------------------------------------

  protected respondPermission(allow: boolean, remember: boolean): void {
    const p = this.permission();
    if (p) this.store.respondPermission(p.requestId, allow, remember);
  }

  protected runMenuItem(item: MenuItem): void {
    const m = this.menu();
    if (!m || item.disabled) return;
    this.store.contextAction(m.tabId, m.menuId, item.action);
    this.focusPage();
  }

  protected dismissMenu(): void {
    this.store.dismissContextMenu();
  }

  protected onFindInput(event: Event): void {
    const text = (event.target as HTMLInputElement).value;
    this.findText.set(text);
    const id = this.tabId();
    if (!id) return;
    if (text) this.store.find(id, text, true, false);
    else this.store.stopFind(id);
  }

  protected findStep(forward: boolean): void {
    const id = this.tabId();
    if (id && this.findText()) this.store.find(id, this.findText(), forward, true);
  }

  protected onFindKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      this.findStep(!event.shiftKey);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      this.closeFind();
    }
  }

  protected closeFind(): void {
    const id = this.tabId();
    this.findOpen.set(false);
    this.findText.set('');
    if (id) this.store.stopFind(id);
    this.focusPage();
  }

  protected dismissNotice(id: number): void {
    this.store.dismissNotice(id);
  }

  protected openInSystemBrowser(): void {
    const id = this.tabId();
    if (id) void this.store.openInSystemBrowser(id);
  }

  protected showDownload(downloadId: string): void {
    this.store.showDownload(downloadId);
  }

  protected dismissDownload(downloadId: string): void {
    this.store.dismissDownload(downloadId);
  }

  protected downloadPercent(received: number, total: number): string {
    return total > 0 ? `${Math.min(100, Math.round((received / total) * 100))}%` : '…';
  }

  // ---- connection ---------------------------------------------------------------------------

  private sync(id: string | null, visible: boolean): void {
    if (this.attached && this.attached.tabId !== id) this.disconnect();
    if (!id) return;
    if (this.attached) {
      this.store.api?.setBrowserVisible?.(id, visible);
      this.source?.setActive(visible);
      if (visible) this.pushViewport();
      else this.painter?.releaseBuffers();
      return;
    }
    if (visible && this.connecting !== id) void this.connect(id);
  }

  private async connect(id: string): Promise<void> {
    const api = this.store.api;
    const tab = this.tab();
    if (!api || !tab || this.destroyed) return;
    const seq = ++this.connectSeq;
    // Still wanted after an await: not destroyed, not superseded by a newer connect, same tab.
    const current = () => !this.destroyed && seq === this.connectSeq && this.tabId() === id;
    this.connecting = id;
    this.dprChangedWhileConnecting = false;
    try {
      // A tab opened just now is measured before its panel is laid out; a 0×0 size would create the
      // page at the default size (and scale factor), so give layout a few frames first.
      const viewport = await this.measureWhenSized();
      if (!current()) return;
      const created = await this.store.ensureTab({
        tabId: id,
        url: tab.url,
        ...(tab.ephemeral ? { ephemeral: true } : {}),
        ...(viewport.width > 0 ? { viewport } : {}),
      });
      if (!created.ok || !current()) return;
      const attach = await api.attachBrowserView({
        tabId: id,
        viewport: viewport.width > 0 ? viewport : created.tab.viewport,
        visible: this.effectiveVisible(),
        supportsSharedTexture: api.browserSupportsSharedTexture === true,
      });
      if (!current()) {
        if (attach.ok) void api.detachBrowserView(id, attach.epoch);
        return;
      }
      if (!attach.ok) {
        if (attach.error === 'frames-unavailable') {
          this.framesUnavailable.set(true);
          this.source = new SnapshotPollFrameSource(
            () => api.captureBrowserPreview(id).then((r) => (r.ok ? r.dataUrl : null)),
            () => this.getPainter(),
            (geometry) => this.onGeometry(geometry),
            () => this.state()?.viewport.width ?? 0,
          );
          this.source.setActive(this.effectiveVisible());
          this.attached = { tabId: id, epoch: 0 };
          this.connected.set(true);
          this.syncPageFocus();
        }
        return;
      }
      const port = await this.portBroker.claim(id, attach.epoch);
      if (!port || !current()) {
        port?.close();
        void api.detachBrowserView(id, attach.epoch);
        return;
      }
      const epoch = attach.epoch;
      this.source = new PortFrameSource({
        port,
        painter: () => this.getPainter(),
        epoch,
        onGeometry: (geometry) => this.onGeometry(geometry),
        subscribeSharedFrames: (listener) => this.portBroker.subscribeSharedFrames(id, epoch, listener),
        onUnloaded: () => {
          if (this.attached?.tabId !== id || this.attached.epoch !== epoch) return;
          this.disconnect(false);
          // If the view is still visible (e.g. runtime GPU→CPU downgrade), reconnect immediately.
          if (!this.destroyed && this.tabId() === id && this.effectiveVisible() && this.connecting !== id) {
            void this.connect(id);
          }
        },
      });
      this.attached = { tabId: id, epoch };
      this.connected.set(true);
      const stillVisible = this.effectiveVisible();
      api.setBrowserVisible?.(id, stillVisible);
      if (!stillVisible) this.painter?.releaseBuffers();
      this.syncPageFocus();
      // The panel may have changed size while attaching; resize events during that time had no tab.
      this.pushViewport();
    } finally {
      // Only the latest call owns `connecting`; an older one must not clear a newer call's state.
      const latest = seq === this.connectSeq;
      const reattachForDpr = latest && this.dprChangedWhileConnecting && !this.destroyed;
      if (latest) {
        this.connecting = null;
        this.dprChangedWhileConnecting = false;
      }
      if (reattachForDpr && this.tabId() === id && this.attached?.tabId === id) {
        this.disconnect();
        if (this.effectiveVisible()) void this.connect(id);
      }
    }
  }

  private disconnect(notifyMain = true): void {
    const attached = this.attached;
    this.attached = null;
    // The sink's blur only reaches the attached tab, so tell the old one it lost focus here.
    if (attached) this.store.api?.setBrowserFocus?.(attached.tabId, false);
    this.pendingMove = null;
    if (this.moveFrame) {
      cancelAnimationFrame(this.moveFrame);
      this.moveFrame = 0;
    }
    this.source?.close();
    this.source = null;
    this.connected.set(false);
    this.framesUnavailable.set(false);
    this.geometry = null;
    this.frameCssSize.set(null);
    this.painter?.releaseBuffers();
    if (notifyMain && attached && attached.epoch > 0) void this.store.api?.detachBrowserView?.(attached.tabId, attached.epoch);
  }

  /** Tell a freshly attached tab whether the page has keyboard focus (the sink may already have it). */
  private syncPageFocus(): void {
    const id = this.attached?.tabId;
    if (id) this.store.api?.setBrowserFocus?.(id, document.activeElement === this.keySinkRef().nativeElement);
  }

  /** Null while a dead canvas waits to be replaced: callers drop that frame. */
  private getPainter(): FramePainter | null {
    if (this.painter || this.destroyed) return this.painter;
    const canvas = this.canvasRef().nativeElement;
    if (canvas === this.deadCanvas) return null;
    try {
      const painter: FramePainter = createFramePainter(canvas, () => {
        if (this.painter !== painter) return;
        this.painter = null;
        this.retireCanvas(canvas);
      }, { webgl: !this.canvas2dOnly });
      this.painter = painter;
    } catch {
      // e.g. GL set up far enough to claim the canvas, then failed: 2D can't share it.
      this.retireCanvas(canvas);
    }
    return this.painter;
  }

  /**
   * Stop painting on `canvas` and render a fresh one (a canvas with a GL context, even a lost one,
   * can't hand out a new context or a 2D one). The new canvas paints with Canvas2D; if that fails
   * too, stay blank rather than swapping canvases forever.
   */
  private retireCanvas(canvas: HTMLCanvasElement): void {
    this.deadCanvas = canvas;
    if (this.canvas2dOnly) return;
    this.canvas2dOnly = true;
    this.canvasGeneration.update((n) => n + 1);
    // Frames are dirty rects: repaint the whole page once the new canvas is in the DOM.
    afterNextRender(() => this.source?.requestFullFrame(), { injector: this.injector });
  }

  private measure(): BrowserViewport {
    const rect = this.stageRef().nativeElement.getBoundingClientRect();
    this.viewport = {
      width: Math.max(0, Math.floor(rect.width)),
      height: Math.max(0, Math.floor(rect.height)),
      scaleFactor: window.devicePixelRatio || 1,
    };
    return this.viewport;
  }

  private async measureWhenSized(): Promise<BrowserViewport> {
    let viewport = this.measure();
    for (let i = 0; i < SIZE_WAIT_FRAMES && !this.destroyed && (viewport.width === 0 || viewport.height === 0); i++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      viewport = this.measure();
    }
    return viewport;
  }

  private scheduleViewport(): void {
    if (this.viewportTimer) return;
    this.viewportTimer = setTimeout(() => {
      this.viewportTimer = null;
      this.pushViewport();
    }, VIEWPORT_THROTTLE_MS);
  }

  /** Resize the page to the panel (main ignores no-op sizes). */
  private pushViewport(): void {
    const viewport = this.measure();
    const id = this.attached?.tabId;
    if (id && viewport.width > 0 && viewport.height > 0) this.store.api?.setBrowserViewport?.(id, viewport);
  }

  private onGeometry(geometry: FrameGeometry): void {
    const prev = this.geometry;
    if (prev && prev.fw === geometry.fw && prev.fh === geometry.fh && prev.scale === geometry.scale) return;
    this.geometry = geometry;
    this.frameCssSize.set({ width: geometry.fw / geometry.scale, height: geometry.fh / geometry.scale });
    this.frameMatchesDisplay.set(Math.abs(geometry.scale - (window.devicePixelRatio || 1)) < 0.01);
  }

  /** Page coordinates of the canvas: 1:1 when the canvas shows the page at its own size. */
  private pageMapping(): { left: number; top: number; scaleX: number; scaleY: number } {
    const rect = this.canvasRef().nativeElement.getBoundingClientRect();
    const g = this.geometry;
    const pageW = g ? g.fw / g.scale : rect.width;
    const pageH = g ? g.fh / g.scale : rect.height;
    return {
      left: rect.left,
      top: rect.top,
      scaleX: rect.width > 0 ? pageW / rect.width : 1,
      scaleY: rect.height > 0 ? pageH / rect.height : 1,
    };
  }

  /** Moving to a display with another pixel ratio (or zooming) re-attaches at the new scale. */
  private readonly onDprChange = (): void => {
    this.watchDevicePixelRatio();
    const id = this.tabId();
    if (!id) return;
    if (this.connecting === id) {
      this.dprChangedWhileConnecting = true;
      return;
    }
    if (!this.attached) return;
    this.disconnect();
    if (this.effectiveVisible()) void this.connect(id);
  };

  private watchDevicePixelRatio(): void {
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    this.dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this.dprQuery.addEventListener('change', this.onDprChange);
  }

  // ---- input --------------------------------------------------------------------------------

  private send(event: BrowserInputEvent): void {
    const id = this.attached?.tabId;
    if (id) this.store.api?.sendBrowserInput?.(id, event);
  }

  private focusPage(): void {
    this.keySinkRef().nativeElement.focus({ preventScroll: true });
  }

  private command(shortcut: BrowserShortcut): void {
    const id = this.tabId();
    if (!id) return;
    if (shortcut === 'focus-address') {
      this.addressRef()?.nativeElement.focus();
      return;
    }
    this.store.history(id, shortcut);
  }

  /**
   * Mouse back/forward buttons anywhere in the view (page or toolbar) go back/forward, as in a
   * desktop browser: on release, and only when the press also started in this view.
   */
  private wireHistoryButtons(): void {
    const root = this.hostRef.nativeElement;
    const onDown = (e: PointerEvent) => {
      if (!mouseHistoryAction(e.button)) return;
      e.preventDefault();
      this.heldHistoryButton = e.button;
    };
    const onUp = (e: PointerEvent) => {
      const action = mouseHistoryAction(e.button);
      if (!action) return;
      e.preventDefault();
      const pressedHere = this.heldHistoryButton === e.button;
      this.heldHistoryButton = null;
      if (pressedHere) this.command(action);
    };
    // Some platforms also fire auxclick (or a default action) for side buttons; keep them inert.
    const onAuxClick = (e: MouseEvent) => {
      if (mouseHistoryAction(e.button)) e.preventDefault();
    };
    root.addEventListener('pointerdown', onDown);
    root.addEventListener('pointerup', onUp);
    root.addEventListener('auxclick', onAuxClick);
    this.destroyRef.onDestroy(() => {
      root.removeEventListener('pointerdown', onDown);
      root.removeEventListener('pointerup', onUp);
      root.removeEventListener('auxclick', onAuxClick);
    });
  }

  private wireStage(): void {
    const stage = this.stageRef().nativeElement;
    const sink = this.keySinkRef().nativeElement;
    const page = () => this.pageMapping();
    // The canvas element is replaced after a lost GL context, so always compare with the current one.
    const onCanvas = (event: Event) => event.target === this.canvasRef().nativeElement;

    const observer = new ResizeObserver(() => this.scheduleViewport());
    observer.observe(stage);

    const clearPendingMove = () => {
      if (this.moveFrame) {
        cancelAnimationFrame(this.moveFrame);
        this.moveFrame = 0;
      }
      this.pendingMove = null;
    };
    const flushPendingMove = () => {
      if (this.moveFrame) {
        cancelAnimationFrame(this.moveFrame);
        this.moveFrame = 0;
      }
      const move = this.pendingMove;
      this.pendingMove = null;
      if (move) this.send(pointerToBrowserInput('move', move, page(), 0));
    };

    const onPointerDown = (e: PointerEvent) => {
      // Mouse back/forward buttons drive history (wireHistoryButtons), never the page.
      if (!onCanvas(e) || mouseHistoryAction(e.button)) return;
      e.preventDefault();
      clearPendingMove();
      stage.setPointerCapture(e.pointerId);
      this.focusPage();
      this.surfaceFocused.emit();
      this.store.dismissContextMenu();
      const map = page();
      const count = this.clicks.down(e.button, e.clientX, e.clientY, e.timeStamp);
      this.heldButton = e.button;
      this.send(pointerToBrowserInput('down', e, map, count));
    };
    const onPointerUp = (e: PointerEvent) => {
      if (mouseHistoryAction(e.button)) return;
      const captured = stage.hasPointerCapture(e.pointerId);
      if (!captured && !onCanvas(e)) return;
      // Cleared before releasing capture so the lostpointercapture that follows sends nothing.
      this.heldButton = null;
      if (captured) stage.releasePointerCapture(e.pointerId);
      flushPendingMove();
      this.send(pointerToBrowserInput('up', e, page(), this.clicks.current()));
    };
    // A cancelled pointer (touch/pen taken over, capture lost to a dialog…) never gets a pointerup:
    // release the button the page still thinks is held.
    const onPointerCancel = (e: PointerEvent) => {
      const button = this.heldButton;
      if (button === null) return;
      this.heldButton = null;
      clearPendingMove();
      const { clientX, clientY, shiftKey, ctrlKey, altKey, metaKey } = e;
      this.send(pointerToBrowserInput('up', { clientX, clientY, button, buttons: 0, shiftKey, ctrlKey, altKey, metaKey }, page(), this.clicks.current()));
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!onCanvas(e) && !stage.hasPointerCapture(e.pointerId)) return;
      this.pendingMove = e;
      if (this.moveFrame) return;
      this.moveFrame = requestAnimationFrame(() => {
        this.moveFrame = 0;
        const move = this.pendingMove;
        this.pendingMove = null;
        if (move) this.send(pointerToBrowserInput('move', move, page(), 0));
      });
    };
    // pointerenter/leave don't bubble; the stage sees the canvas's in the capture phase.
    const onPointerEnter = (e: PointerEvent) => {
      if (onCanvas(e)) this.send(pointerToBrowserInput('enter', e, page(), 0));
    };
    const onPointerLeave = (e: PointerEvent) => {
      if (onCanvas(e) && !stage.hasPointerCapture(e.pointerId)) {
        flushPendingMove();
        this.send(pointerToBrowserInput('leave', e, page(), 0));
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (!onCanvas(e)) return;
      e.preventDefault();
      flushPendingMove();
      this.send(wheelToBrowserInput(e, page(), this.frameCssSize()?.height ?? stage.clientHeight));
    };
    const onContextMenu = (e: MouseEvent) => {
      if (onCanvas(e)) e.preventDefault();
    };
    const onKey = (type: 'down' | 'up') => (e: KeyboardEvent) => {
      if (this.composing || e.isComposing) return;
      // App-menu accelerators stay un-prevented so Electron's menu runs them; the page never sees them.
      if (isAppAccelerator(e, this.platform)) return;
      // Escape still reaches the shell (document:keydown.escape closes its menus).
      const stop = () => {
        e.preventDefault();
        if (e.key !== 'Escape') e.stopPropagation();
      };
      if (type === 'down') {
        const shortcut = browserShortcutFor(e, this.platform, this.loading());
        if (shortcut) {
          stop();
          this.command(shortcut);
          return;
        }
      }
      const input = keyToBrowserInput(type, e);
      if (!input) return;
      stop();
      this.send(input);
    };
    const onKeyDown = onKey('down');
    const onKeyUp = onKey('up');
    const onCompositionStart = () => {
      this.composing = true;
    };
    const onCompositionEnd = (e: CompositionEvent) => {
      this.composing = false;
      if (e.data) this.send({ kind: 'text', text: e.data });
      sink.value = '';
    };
    const onSinkInput = () => {
      // Text that arrived without key events (emoji picker, dictation): forward it as-is.
      if (this.composing || !sink.value) return;
      this.send({ kind: 'text', text: sink.value.slice(0, 4000) });
      sink.value = '';
    };
    const onFocus = () => {
      const id = this.attached?.tabId;
      if (id) this.store.api?.setBrowserFocus?.(id, true);
    };
    const onBlur = () => {
      const id = this.attached?.tabId;
      if (id) this.store.api?.setBrowserFocus?.(id, false);
    };

    stage.addEventListener('pointerdown', onPointerDown);
    stage.addEventListener('pointerup', onPointerUp);
    stage.addEventListener('pointermove', onPointerMove);
    stage.addEventListener('pointercancel', onPointerCancel);
    stage.addEventListener('lostpointercapture', onPointerCancel);
    stage.addEventListener('pointerenter', onPointerEnter, true);
    stage.addEventListener('pointerleave', onPointerLeave, true);
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('contextmenu', onContextMenu);
    sink.addEventListener('keydown', onKeyDown);
    sink.addEventListener('keyup', onKeyUp);
    sink.addEventListener('compositionstart', onCompositionStart);
    sink.addEventListener('compositionend', onCompositionEnd);
    sink.addEventListener('input', onSinkInput);
    sink.addEventListener('focus', onFocus);
    sink.addEventListener('blur', onBlur);
    this.destroyRef.onDestroy(() => {
      observer.disconnect();
      stage.removeEventListener('pointerdown', onPointerDown);
      stage.removeEventListener('pointerup', onPointerUp);
      stage.removeEventListener('pointermove', onPointerMove);
      stage.removeEventListener('pointercancel', onPointerCancel);
      stage.removeEventListener('lostpointercapture', onPointerCancel);
      stage.removeEventListener('pointerenter', onPointerEnter, true);
      stage.removeEventListener('pointerleave', onPointerLeave, true);
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('contextmenu', onContextMenu);
      sink.removeEventListener('keydown', onKeyDown);
      sink.removeEventListener('keyup', onKeyUp);
      sink.removeEventListener('compositionstart', onCompositionStart);
      sink.removeEventListener('compositionend', onCompositionEnd);
      sink.removeEventListener('input', onSinkInput);
      sink.removeEventListener('focus', onFocus);
      sink.removeEventListener('blur', onBlur);
    });
  }
}
