import { describe, expect, it, vi } from 'vitest';
import { RefTable } from './cdp/element-refs';
import { ControlArbiter } from './input/control-arbiter';
import { InputRouter } from './input/input-router';
import { NOOP_RECORDER } from './recording/recorder';

interface FakeWc {
  id: number;
  loading: boolean;
  destroyed: boolean;
  loadedUrls: string[];
  historyEntries: Array<{ url: string; title: string }>;
  activeIndex: number;
  cdpSend: ReturnType<typeof vi.fn>;
  restoreMock: ReturnType<typeof vi.fn>;
  loadImpl?: (url: string) => Promise<void>;
  emit: (event: string, ...args: unknown[]) => void;
  setWebRTCIPHandlingPolicy: ReturnType<typeof vi.fn>;
  setWindowOpenHandler: ReturnType<typeof vi.fn>;
  isLoading: () => boolean;
  isDestroyed: () => boolean;
  isPainting: () => boolean;
  startPainting: ReturnType<typeof vi.fn>;
  stopPainting: ReturnType<typeof vi.fn>;
  setFrameRate: ReturnType<typeof vi.fn>;
  invalidate: ReturnType<typeof vi.fn>;
  loadURL: (url: string) => Promise<void>;
  on: (event: string, fn: (...args: unknown[]) => void) => void;
  debugger: {
    attach: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
    isAttached: () => boolean;
    sendCommand: (method: string, params?: unknown) => Promise<unknown>;
    on: (event: string, fn: (...args: unknown[]) => void) => void;
  };
  navigationHistory: {
    canGoBack: () => boolean;
    canGoForward: () => boolean;
    getActiveIndex: () => number;
    getEntryAtIndex: (i: number) => { url: string; title: string } | undefined;
    removeEntryAtIndex: (i: number) => boolean;
    restore: (opts: unknown) => Promise<void>;
  };
}

let latestWc: FakeWc;

vi.mock('electron', () => ({
  app: { isHardwareAccelerationEnabled: () => false },
  sharedTexture: {},
  BrowserWindow: class {
    destroyed = false;
    private readonly winListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    webContents: FakeWc;

    constructor() {
      const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();
      let dbgAttached = false;
      const cdpSend = vi.fn(async () => ({}));
      const restoreMock = vi.fn(async () => undefined);
      const wc: FakeWc = {
        id: 42,
        loading: false,
        destroyed: false,
        loadedUrls: [],
        historyEntries: [],
        activeIndex: -1,
        cdpSend,
        restoreMock,
        emit: (event, ...args) => {
          for (const fn of wcListeners.get(event) ?? []) fn(...args);
        },
        setWebRTCIPHandlingPolicy: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        isLoading: () => wc.loading,
        isDestroyed: () => wc.destroyed,
        isPainting: () => false,
        startPainting: vi.fn(),
        stopPainting: vi.fn(),
        setFrameRate: vi.fn(),
        invalidate: vi.fn(),
        loadURL: async (url: string) => {
          wc.loadedUrls.push(url);
          if (wc.loadImpl) return wc.loadImpl(url);
          wc.loading = true;
          wc.emit('did-start-loading');
          wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url });
          wc.historyEntries.push({ url, title: '' });
          wc.activeIndex = wc.historyEntries.length - 1;
          wc.emit('did-navigate', {}, url, 200);
          wc.loading = false;
          wc.emit('did-stop-loading');
        },
        on: (event, fn) => {
          const list = wcListeners.get(event) ?? [];
          list.push(fn);
          wcListeners.set(event, list);
        },
        debugger: {
          attach: vi.fn(() => { dbgAttached = true; }),
          detach: vi.fn(() => { dbgAttached = false; }),
          isAttached: () => dbgAttached,
          sendCommand: (method, params) => cdpSend(method, params),
          on: vi.fn(),
        },
        navigationHistory: {
          canGoBack: () => wc.activeIndex > 0,
          canGoForward: () => wc.activeIndex >= 0 && wc.activeIndex < wc.historyEntries.length - 1,
          getActiveIndex: () => wc.activeIndex,
          getEntryAtIndex: (i) => wc.historyEntries[i],
          removeEntryAtIndex: (i) => {
            if (i < 0 || i >= wc.historyEntries.length) return false;
            wc.historyEntries.splice(i, 1);
            if (wc.activeIndex >= i) wc.activeIndex--;
            return true;
          },
          restore: (opts) => restoreMock(opts),
        },
      };
      this.webContents = wc;
      latestWc = wc;
    }

    on(event: string, fn: (...args: unknown[]) => void) {
      const list = this.winListeners.get(event) ?? [];
      list.push(fn);
      this.winListeners.set(event, list);
    }
    hide() {}
    setMenu() {}
    isDestroyed() { return this.destroyed; }
    destroy() {
      this.destroyed = true;
      this.webContents.destroyed = true;
      for (const fn of this.winListeners.get('closed') ?? []) fn();
    }
  },
}));

const { BrowserTabHost } = await import('./browser-tab-host');

function createHost() {
  const arbiter = new ControlArbiter();
  const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
  const host = new BrowserTabHost({
    tabId: '0f8fad5b-d9cb-469f-a165-708677289501',
    session: {} as never,
    ephemeral: false,
    createdBy: 'user',
    viewport: { width: 800, height: 600, scaleFactor: 1 },
    screenMetrics: () => ({ screenWidth: 2560, screenHeight: 1440, positionX: 100, positionY: 50 }),
    refs: new RefTable(),
    useSharedTexture: false,
    frameRate: () => 30,
    recordingFrameIntervalMs: () => 500,
    arbiter,
    router,
    recorder: NOOP_RECORDER,
    platform: 'win32',
    emitState: vi.fn(),
    emitCursor: vi.fn(),
    emitContextMenu: vi.fn(),
    emitFindResult: vi.fn(),
    onWindowOpen: vi.fn(),
    onDestroyed: vi.fn(),
  });
  return { host, wc: latestWc };
}

describe('BrowserTabHost screen prep and history restore', () => {
  it('hides the internal about:blank bootstrap from loading state and stop-loading listeners', async () => {
    const { host, wc } = createHost();
    let releaseCdp!: () => void;
    const cdpGate = new Promise<void>((resolve) => { releaseCdp = resolve; });
    wc.cdpSend.mockImplementation(async (method: string) => {
      if (method === 'Emulation.setDeviceMetricsOverride') await cdpGate;
      return {};
    });

    const stops: number[] = [];
    const navStarts: number[] = [];
    host.onStopLoading(() => stops.push(wc.loadedUrls.length));
    host.onNavigationStart(() => navStarts.push(wc.loadedUrls.length));

    const loading = host.loadURL('https://example.com/');
    await Promise.resolve();
    await Promise.resolve();

    // about:blank has already loaded and fired did-stop-loading, while CDP is still pending.
    expect(wc.loadedUrls).toEqual(['about:blank']);
    expect(wc.loading).toBe(false);
    expect(host.isLoading()).toBe(true);
    expect(stops).toEqual([]);
    expect(navStarts).toEqual([]);

    releaseCdp();
    await loading;

    expect(wc.loadedUrls).toEqual(['about:blank', 'https://example.com/']);
    expect(wc.historyEntries.map((e) => e.url)).toEqual(['https://example.com/']);
    expect(host.isLoading()).toBe(false);
    expect(stops).toEqual([2]);
    expect(navStarts).toEqual([2]);
    host.destroy();
  });

  it('skips a superseded loadURL that was waiting on prepareScreen', async () => {
    const { host, wc } = createHost();
    let releaseCdp!: () => void;
    const cdpGate = new Promise<void>((resolve) => { releaseCdp = resolve; });
    wc.cdpSend.mockImplementation(async (method: string) => {
      if (method === 'Emulation.setDeviceMetricsOverride') await cdpGate;
      return {};
    });

    const first = host.loadURL('https://first.example/');
    const second = host.loadURL('https://second.example/');
    releaseCdp();
    await Promise.all([first, second]);

    expect(wc.loadedUrls).toEqual(['about:blank', 'https://second.example/']);
    host.destroy();
  });

  it('does not produce an unhandled rejection when restoreHistory rejects', async () => {
    const { host, wc } = createHost();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      wc.restoreMock.mockRejectedValueOnce(new Error('restore failed'));
      await expect(
        host.restoreHistory({ index: 0, entries: [{ url: 'https://example.com/', title: 'Example' }] }),
      ).rejects.toThrow('restore failed');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      host.destroy();
    }
  });
});
