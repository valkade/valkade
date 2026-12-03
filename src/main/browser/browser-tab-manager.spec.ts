import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NavigationEntry } from 'electron';
import { DEFAULT_BROWSER_SETTINGS, type BrowserSettings } from '../../shared/browser/browser-settings';
import { BROWSER_IPC } from '../../shared/browser/browser-ipc';
import { sanitizeSavedHistory, type BrowserTabHost, type BrowserTabHostDeps, type SavedNavigationHistory } from './browser-tab-host';
import { BrowserTabManager } from './browser-tab-manager';
import { BrowserAgentController } from './agent/browser-agent-controller';
import { NOOP_RECORDER_FACTORY } from './recording/recorder';
import { resetGpuSharedTextureSupportForTests } from './browser-host-window';

const sessionMocks = vi.hoisted(() => {
  let seq = 0;
  const created = new Map<string, ReturnType<typeof makeFakeSession>>();
  function makeFakeSession(partition: string) {
    return {
      partition,
      id: ++seq,
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
      setUserAgent: vi.fn(),
      protocol: { handle: vi.fn() },
      webRequest: { onBeforeRequest: vi.fn(), onCompleted: vi.fn(), onErrorOccurred: vi.fn() },
      clearStorageData: vi.fn(async () => undefined),
      clearCache: vi.fn(async () => undefined),
      closeAllConnections: vi.fn(async () => undefined),
    };
  }
  return {
    created,
    fromPartition: vi.fn((partition: string) => {
      const ses = makeFakeSession(partition);
      created.set(partition, ses);
      return ses;
    }),
  };
});

vi.mock('electron', () => ({
  app: { userAgentFallback: 'Chrome/140.0.0.0', getName: () => 'valkade', getPath: () => '/downloads' },
  session: {
    defaultSession: {},
    fromPartition: sessionMocks.fromPartition,
  },
  MessageChannelMain: class {
    port1 = { postMessage: vi.fn(), on: vi.fn(), start: vi.fn(), close: vi.fn() };
    port2 = { postMessage: vi.fn(), on: vi.fn(), start: vi.fn(), close: vi.fn() };
  },
}));

const T1 = '0f8fad5b-d9cb-469f-a165-708677289501';
const T2 = '0f8fad5b-d9cb-469f-a165-708677289502';
const T3 = '0f8fad5b-d9cb-469f-a165-708677289503';
const T4 = '0f8fad5b-d9cb-469f-a165-708677289504';

let nextWcId = 100;

interface FakeHostHandle {
  host: BrowserTabHost;
  deps: BrowserTabHostDeps;
  url: string;
  title: string;
  siteName: string;
  favicon: string | null;
  audible: boolean;
  throttled: boolean;
  focused: boolean;
  savedHistory: SavedNavigationHistory | null;
  loadedUrls: string[];
  restoredHistories: SavedNavigationHistory[];
  notifyUnloaded: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  setBackgroundThrottling: ReturnType<typeof vi.fn>;
  setFocused: ReturnType<typeof vi.fn>;
}

function makeFakeHost(deps: BrowserTabHostDeps): FakeHostHandle {
  const wcId = ++nextWcId;
  let destroyed = false;
  const handle: FakeHostHandle = {
    deps,
    url: deps.initialUrl || 'about:blank',
    title: deps.initialTitle || '',
    siteName: deps.initialSiteName || '',
    favicon: deps.initialFaviconDataUrl ?? null,
    audible: false,
    throttled: true,
    focused: false,
    savedHistory: null,
    loadedUrls: [],
    restoredHistories: [],
    notifyUnloaded: vi.fn(),
    destroy: vi.fn(),
    setBackgroundThrottling: vi.fn((t: boolean) => { handle.throttled = t; }),
    setFocused: vi.fn((f: boolean) => { handle.focused = f; }),
    host: null as unknown as BrowserTabHost,
  };
  const host = {
    tabId: deps.tabId,
    wc: { id: wcId, isDestroyed: () => destroyed },
    renderMode: deps.useSharedTexture ? 'gpu' : 'cpu',
    get isDestroyed() { return destroyed; },
    get scaleFactor() { return deps.viewport.scaleFactor; },
    transport: {
      kind: deps.useSharedTexture ? 'shared-texture' : 'cpu-bitmap',
      attach: vi.fn(),
      detach: vi.fn(),
      attached: false,
      onPaint: vi.fn(),
      requestFullFrame: vi.fn(),
      releaseBufferedFrame: vi.fn(),
      notifyUnloaded: handle.notifyUnloaded,
      stats: () => ({ sent: 0, coalesced: 0, bytes: 0 }),
      dispose: vi.fn(),
    },
    paint: {
      setDemand: vi.fn(() => false),
      current: () => 0,
      forceRepaint: vi.fn(),
      apply: vi.fn(() => false),
    },
    snapshotState: () => ({
      tabId: deps.tabId,
      url: handle.url,
      title: handle.title,
      siteName: handle.siteName,
      faviconDataUrl: handle.favicon,
      loading: false,
      canGoBack: !!handle.savedHistory && handle.savedHistory.index > 0,
      canGoForward: !!handle.savedHistory && handle.savedHistory.index < handle.savedHistory.entries.length - 1,
      ephemeral: deps.ephemeral,
      control: deps.arbiter.state(deps.tabId),
      crashed: false,
      lastError: null,
      blocked: null,
      audible: handle.audible,
      recording: deps.recorder.active,
      unloaded: false,
      renderMode: deps.useSharedTexture ? 'gpu' : 'cpu',
      viewport: { ...deps.viewport },
      createdBy: deps.createdBy,
      ...(deps.openerTabId ? { openerTabId: deps.openerTabId } : {}),
    }),
    loadURL: vi.fn(async (url: string) => {
      handle.url = url;
      handle.loadedUrls.push(url);
    }),
    restoreHistory: vi.fn(async (history: SavedNavigationHistory) => {
      handle.restoredHistories.push(history);
      const entry = history.entries[history.index];
      if (entry) {
        handle.url = entry.url;
        handle.title = entry.title;
      }
    }),
    captureHistory: vi.fn(() => handle.savedHistory),
    history: vi.fn(),
    setViewport: vi.fn(),
    setBackgroundThrottling: handle.setBackgroundThrottling,
    setFocused: handle.setFocused,
    currentUrl: () => handle.url,
    title: () => handle.title,
    siteName: () => handle.siteName,
    faviconDataUrl: () => handle.favicon,
    isAudible: () => handle.audible,
    isLoading: () => false,
    controlChanged: vi.fn(),
    controller: { navigate: vi.fn(async () => ({ url: handle.url, title: handle.title })) },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      handle.destroy();
    },
  } as unknown as BrowserTabHost;
  handle.host = host;
  return handle;
}

describe('BrowserTabManager deloading, LRU, throttling, GPU fallback, and ephemeral sessions', () => {
  let now: number;
  let settings: BrowserSettings;
  let pushes: Array<{ channel: string; payload: any }>;
  let hostsByTab: Map<string, FakeHostHandle[]>;
  let manager: BrowserTabManager;

  beforeEach(() => {
    vi.useFakeTimers();
    sessionMocks.created.clear();
    sessionMocks.fromPartition.mockClear();
    resetGpuSharedTextureSupportForTests();
    now = 1_000_000;
    settings = { ...DEFAULT_BROWSER_SETTINGS, maxActiveTabs: 2, idleUnloadMinutes: 5, hardwareAcceleration: true };
    pushes = [];
    hostsByTab = new Map();
    manager = new BrowserTabManager({
      settings: () => settings,
      push: (channel, payload) => pushes.push({ channel, payload }),
      canCreateTabs: () => true,
      recorders: NOOP_RECORDER_FACTORY,
      platform: 'win32',
      clipboardWrite: vi.fn(),
      now: () => now,
      gpuSupported: (enabled) => enabled,
      createHost: (deps) => {
        const h = makeFakeHost(deps);
        const list = hostsByTab.get(deps.tabId) ?? [];
        list.push(h);
        hostsByTab.set(deps.tabId, list);
        return h.host;
      },
    });
  });

  afterEach(() => {
    manager.destroyAll();
    vi.useRealTimers();
  });

  it('deloads idle background tabs after idleUnloadMinutes and preserves history, title, site name, and favicon on wake', () => {
    manager.createTab({ tabId: T1, url: 'https://a.example/page2' });
    const viewer = { postMessage: vi.fn(), mainFrame: { isDestroyed: () => false } as any };
    const attached = manager.attachView(T1, viewer, { width: 800, height: 600, scaleFactor: 1 }, true, { supportsSharedTexture: true });
    expect(attached.ok).toBe(true);
    const h1 = hostsByTab.get(T1)![0]!;
    expect(h1.deps.useSharedTexture).toBe(true);
    expect(h1.throttled).toBe(false);

    h1.title = 'Page Two';
    h1.siteName = 'Example';
    h1.favicon = 'data:image/png;base64,abc';
    h1.savedHistory = {
      index: 1,
      entries: [
        { url: 'https://a.example/page1', title: 'Page One' },
        { url: 'https://a.example/page2', title: 'Page Two' },
        { url: 'https://a.example/page3', title: 'Page Three' },
      ],
    };

    // Hide the tab (e.g. chat expanded): immediately throttled and idle timer armed.
    manager.setVisible(T1, false);
    expect(h1.throttled).toBe(true);
    expect(manager.liveHostCount()).toBe(1);

    // Advance past 5-minute idle threshold -> tab deloads cleanly.
    vi.advanceTimersByTime(5 * 60_000 + 10);
    expect(h1.notifyUnloaded).toHaveBeenCalledTimes(1);
    expect(h1.destroy).toHaveBeenCalledTimes(1);
    expect(manager.liveHostCount()).toBe(0);

    const sleeping = manager.getState(T1)!;
    expect(sleeping.unloaded).toBe(true);
    expect(sleeping.renderMode).toBeNull();
    expect(sleeping.title).toBe('Page Two');
    expect(sleeping.siteName).toBe('Example');
    expect(sleeping.faviconDataUrl).toBe('data:image/png;base64,abc');
    expect(sleeping.canGoBack).toBe(true);
    expect(sleeping.canGoForward).toBe(true);

    // Waking the tab restores the captured navigation history instead of bare loadURL.
    manager.ensureHost(T1);
    const h2 = hostsByTab.get(T1)![1]!;
    expect(h2.restoredHistories).toHaveLength(1);
    expect(h2.restoredHistories[0]!.index).toBe(1);
    expect(h2.loadedUrls).toHaveLength(0);
    expect(h2.deps.initialFaviconDataUrl).toBe('data:image/png;base64,abc');
    expect(h2.deps.initialSiteName).toBe('Example');
  });

  it('evicts the least-recently-used background tab when exceeding maxActiveTabs', () => {
    settings.maxActiveTabs = 2;
    manager.createTab({ tabId: T1, url: 'https://one.example/' });
    manager.createTab({ tabId: T2, url: 'https://two.example/' });
    manager.createTab({ tabId: T3, url: 'https://three.example/' });

    now = 1000;
    manager.ensureHost(T1);
    now = 2000;
    manager.ensureHost(T2);
    expect(manager.liveHostCount()).toBe(2);

    // Touch T1 so T2 becomes the LRU victim.
    now = 3000;
    manager.setVisible(T1, true);
    now = 4000;
    manager.setVisible(T1, false);

    // Loading T3 pushes live hosts to 3 > maxActiveTabs(2) -> T2 is evicted, T1 stays warm!
    now = 5000;
    manager.ensureHost(T3);
    expect(manager.liveHostCount()).toBe(2);
    expect(manager.getState(T2)!.unloaded).toBe(true);
    expect(manager.getState(T1)!.unloaded).toBe(false);
    expect(manager.getState(T3)!.unloaded).toBe(false);
  });

  it('protects visible, audible, agent-driven, and agent-busy tabs from auto-deloading', () => {
    settings.maxActiveTabs = 1;
    manager.createTab({ tabId: T1, url: 'https://music.example/' });
    manager.createTab({ tabId: T2, url: 'https://agent.example/' });
    manager.createTab({ tabId: T3, url: 'https://busy.example/' });
    manager.createTab({ tabId: T4, url: 'https://extra.example/' });

    manager.ensureHost(T1);
    hostsByTab.get(T1)![0]!.audible = true;
    hostsByTab.get(T1)![0]!.deps.onAudioChange?.();

    manager.ensureHost(T2);
    manager.arbiter.acquire(T2, { id: 'sess', label: 'Agent' });

    manager.ensureHost(T3);
    manager.setAgentBusy(T3, true);

    // Opening T4 cannot evict T1 (audible), T2 (agent lease), or T3 (agent busy).
    manager.ensureHost(T4);
    expect(manager.liveHostCount()).toBe(4);
    expect(manager.unloadTab(T1)).toBe(false);
    expect(manager.unloadTab(T2)).toBe(false);
    expect(manager.unloadTab(T3)).toBe(false);

    // Even after idle timeout, none of T1/T2/T3 unload while protected.
    vi.advanceTimersByTime(10 * 60_000);
    expect(manager.getState(T1)!.unloaded).toBe(false);
    expect(manager.getState(T2)!.unloaded).toBe(false);
    expect(manager.getState(T3)!.unloaded).toBe(false);
    expect(manager.getState(T4)!.unloaded).toBe(true);

    // Once audio stops, T1 becomes eligible and unloads after the idle interval.
    hostsByTab.get(T1)![0]!.audible = false;
    hostsByTab.get(T1)![0]!.deps.onAudioChange?.();
    vi.advanceTimersByTime(5 * 60_000 + 10);
    expect(manager.getState(T1)!.unloaded).toBe(true);
  });

  it('wakes a deloaded tab on Back/Forward/Reload history commands', () => {
    manager.createTab({ tabId: T1, url: 'https://a.example/2' });
    manager.ensureHost(T1);
    hostsByTab.get(T1)![0]!.savedHistory = {
      index: 1,
      entries: [
        { url: 'https://a.example/1', title: 'One' },
        { url: 'https://a.example/2', title: 'Two' },
      ],
    };
    expect(manager.unloadTab(T1)).toBe(true);
    expect(manager.getState(T1)!.unloaded).toBe(true);

    expect(manager.history(T1, 'back')).toBe(true);
    const woken = hostsByTab.get(T1)![1]!;
    expect(woken.restoredHistories).toHaveLength(1);
    expect(woken.restoredHistories[0]!.index).toBe(0);
    expect(woken.url).toBe('https://a.example/1');
  });

  it('keeps ephemeral session refcounts exact across unviewed popups and deload/wake cycles', () => {
    manager.createTab({ tabId: T1, url: 'https://priv.example/', ephemeral: true });
    manager.ensureHost(T1);
    const ephemeralSessions = [...sessionMocks.created.values()];
    expect(ephemeralSessions).toHaveLength(1);
    const privSes = ephemeralSessions[0]!;

    // Popup inherits opener's familyId without acquiring yet; closing it before viewing must NOT wipe opener!
    const popup = manager.openTab('https://priv.example/pop', 'page', { openerTabId: T1, foreground: false });
    expect(popup.ok).toBe(true);
    if (!popup.ok) throw new Error('expected ok');
    manager.closeTab(popup.value.tabId);
    expect(privSes.clearStorageData).not.toHaveBeenCalled();

    // Deloading and waking T1 reuses the same ephemeral session without leaking extra refs.
    expect(manager.unloadTab(T1)).toBe(true);
    expect(privSes.clearStorageData).not.toHaveBeenCalled();
    manager.ensureHost(T1);
    expect(sessionMocks.created.size).toBe(1);

    // Closing T1 releases the single ref and wipes ephemeral storage exactly once.
    manager.closeTab(T1);
    expect(privSes.clearStorageData).toHaveBeenCalledTimes(1);
    expect(privSes.clearCache).toHaveBeenCalledTimes(1);
    expect(privSes.closeAllConnections).toHaveBeenCalledTimes(1);
  });

  it('forwards both true and false focus updates to the live host', () => {
    manager.createTab({ tabId: T1, url: 'https://a.example/' });
    manager.ensureHost(T1);
    const h = hostsByTab.get(T1)![0]!;
    manager.setUserFocus(T1, true);
    expect(h.focused).toBe(true);
    manager.setUserFocus(T1, false);
    expect(h.focused).toBe(false);
  });

  it('downgrades to CPU mode after persistent GPU transport failure and notifies viewer to reconnect', () => {
    let gpuFlag = true;
    const gpuManager = new BrowserTabManager({
      settings: () => settings,
      push: (channel, payload) => pushes.push({ channel, payload }),
      canCreateTabs: () => true,
      recorders: NOOP_RECORDER_FACTORY,
      platform: 'win32',
      clipboardWrite: vi.fn(),
      gpuSupported: (enabled) => enabled && gpuFlag,
      createHost: (deps) => {
        const h = makeFakeHost(deps);
        const list = hostsByTab.get(deps.tabId) ?? [];
        list.push(h);
        hostsByTab.set(deps.tabId, list);
        return h.host;
      },
    });
    gpuManager.createTab({ tabId: T1, url: 'https://gpu.example/' });
    const viewer = { postMessage: vi.fn(), mainFrame: { isDestroyed: () => false } as any };
    gpuManager.attachView(T1, viewer, { width: 800, height: 600, scaleFactor: 1 }, true, { supportsSharedTexture: true });
    const first = hostsByTab.get(T1)![0]!;
    expect(first.deps.useSharedTexture).toBe(true);

    // Simulate persistent GPU error callback (in production disableGpuSharedTextureForSession latches it off).
    gpuFlag = false;
    first.deps.onGpuError?.();
    expect(first.notifyUnloaded).toHaveBeenCalledTimes(1);
    expect(gpuManager.getState(T1)!.unloaded).toBe(true);

    // Reconnecting now creates a CPU host seamlessly.
    gpuManager.attachView(T1, viewer, { width: 800, height: 600, scaleFactor: 1 }, true, { supportsSharedTexture: true });
    const second = hostsByTab.get(T1)![1]!;
    expect(second.deps.useSharedTexture).toBe(false);
    expect(gpuManager.getState(T1)!.renderMode).toBe('cpu');
    gpuManager.destroyAll();
  });

  it('defers a display-scale rebuild while an agent action runs, then redoes it', () => {
    manager.createTab({ tabId: T1, url: 'https://a.example/' });
    const viewer = { postMessage: vi.fn(), mainFrame: { isDestroyed: () => false } as any };
    manager.attachView(T1, viewer, { width: 800, height: 600, scaleFactor: 1 }, true);
    const h1 = hostsByTab.get(T1)![0]!;

    manager.setAgentBusy(T1, true);
    manager.attachView(T1, viewer, { width: 800, height: 600, scaleFactor: 2 }, true);
    expect(hostsByTab.get(T1)).toHaveLength(1);
    expect(h1.destroy).not.toHaveBeenCalled();
    expect(manager.getState(T1)!.viewport.scaleFactor).toBe(1);

    // The action ends: the host is dropped and the viewer told to reattach at its own scale.
    manager.setAgentBusy(T1, false);
    expect(h1.destroy).toHaveBeenCalledTimes(1);
    expect(h1.notifyUnloaded).toHaveBeenCalledTimes(1);
    manager.attachView(T1, viewer, { width: 800, height: 600, scaleFactor: 2 }, true);
    expect(hostsByTab.get(T1)![1]!.deps.viewport.scaleFactor).toBe(2);
  });

  it('defers a GPU fallback rebuild while an agent action runs', () => {
    manager.createTab({ tabId: T1, url: 'https://gpu.example/' });
    const viewer = { postMessage: vi.fn(), mainFrame: { isDestroyed: () => false } as any };
    manager.attachView(T1, viewer, { width: 800, height: 600, scaleFactor: 1 }, true, { supportsSharedTexture: true });
    const h1 = hostsByTab.get(T1)![0]!;
    manager.setAgentBusy(T1, true);
    h1.deps.onGpuError?.();
    expect(h1.destroy).not.toHaveBeenCalled();
    manager.setAgentBusy(T1, false);
    expect(h1.destroy).toHaveBeenCalledTimes(1);
    expect(manager.getState(T1)!.unloaded).toBe(true);
  });

  it('keeps one ref table per tab across deload and wake so ref numbers never restart', () => {
    manager.createTab({ tabId: T1, url: 'https://a.example/' });
    manager.ensureHost(T1);
    const first = hostsByTab.get(T1)![0]!.deps.refs;
    expect(first.refFor(11, 'Link')).toBe('e1');
    expect(manager.unloadTab(T1)).toBe(true);
    manager.ensureHost(T1);
    const second = hostsByTab.get(T1)![1]!.deps.refs;
    expect(second).toBe(first);
    second.invalidate();
    expect(() => second.resolve('e1')).toThrow(expect.objectContaining({ code: 'STALE_REF' }));
    expect(second.refFor(11, 'Link')).toBe('e2');
  });

  it('checks the agent lease before waking a deloaded tab for navigate', async () => {
    manager.createTab({ tabId: T1, url: 'https://a.example/2' });
    manager.ensureHost(T1);
    hostsByTab.get(T1)![0]!.savedHistory = {
      index: 1,
      entries: [
        { url: 'https://a.example/1', title: 'One' },
        { url: 'https://a.example/2', title: 'Two' },
      ],
    };
    expect(manager.unloadTab(T1)).toBe(true);
    manager.arbiter.acquire(T1, { id: 'other', label: 'Agent' });
    manager.arbiter.takeOver(T1, 'user-button');

    const agent = new BrowserAgentController(manager, () => ({ width: 800, height: 600 }));
    await expect(agent.navigate('s1', { tabId: T1, url: 'http://127.0.0.1:5555/' })).rejects.toMatchObject({ code: 'USER_HAS_CONTROL' });
    expect(hostsByTab.get(T1)).toHaveLength(1);

    // The tab still wakes with its history instead of a blank page.
    manager.ensureHost(T1);
    expect(hostsByTab.get(T1)![1]!.restoredHistories).toHaveLength(1);
  });

  it('never lets the agent lease idle out mid-action and counts the quiet period from the action end', async () => {
    manager.createTab({ tabId: T1, url: 'http://127.0.0.1:5555/' });
    manager.ensureHost(T1);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    (hostsByTab.get(T1)![0]!.host.controller as any).navigate = vi.fn(async () => {
      await gate;
      return { url: 'http://127.0.0.1:5555/', title: '' };
    });

    const agent = new BrowserAgentController(manager, () => ({ width: 800, height: 600 }));
    const navigating = agent.navigate('s1', { tabId: T1, url: 'http://127.0.0.1:5555/' });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(manager.arbiter.state(T1).mode).toBe('agent');

    finish();
    await navigating;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(manager.arbiter.state(T1).mode).toBe('agent');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(manager.arbiter.state(T1).mode).toBe('user');
    agent.endSession('s1');
  });

  describe('page popup windows', () => {
    function fakePopupWindow() {
      const listeners = new Map<string, () => void>();
      let destroyed = false;
      const win = {
        webContents: { id: ++nextWcId },
        isDestroyed: () => destroyed,
        once: (event: string, fn: () => void) => { listeners.set(event, fn); },
        destroy: vi.fn(() => {
          if (destroyed) return;
          destroyed = true;
          listeners.get('closed')?.();
        }),
      };
      return win;
    }

    function popupManager() {
      const windows: ReturnType<typeof fakePopupWindow>[] = [];
      const hooks: Array<{ onWindowOpen(url: string): void }> = [];
      const m = new BrowserTabManager({
        settings: () => settings,
        push: (channel, payload) => pushes.push({ channel, payload }),
        canCreateTabs: () => true,
        recorders: NOOP_RECORDER_FACTORY,
        platform: 'win32',
        clipboardWrite: vi.fn(),
        now: () => now,
        gpuSupported: (enabled) => enabled,
        createHost: (deps) => {
          const h = makeFakeHost(deps);
          const list = hostsByTab.get(deps.tabId) ?? [];
          list.push(h);
          hostsByTab.set(deps.tabId, list);
          return h.host;
        },
        createPopupWindow: (_options, h) => {
          const win = fakePopupWindow();
          windows.push(win);
          hooks.push(h);
          return win as any;
        },
      });
      return { m, windows, hooks };
    }

    it('opens a popup window around the given webContents and closes it with its tab', () => {
      const { m, windows } = popupManager();
      m.createTab({ tabId: T1, url: 'https://site.example/' });
      m.ensureHost(T1);
      const deps = hostsByTab.get(T1)![0]!.deps;
      expect(deps.canOpenPopupWindow?.()).toBe(true);
      const wc = deps.openPopupWindow!({ width: 500, height: 600 } as any);
      expect(windows).toHaveLength(1);
      expect(wc).toBe(windows[0]!.webContents);
      expect(m.popupWindowCount(T1)).toBe(1);

      m.closeTab(T1);
      expect(windows[0]!.destroy).toHaveBeenCalledTimes(1);
      expect(m.popupWindowCount(T1)).toBe(0);
      m.destroyAll();
    });

    it('keeps the opener loaded while its popup is open, then lets it deload', () => {
      const { m, windows } = popupManager();
      m.createTab({ tabId: T1, url: 'https://site.example/' });
      m.ensureHost(T1);
      hostsByTab.get(T1)![0]!.deps.openPopupWindow!({} as any);
      expect(m.unloadTab(T1)).toBe(false);

      windows[0]!.destroy();
      expect(m.popupWindowCount(T1)).toBe(0);
      expect(m.unloadTab(T1)).toBe(true);
      m.destroyAll();
    });

    it('closes popups when the opener page goes away, and opens their own popups as tabs', () => {
      const { m, windows, hooks } = popupManager();
      m.createTab({ tabId: T1, url: 'https://site.example/' });
      m.ensureHost(T1);
      hostsByTab.get(T1)![0]!.deps.openPopupWindow!({} as any);
      hooks[0]!.onWindowOpen('https://idp.example/help');
      const opened = pushes.filter((p) => p.channel === BROWSER_IPC.tabOpened);
      expect(opened).toHaveLength(1);
      expect(opened[0]!.payload).toMatchObject({ openerTabId: T1, foreground: true, tab: { url: 'https://idp.example/help' } });

      expect(m.unloadTab(T1, { force: true })).toBe(true);
      expect(windows[0]!.destroy).toHaveBeenCalledTimes(1);
      m.destroyAll();
    });

    it('closes popups when the opener host window is destroyed unexpectedly', () => {
      const { m, windows } = popupManager();
      m.createTab({ tabId: T1, url: 'https://site.example/' });
      m.ensureHost(T1);
      const h1 = hostsByTab.get(T1)![0]!;
      h1.deps.openPopupWindow!({} as any);
      expect(m.popupWindowCount(T1)).toBe(1);

      h1.deps.onDestroyed();
      expect(windows[0]!.destroy).toHaveBeenCalledTimes(1);
      expect(m.popupWindowCount(T1)).toBe(0);
      m.destroyAll();
    });

    it(`allows at most a few popup windows at once, and none without the window factory`, () => {
      const { m } = popupManager();
      m.createTab({ tabId: T1, url: 'https://site.example/' });
      m.ensureHost(T1);
      const deps = hostsByTab.get(T1)![0]!.deps;
      for (let i = 0; i < 4; i++) deps.openPopupWindow!({} as any);
      expect(m.canOpenPopupWindow()).toBe(false);
      m.destroyAll();

      manager.createTab({ tabId: T2, url: 'https://site.example/' });
      manager.ensureHost(T2);
      expect(manager.canOpenPopupWindow()).toBe(false);
      expect(hostsByTab.get(T2)![0]!.deps.openPopupWindow).toBeUndefined();
    });
  });

  it('registers lazy restored tabs with their saved title without spawning a host window', () => {
    const res = manager.createTab({ tabId: T1, url: 'https://restored.example/', title: 'Restored Page' });
    expect(res.ok).toBe(true);
    expect(manager.liveHostCount()).toBe(0);
    expect(manager.listTabs()).toEqual([
      expect.objectContaining({
        tabId: T1,
        url: 'https://restored.example/',
        title: 'Restored Page',
        unloaded: true,
      }),
    ]);
  });
});

describe('sanitizeSavedHistory', () => {
  it('filters blocked schemes, bounds entry count, and drops oversized pageState', () => {
    const entries: NavigationEntry[] = [
      { url: 'file:///etc/passwd', title: 'Bad' },
      ...Array.from({ length: 60 }, (_, i) => ({
        url: `https://example.com/${i}`,
        title: `Page ${i}`,
        pageState: i === 55 ? 'x'.repeat(300_000) : 'small-state',
      })),
    ];
    const saved = sanitizeSavedHistory(entries, 56);
    expect(saved).not.toBeNull();
    expect(saved!.entries).toHaveLength(50);
    expect(saved!.entries.every((e) => e.url.startsWith('https://'))).toBe(true);
    expect(saved!.entries[saved!.index]!.url).toBe('https://example.com/55');
    expect(saved!.entries[saved!.index]!.pageState).toBeUndefined();
    expect(saved!.entries[saved!.index - 1]!.pageState).toBe('small-state');
  });
});
