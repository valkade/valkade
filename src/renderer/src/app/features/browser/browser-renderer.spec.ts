import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_SHARED_FRAME_MESSAGE, type BrowserTabState } from '@shared/browser/browser-ipc';
import { lucideAppProviders } from '../../lucide-setup';
import { BrowserFramePortBroker } from './browser-frame-port-broker';
import { BrowserTabStore } from './browser-tab-store';
import { BrowserViewComponent } from './browser-view/browser-view';
import { PortFrameSource } from './browser-view/frame-source';
import { bgraToRgba, createFramePainter, WebGl2FramePainter, type FramePainter } from './browser-view/frame-painter';
import {
  browserChatFileTab,
  chatFileTabBasename,
  chatFileTabFromPersisted,
  chatFileTabId,
  chatFileTabModelKey,
  openEditorFileRefFromTab,
  toPersistedOpenTab,
} from '../shell/app-chat-file-tabs';
import { singleSlotLayout } from '../shell/editor-grid/editor-grid-layout';
import { browserTabIdsIn, insertBackgroundTab, syncBrowserTabMeta } from '../shell/editor-grid/editor-grid-browser-tabs';
import { editorGridSlotView } from '../shell/app';
import { isBrowserTabModelKey } from '../workspace/open-editor-file-ref';
import {
  browserShortcutFor,
  ClickCounter,
  cssCursor,
  heldButtons,
  isAppAccelerator,
  keyToBrowserInput,
  mouseHistoryAction,
  pointerToBrowserInput,
  toPagePoint,
  wheelToBrowserInput,
} from './browser-view/browser-input-capture';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ID2 = '1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b';
const NO_MODS = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };

describe('browser tabs in the editor grid', () => {
  it('uses browser:<id> as tab id and model key, with no Monaco model', () => {
    const tab = browserChatFileTab({ id: ID, url: 'https://example.com/a', title: 'Example' });
    expect(chatFileTabId(tab)).toBe(`browser:${ID}`);
    expect(chatFileTabModelKey(tab)).toBe(`browser:${ID}`);
    expect(isBrowserTabModelKey(chatFileTabId(tab))).toBe(true);
    expect(openEditorFileRefFromTab(tab)).toBeNull();
    expect(chatFileTabBasename(browserChatFileTab({ id: ID, url: 'https://docs.example.org/x' }))).toBe('docs.example.org');
    expect(chatFileTabBasename(browserChatFileTab({ id: ID }))).toBe('New Tab');
  });

  it("labels tabs with the site's short name, then the host, then the page title", () => {
    const named = browserChatFileTab({ id: ID, url: 'https://www.github.com/o/r/pull/1', title: 'Fix the thing by someone · Pull Request #1', siteName: 'GitHub' });
    expect(chatFileTabBasename(named)).toBe('GitHub');
    expect(chatFileTabBasename(browserChatFileTab({ id: ID, url: 'https://www.github.com/o/r', title: 'o/r: a repo' }))).toBe('github.com');
    expect(chatFileTabBasename(browserChatFileTab({ id: ID, url: 'about:blank', title: 'Local page' }))).toBe('Local page');
    // A "site name" too long to be short is ignored rather than truncated.
    expect(browserChatFileTab({ id: ID, siteName: 'x'.repeat(41) }).browser!.siteName).toBeUndefined();
  });

  it('persists and restores the site short name', () => {
    const tab = browserChatFileTab({ id: ID, url: 'https://example.com/a', title: 'Example page', siteName: 'Example' });
    const persisted = toPersistedOpenTab(tab);
    expect(persisted).toEqual({ browser: { id: ID, url: 'https://example.com/a', title: 'Example page', siteName: 'Example' } });
    expect(chatFileTabFromPersisted(persisted!)).toEqual(tab);
  });

  it('persists normal tabs and never private ones', () => {
    const tab = browserChatFileTab({ id: ID, url: 'https://example.com/a', title: 'Example' });
    const persisted = toPersistedOpenTab(tab);
    expect(persisted).toEqual({ browser: { id: ID, url: 'https://example.com/a', title: 'Example' } });
    expect(chatFileTabFromPersisted(persisted!)).toEqual(tab);
    expect(toPersistedOpenTab(browserChatFileTab({ id: ID, ephemeral: true }))).toBeNull();
  });

  it('syncs titles from main without churning unchanged layouts', () => {
    const tab = browserChatFileTab({ id: ID, url: 'about:blank' });
    const layout = singleSlotLayout([tab], chatFileTabId(tab));
    expect(syncBrowserTabMeta(layout, new Map())).toBe(layout);
    const next = syncBrowserTabMeta(layout, new Map([[ID, { url: 'https://example.com/', title: 'Hello' }]]));
    expect(next).not.toBe(layout);
    expect(next.columns[0]!.slots[0]!.tabs[0]!.browser).toEqual({ id: ID, url: 'https://example.com/', title: 'Hello' });
    expect(syncBrowserTabMeta(next, new Map([[ID, { url: 'https://example.com/', title: 'Hello' }]]))).toBe(next);
    expect(browserTabIdsIn(next)).toEqual(new Set([ID]));
    const named = syncBrowserTabMeta(next, new Map([[ID, { url: 'https://example.com/', title: 'Hello', siteName: 'Example' }]]));
    expect(named.columns[0]!.slots[0]!.tabs[0]!.browser).toEqual({ id: ID, url: 'https://example.com/', title: 'Hello', siteName: 'Example' });
    const cleared = syncBrowserTabMeta(named, new Map([[ID, { url: 'https://other.example/', title: 'Other', siteName: '' }]]));
    expect(cleared.columns[0]!.slots[0]!.tabs[0]!.browser).toEqual({ id: ID, url: 'https://other.example/', title: 'Other' });
  });

  it('only syncs URLs that survive a reload (keeps the last good URL, or the origin)', () => {
    const tab = browserChatFileTab({ id: ID, url: 'https://example.com/a' });
    const layout = singleSlotLayout([tab], chatFileTabId(tab));
    const browserOf = (l: typeof layout) => l.columns[0]!.slots[0]!.tabs[0]!.browser;
    // A page that is not http(s) (error page, data: URL) keeps the last good URL.
    expect(syncBrowserTabMeta(layout, new Map([[ID, { url: 'chrome-error://chromewebdata/', title: '' }]]))).toBe(layout);
    const titled = syncBrowserTabMeta(layout, new Map([[ID, { url: 'data:text/html,hi', title: 'Hi' }]]));
    expect(browserOf(titled)).toEqual({ id: ID, url: 'https://example.com/a', title: 'Hi' });
    // An over-long URL falls back to its origin rather than being dropped on the next load.
    const long = syncBrowserTabMeta(layout, new Map([[ID, { url: `https://example.org/q?${'x'.repeat(2100)}`, title: '' }]]));
    expect(browserOf(long)).toEqual({ id: ID, url: 'https://example.org/' });
  });

  it('inserts background tabs after their opener without activating them', () => {
    const opener = browserChatFileTab({ id: ID });
    const layout = singleSlotLayout([opener, { relativePath: 'a.ts', outsideWorkspace: false }], chatFileTabId(opener));
    const popup = browserChatFileTab({ id: '1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b' });
    const slot = layout.columns[0]!.slots[0]!;
    const next = insertBackgroundTab(layout, slot.id, popup, chatFileTabId(opener)).columns[0]!.slots[0]!;
    expect(next.tabs.map(chatFileTabId)).toEqual([chatFileTabId(opener), chatFileTabId(popup), 'file:rel:a.ts']);
    expect(next.activeTabId).toBe(chatFileTabId(opener));
  });

  it('exposes the active browser tab to the slot body', () => {
    const tab = browserChatFileTab({ id: ID, url: 'https://example.com/' });
    const file = { relativePath: 'a.ts', outsideWorkspace: false };
    const layout = singleSlotLayout([file, tab], chatFileTabId(tab));
    const view = editorGridSlotView(layout.columns[0]!.slots[0]!);
    expect(view.browserTab?.id).toBe(ID);
    expect(view.hasBrowserTabs).toBe(true);
    expect(view.monacoActiveModelKey).toBeNull();
    expect(view.monacoOpenFileRelativePaths).toEqual(['a.ts']);
  });
});

describe('browser input capture', () => {
  const map = { left: 10, top: 20, scaleX: 1, scaleY: 1 };

  it('maps pointer, wheel and keys into page coordinates', () => {
    const down = pointerToBrowserInput('down', { clientX: 15, clientY: 30, button: 0, buttons: 1, ...NO_MODS, shiftKey: true }, map, 2);
    expect(down).toEqual({ kind: 'mouse', type: 'down', x: 5, y: 10, button: 'left', buttons: ['left'], clickCount: 2, modifiers: ['shift'] });
    expect(pointerToBrowserInput('move', { clientX: 15, clientY: 30, button: 0, buttons: 0, ...NO_MODS }, map, 2)).toMatchObject({ clickCount: 0 });
    expect(wheelToBrowserInput({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 3, deltaMode: 1, ...NO_MODS }, map, 400)).toMatchObject({ deltaY: 48 });
    expect(wheelToBrowserInput({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 1, deltaMode: 2, ...NO_MODS }, map, 400)).toMatchObject({ deltaY: 400 });
    expect(keyToBrowserInput('down', { key: 'a', code: 'KeyA', repeat: false, ...NO_MODS, ctrlKey: true })).toEqual({
      kind: 'key', type: 'down', key: 'a', code: 'KeyA', modifiers: ['control'], repeat: false,
    });
    expect(keyToBrowserInput('down', { key: 'Process', code: '', repeat: false, ...NO_MODS })).toBeNull();
    expect(heldButtons(5)).toEqual(['left', 'middle']);
  });

  it('scales pointer positions when the canvas does not show the page at its own size', () => {
    // A 1280 px page drawn into a 640 px canvas at (100, 50): the canvas midpoint is page x 640.
    const scaled = { left: 100, top: 50, scaleX: 2, scaleY: 2 };
    expect(toPagePoint(420, 250, scaled)).toEqual({ x: 640, y: 400 });
    expect(pointerToBrowserInput('move', { clientX: 420, clientY: 250, button: 0, buttons: 0, ...NO_MODS }, scaled, 0)).toMatchObject({ x: 640, y: 400 });
  });

  it('counts double and triple clicks', () => {
    const counter = new ClickCounter();
    expect(counter.down(0, 1, 1, 0)).toBe(1);
    expect(counter.down(0, 2, 1, 200)).toBe(2);
    expect(counter.down(0, 2, 2, 350)).toBe(3);
    expect(counter.down(0, 2, 2, 2000)).toBe(1);
    expect(counter.down(2, 2, 2, 2100)).toBe(1);
  });

  it('keeps browser shortcuts out of the page', () => {
    expect(browserShortcutFor({ key: 'r', ...NO_MODS, ctrlKey: true }, 'other', false)).toBe('reload');
    expect(browserShortcutFor({ key: 'R', ...NO_MODS, ctrlKey: true, shiftKey: true }, 'other', false)).toBe('reload-hard');
    expect(browserShortcutFor({ key: 'l', ...NO_MODS, metaKey: true }, 'mac', false)).toBe('focus-address');
    expect(browserShortcutFor({ key: 'ArrowLeft', ...NO_MODS, altKey: true }, 'other', false)).toBe('back');
    expect(browserShortcutFor({ key: 'Escape', ...NO_MODS }, 'other', true)).toBe('stop');
    expect(browserShortcutFor({ key: 'Escape', ...NO_MODS }, 'other', false)).toBeNull();
    expect(browserShortcutFor({ key: 'a', ...NO_MODS }, 'other', false)).toBeNull();
    expect([0, 1, 2, 3, 4].map(mouseHistoryAction)).toEqual([null, null, null, 'back', 'forward']);
  });

  it('leaves app-menu accelerators to Electron and keeps editing keys for the page', () => {
    const key = (k: string, code: string, mods: Partial<typeof NO_MODS> = {}) => ({ key: k, code, ...NO_MODS, ...mods });
    expect(isAppAccelerator(key('o', 'KeyO', { ctrlKey: true }), 'other')).toBe(true);
    expect(isAppAccelerator(key('n', 'KeyN', { ctrlKey: true }), 'other')).toBe(true);
    expect(isAppAccelerator(key(',', 'Comma', { ctrlKey: true }), 'other')).toBe(true);
    expect(isAppAccelerator(key('~', 'Backquote', { ctrlKey: true, shiftKey: true }), 'other')).toBe(true);
    expect(isAppAccelerator(key('w', 'KeyW', { ctrlKey: true }), 'other')).toBe(true);
    expect(isAppAccelerator(key('F11', 'F11'), 'other')).toBe(true);
    expect(isAppAccelerator(key('o', 'KeyO', { metaKey: true }), 'mac')).toBe(true);
    expect(isAppAccelerator(key('q', 'KeyQ', { metaKey: true }), 'mac')).toBe(true);
    for (const k of ['c', 'v', 'x', 'a', 'z', 'y', 'f']) {
      expect(isAppAccelerator(key(k, `Key${k.toUpperCase()}`, { ctrlKey: true }), 'other')).toBe(false);
    }
    expect(isAppAccelerator(key('Z', 'KeyZ', { ctrlKey: true, shiftKey: true }), 'other')).toBe(false);
    expect(isAppAccelerator(key('ArrowLeft', 'ArrowLeft', { ctrlKey: true }), 'other')).toBe(false);
    expect(isAppAccelerator(key('o', 'KeyO'), 'other')).toBe(false);
    expect(isAppAccelerator(key('o', 'KeyO', { ctrlKey: true }), 'mac')).toBe(false);
    expect(isAppAccelerator(key('Escape', 'Escape'), 'other')).toBe(false);
  });

  it('maps cursors (including Electron 45 text/nodrop types) and swizzles BGRA', () => {
    expect(cssCursor('hand')).toBe('pointer');
    expect(cssCursor('ibeam')).toBe('text');
    expect(cssCursor('text')).toBe('text');
    expect(cssCursor('nodrop')).toBe('no-drop');
    expect(cssCursor('no-drop')).toBe('no-drop');
    expect(cssCursor('pointer')).toBe('default');
    expect(cssCursor('grab')).toBe('grab');
    expect(cssCursor('custom')).toBe('default');
    expect([...bgraToRgba(new Uint8Array([1, 2, 3, 4]))]).toEqual([3, 2, 1, 4]);
  });
});

describe('GPU shared-texture frame pipeline & cleanup', () => {
  function fakeVideoFrame(w = 640, h = 480) {
    return {
      codedWidth: w,
      codedHeight: h,
      visibleRect: { x: 0, y: 0, width: w, height: h },
      close: vi.fn(),
    } as unknown as VideoFrame & { close: ReturnType<typeof vi.fn> };
  }

  it('buffers at most one unclaimed VideoFrame per attach epoch and closes dropped/expired frames', () => {
    const broker = new BrowserFramePortBroker();
    const f1 = fakeVideoFrame(320, 240);
    const f2 = fakeVideoFrame(640, 480);

    window.dispatchEvent(new MessageEvent('message', {
      source: window,
      data: { type: BROWSER_SHARED_FRAME_MESSAGE, tabId: ID, epoch: 3, seq: 1, fw: 320, fh: 240, scale: 1, frame: f1 },
    }));
    // Second frame for the same epoch replaces and closes the older unclaimed frame.
    window.dispatchEvent(new MessageEvent('message', {
      source: window,
      data: { type: BROWSER_SHARED_FRAME_MESSAGE, tabId: ID, epoch: 3, seq: 2, fw: 640, fh: 480, scale: 1, frame: f2 },
    }));
    expect(f1.close).toHaveBeenCalledTimes(1);
    expect(f2.close).not.toHaveBeenCalled();

    const received: VideoFrame[] = [];
    const unsub = broker.subscribeSharedFrames(ID, 3, (msg) => {
      received.push(msg.frame);
      msg.frame.close();
    });
    expect(received).toEqual([f2]);
    expect(f2.close).toHaveBeenCalledTimes(1);

    unsub();
    broker.ngOnDestroy();
  });

  it('PortFrameSource draws GPU VideoFrames, always closes them, and reports unload events', () => {
    const drawn: VideoFrame[] = [];
    const painter: FramePainter = {
      kind: 'webgl2',
      paint: vi.fn(),
      drawVideoFrame: vi.fn((vf) => drawn.push(vf)),
      drawBitmap: vi.fn(),
      releaseBuffers: vi.fn(),
      dispose: vi.fn(),
    };
    let sharedCb: ((msg: any) => void) | null = null;
    const unsubShared = vi.fn();
    const port = { onmessage: null as ((e: MessageEvent) => void) | null, start: vi.fn(), postMessage: vi.fn(), close: vi.fn() };
    const onGeometry = vi.fn();
    const onUnloaded = vi.fn();

    const source = new PortFrameSource({
      port: port as unknown as MessagePort,
      painter: () => painter,
      epoch: 5,
      onGeometry,
      onUnloaded,
      subscribeSharedFrames: (cb) => { sharedCb = cb; return unsubShared; },
    });

    const vf = fakeVideoFrame(800, 600);
    sharedCb!({ type: BROWSER_SHARED_FRAME_MESSAGE, tabId: ID, epoch: 5, seq: 1, fw: 800, fh: 600, scale: 2, frame: vf });
    expect(onGeometry).toHaveBeenCalledWith({ fw: 800, fh: 600, scale: 2 });
    expect(drawn).toEqual([vf]);
    expect(vf.close).toHaveBeenCalledTimes(1);

    port.onmessage?.({ data: { t: 'unloaded', epoch: 5 } } as MessageEvent);
    expect(onUnloaded).toHaveBeenCalledTimes(1);

    source.close();
    expect(unsubShared).toHaveBeenCalledTimes(1);
    expect(port.close).toHaveBeenCalledTimes(1);
  });

  it('WebGl2FramePainter releases shaders, shrinks buffers on hide, and frees context on dispose', () => {
    const loseContext = vi.fn();
    const gl = {
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
      TEXTURE_2D: 5, TEXTURE_MIN_FILTER: 6, TEXTURE_MAG_FILTER: 7, LINEAR: 8,
      TEXTURE_WRAP_S: 9, TEXTURE_WRAP_T: 10, CLAMP_TO_EDGE: 11, UNPACK_ALIGNMENT: 12,
      ARRAY_BUFFER: 13, STATIC_DRAW: 14, FLOAT: 15, RGBA8: 16, RGBA: 17, UNSIGNED_BYTE: 18, TRIANGLE_STRIP: 19,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      deleteShader: vi.fn(),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      deleteProgram: vi.fn(),
      createTexture: vi.fn(() => ({})),
      bindTexture: vi.fn(),
      texParameteri: vi.fn(),
      pixelStorei: vi.fn(),
      texImage2D: vi.fn(),
      texSubImage2D: vi.fn(),
      deleteTexture: vi.fn(),
      createBuffer: vi.fn(() => ({})),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      deleteBuffer: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      getUniformLocation: vi.fn(() => ({})),
      viewport: vi.fn(),
      useProgram: vi.fn(),
      uniform1i: vi.fn(),
      drawArrays: vi.fn(),
      isContextLost: vi.fn(() => false),
      getExtension: vi.fn((name: string) => (name === 'WEBGL_lose_context' ? { loseContext } : null)),
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => gl),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const painter = new WebGl2FramePainter(canvas, vi.fn());
    expect(canvas.getContext).toHaveBeenCalledWith('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      preserveDrawingBuffer: false,
    });
    expect(gl.deleteShader).toHaveBeenCalledTimes(2);

    const vf = fakeVideoFrame(1000, 700);
    painter.drawVideoFrame(vf);
    expect(canvas.width).toBe(1000);
    expect(canvas.height).toBe(700);
    expect(gl.texImage2D).toHaveBeenCalledWith(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, vf);

    painter.releaseBuffers();
    expect(canvas.width).toBe(1);
    expect(canvas.height).toBe(1);

    painter.dispose();
    expect(gl.deleteTexture).toHaveBeenCalledTimes(1);
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
    expect(loseContext).toHaveBeenCalledTimes(1);
  });

  it('createFramePainter throws when GL claimed the canvas but failed, and paints 2D when told to', () => {
    const ctx2d = { drawImage: vi.fn(), putImageData: vi.fn() };
    const brokenGl = fakeGl({ linkOk: false });
    const glCanvas = {
      width: 0, height: 0,
      getContext: vi.fn((kind: string) => (kind === 'webgl2' ? brokenGl : null)),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;
    expect(() => createFramePainter(glCanvas, vi.fn())).toThrow();

    const fresh = { width: 0, height: 0, getContext: vi.fn(() => ctx2d) } as unknown as HTMLCanvasElement;
    const painter = createFramePainter(fresh, vi.fn(), { webgl: false });
    expect(painter.kind).toBe('canvas2d');
    expect(fresh.getContext).toHaveBeenCalledTimes(1);
    expect(fresh.getContext).toHaveBeenCalledWith('2d', { alpha: false });
  });
});

/** Minimal WebGL2 stand-in: every call succeeds unless told otherwise. */
function fakeGl(opts: { linkOk?: boolean } = {}): WebGL2RenderingContext {
  let lost = false;
  return new Proxy({}, {
    get: (_target, prop) => {
      if (prop === 'isContextLost') return () => lost;
      if (prop === 'loseForTest') return () => { lost = true; };
      if (prop === 'getShaderParameter') return () => true;
      if (prop === 'getProgramParameter') return () => opts.linkOk !== false;
      if (prop === 'getProgramInfoLog' || prop === 'getShaderInfoLog') return () => 'failed';
      if (prop === 'getAttribLocation') return () => 0;
      if (prop === 'getExtension') return () => null;
      if (typeof prop === 'string' && /^[A-Z0-9_]+$/.test(prop)) return 1;
      if (prop === 'then') return undefined;
      return () => ({});
    },
  }) as unknown as WebGL2RenderingContext;
}

describe('BrowserViewComponent address bar & hover cursor', () => {
  const origResizeObserver = globalThis.ResizeObserver;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    window.matchMedia = vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    globalThis.ResizeObserver = origResizeObserver;
    window.matchMedia = origMatchMedia;
  });

  function tabState(overrides: Partial<BrowserTabState> = {}): BrowserTabState {
    return {
      tabId: ID,
      url: 'about:blank',
      title: '',
      siteName: '',
      faviconDataUrl: null,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      ephemeral: false,
      control: { mode: 'user', userHold: false, since: 1 },
      crashed: false,
      lastError: null,
      blocked: null,
      audible: false,
      recording: false,
      unloaded: false,
      renderMode: 'gpu',
      viewport: { width: 800, height: 600, scaleFactor: 1 },
      createdBy: 'user',
      ...overrides,
    };
  }

  it('keeps the submitted and resolved URL visible in the address bar while navigating', async () => {
    let resolveNav!: (v: { ok: true; url: string } | { ok: false; error: string }) => void;
    const navigate = vi.fn(() => new Promise<{ ok: true; url: string } | { ok: false; error: string }>((r) => { resolveNav = r; }));
    const ensureTab = vi.fn(async () => ({ ok: true as const, tab: tabState() }));
    TestBed.configureTestingModule({
      imports: [BrowserViewComponent],
      providers: [...lucideAppProviders],
    });
    const store = TestBed.inject(BrowserTabStore);
    vi.spyOn(store, 'navigate').mockImplementation(navigate);
    vi.spyOn(store, 'ensureTab').mockImplementation(ensureTab);

    const fixture = TestBed.createComponent(BrowserViewComponent);
    fixture.componentRef.setInput('tab', { id: ID, url: 'about:blank' });
    fixture.componentRef.setInput('visible', false);
    fixture.detectChanges();

    const root = fixture.nativeElement as HTMLElement;
    const input = root.querySelector('.browser-address__input') as HTMLInputElement;
    const form = root.querySelector('form.browser-address') as HTMLFormElement;
    expect(input.value).toBe('');

    // Focus, type a URL, and submit while the tab is still on about:blank.
    input.dispatchEvent(new FocusEvent('focus'));
    input.value = 'example.com/docs';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    fixture.detectChanges();

    // Immediately after submit (before navigate resolves or did-navigate fires), URL stays populated.
    expect(input.value).toBe('example.com/docs');

    // Let ensureTab resolve so store.navigate() is invoked.
    await Promise.resolve();
    expect(navigate).toHaveBeenCalledWith(ID, 'example.com/docs');

    // Once main resolves the address bar input, it upgrades to the canonical URL while still loading.
    resolveNav({ ok: true, url: 'https://example.com/docs' });
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    expect(input.value).toBe('https://example.com/docs');

    // Focusing while still loading edits the pending URL rather than blanking it.
    input.dispatchEvent(new FocusEvent('focus'));
    fixture.detectChanges();
    expect(input.value).toBe('https://example.com/docs');
    input.dispatchEvent(new FocusEvent('blur'));
    fixture.detectChanges();
    expect(input.value).toBe('https://example.com/docs');

    // Once did-navigate commits, the committed URL continues displaying seamlessly.
    (store as unknown as { applyState(s: BrowserTabState): void }).applyState(
      tabState({ url: 'https://example.com/docs', loading: false }),
    );
    fixture.detectChanges();
    expect(input.value).toBe('https://example.com/docs');

    // Cursor updates from store reflect onto the stage for text/pointer/nodrop.
    const stage = root.querySelector('.browser-stage') as HTMLElement;
    store.cursors.set(new Map([[ID, 'text']]));
    fixture.detectChanges();
    expect(stage.style.cursor).toBe('text');

    store.cursors.set(new Map([[ID, 'hand']]));
    fixture.detectChanges();
    expect(stage.style.cursor).toBe('pointer');

    store.cursors.set(new Map([[ID, 'nodrop']]));
    fixture.detectChanges();
    expect(stage.style.cursor).toBe('no-drop');
  });

  it('restores the previous committed URL when a submitted navigation is rejected', async () => {
    TestBed.configureTestingModule({
      imports: [BrowserViewComponent],
      providers: [...lucideAppProviders],
    });
    const store = TestBed.inject(BrowserTabStore);
    vi.spyOn(store, 'ensureTab').mockResolvedValue({ ok: true, tab: tabState({ url: 'https://committed.example/' }) });
    vi.spyOn(store, 'navigate').mockResolvedValue({ ok: false, error: 'Blocked' });
    (store as unknown as { applyState(s: BrowserTabState): void }).applyState(
      tabState({ url: 'https://committed.example/' }),
    );

    const fixture = TestBed.createComponent(BrowserViewComponent);
    fixture.componentRef.setInput('tab', { id: ID, url: 'https://committed.example/' });
    fixture.componentRef.setInput('visible', false);
    fixture.detectChanges();

    const root = fixture.nativeElement as HTMLElement;
    const input = root.querySelector('.browser-address__input') as HTMLInputElement;
    const form = root.querySelector('form.browser-address') as HTMLFormElement;
    expect(input.value).toBe('https://committed.example/');

    input.dispatchEvent(new FocusEvent('focus'));
    input.value = 'javascript:alert(1)';
    input.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(input.value).toBe('https://committed.example/');
  });

  it('renders a pixel-exact simulated agent cursor with shape mirroring, press state, and click ripples', () => {
    TestBed.configureTestingModule({
      imports: [BrowserViewComponent],
      providers: [...lucideAppProviders],
    });
    const store = TestBed.inject(BrowserTabStore);
    (store as unknown as { applyState(s: BrowserTabState): void }).applyState(
      tabState({ control: { mode: 'agent', agentLabel: 'Agent', userHold: false, since: 1 } }),
    );

    const fixture = TestBed.createComponent(BrowserViewComponent);
    fixture.componentRef.setInput('tab', { id: ID, url: 'about:blank' });
    fixture.componentRef.setInput('visible', false);
    fixture.detectChanges();

    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('.browser-agent-pointer')).toBeNull();

    // Move pointer -> default arrow SVG positioned via translate3d at exact DIP coordinates.
    store.agentPointers.set(new Map([[ID, { x: 142, y: 88, pressed: false, clickSeq: 0, at: Date.now() }]]));
    fixture.detectChanges();
    const pointerEl = root.querySelector('.browser-agent-pointer') as HTMLElement;
    expect(pointerEl).not.toBeNull();
    expect(pointerEl.style.transform).toBe('translate3d(142px, 88px, 0)');
    expect(pointerEl.classList.contains('is-pressed')).toBe(false);
    expect(pointerEl.querySelector('.browser-agent-pointer__svg--arrow')).not.toBeNull();
    expect(root.querySelectorAll('.browser-agent-ripple')).toHaveLength(0);

    // Chromium reports hand cursor -> simulated cursor switches to hand SVG; mouseDown sets pressed + spawns ripple.
    store.cursors.set(new Map([[ID, 'hand']]));
    store.agentPointers.set(new Map([[ID, { x: 142, y: 88, pressed: true, clickSeq: 1, at: Date.now() }]]));
    fixture.detectChanges();
    expect(pointerEl.classList.contains('is-pressed')).toBe(true);
    expect(pointerEl.querySelector('.browser-agent-pointer__svg--hand')).not.toBeNull();
    expect(root.querySelectorAll('.browser-agent-ripple')).toHaveLength(1);

    // Chromium reports text cursor -> simulated cursor switches to I-beam SVG; mouseUp clears pressed.
    store.cursors.set(new Map([[ID, 'ibeam']]));
    store.agentPointers.set(new Map([[ID, { x: 142, y: 88, pressed: false, clickSeq: 1, at: Date.now() }]]));
    fixture.detectChanges();
    expect(pointerEl.classList.contains('is-pressed')).toBe(false);
    expect(pointerEl.querySelector('.browser-agent-pointer__svg--text')).not.toBeNull();

    // Returning control to user hides the simulated cursor overlay.
    (store as unknown as { applyState(s: BrowserTabState): void }).applyState(
      tabState({ control: { mode: 'user', userHold: false, since: 2 } }),
    );
    fixture.detectChanges();
    expect(root.querySelector('.browser-agent-pointer')).toBeNull();
  });

  it('shows a subtle viewfinder capture effect for element and viewport screenshots and clears it automatically', () => {
    vi.useFakeTimers();
    try {
      TestBed.configureTestingModule({
        imports: [BrowserViewComponent],
        providers: [...lucideAppProviders],
      });
      const store = TestBed.inject(BrowserTabStore);
      // Read-only screenshots can run even when the tab is in user mode (not agentDriving).
      (store as unknown as { applyState(s: BrowserTabState): void }).applyState(
        tabState({ control: { mode: 'user', userHold: false, since: 1 } }),
      );

      const fixture = TestBed.createComponent(BrowserViewComponent);
      fixture.componentRef.setInput('tab', { id: ID, url: 'https://example.com/' });
      fixture.componentRef.setInput('visible', false);
      fixture.detectChanges();

      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.browser-capture-fx')).toBeNull();

      // Element screenshot -> framed viewfinder box at exact viewport CSS coordinates.
      store.screenshotCaptures.set(
        new Map([[ID, { rect: { x: 48, y: 96, width: 240, height: 160 }, fullPage: false, seq: 1, at: Date.now() }]]),
      );
      fixture.detectChanges();
      const elementFx = root.querySelector('.browser-capture-fx--element') as HTMLElement;
      expect(elementFx).not.toBeNull();
      expect(elementFx.style.left).toBe('48px');
      expect(elementFx.style.top).toBe('96px');
      expect(elementFx.style.width).toBe('240px');
      expect(elementFx.style.height).toBe('160px');
      expect(elementFx.querySelectorAll('.browser-capture-fx__corner')).toHaveLength(4);

      // Full-stage screenshot -> stage-wide subtle inset frame.
      store.screenshotCaptures.set(new Map([[ID, { fullPage: false, seq: 2, at: Date.now() }]]));
      fixture.detectChanges();
      expect(root.querySelector('.browser-capture-fx--stage')).not.toBeNull();

      // Auto-dismisses cleanly after the animation TTL.
      vi.advanceTimersByTime(600);
      fixture.detectChanges();
      expect(root.querySelector('.browser-capture-fx')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('connection, focus and input', () => {
    type AttachResult = { ok: true; epoch: number } | { ok: false; error: string };
    interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void }
    function deferred<T>(): Deferred<T> {
      let resolve!: (v: T) => void;
      return { promise: new Promise<T>((r) => { resolve = r; }), resolve };
    }
    const flush = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    function fakePort() {
      return { onmessage: null as ((e: MessageEvent) => void) | null, start: vi.fn(), postMessage: vi.fn(), close: vi.fn() };
    }

    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
        { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect,
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function setup(opts: { autoAttach?: boolean } = {}) {
      TestBed.configureTestingModule({ imports: [BrowserViewComponent], providers: [...lucideAppProviders] });
      const store = TestBed.inject(BrowserTabStore);
      const broker = TestBed.inject(BrowserFramePortBroker);
      const attaches: (Deferred<AttachResult> & { tabId: string })[] = [];
      let nextEpoch = 1;
      const api = {
        attachBrowserView: vi.fn((req: { tabId: string }) => {
          if (opts.autoAttach) return Promise.resolve<AttachResult>({ ok: true, epoch: nextEpoch++ });
          const d = deferred<AttachResult>();
          attaches.push({ ...d, tabId: req.tabId });
          return d.promise;
        }),
        detachBrowserView: vi.fn(async () => undefined),
        setBrowserVisible: vi.fn(),
        setBrowserViewport: vi.fn(),
        setBrowserFocus: vi.fn(),
        sendBrowserInput: vi.fn(),
        browserSupportsSharedTexture: true,
      };
      Object.defineProperty(store, 'api', { get: () => api, configurable: true });
      vi.spyOn(store, 'ensureTab').mockImplementation(async (req) => ({ ok: true, tab: tabState({ tabId: req.tabId }) }));
      const claims: (Deferred<MessagePort | null> & { tabId: string; epoch: number; port: ReturnType<typeof fakePort> })[] = [];
      vi.spyOn(broker, 'claim').mockImplementation((tabId, epoch) => {
        const d = deferred<MessagePort | null>();
        const port = fakePort();
        claims.push({ ...d, tabId, epoch, port });
        if (opts.autoAttach) d.resolve(port as unknown as MessagePort);
        return d.promise;
      });
      const shared: ((msg: any) => void)[] = [];
      const unsubShared = vi.fn();
      vi.spyOn(broker, 'subscribeSharedFrames').mockImplementation((_tabId, _epoch, listener) => {
        shared.push(listener);
        return unsubShared;
      });
      const fixture = TestBed.createComponent(BrowserViewComponent);
      const root = fixture.nativeElement as HTMLElement;
      const sink = root.querySelector('.browser-key-sink') as HTMLTextAreaElement;
      return { store, broker, api, attaches, claims, shared, unsubShared, fixture, root, sink };
    }

    it('gives back what a connect acquired when the view is destroyed mid-connect', async () => {
      const h = setup();
      h.fixture.componentRef.setInput('tab', { id: ID, url: 'https://example.com/' });
      h.fixture.componentRef.setInput('visible', true);
      h.fixture.detectChanges();
      await flush();
      expect(h.api.attachBrowserView).toHaveBeenCalledTimes(1);
      h.attaches[0]!.resolve({ ok: true, epoch: 4 });
      await flush();
      expect(h.claims).toHaveLength(1);

      h.fixture.destroy();
      h.claims[0]!.resolve(h.claims[0]!.port as unknown as MessagePort);
      await flush();
      expect(h.claims[0]!.port.close).toHaveBeenCalledTimes(1);
      expect(h.api.detachBrowserView).toHaveBeenCalledWith(ID, 4);
      expect(h.broker.subscribeSharedFrames).not.toHaveBeenCalled();
    });

    it('never re-creates the tab or attaches once destroyed before the first await settles', async () => {
      const h = setup();
      h.fixture.componentRef.setInput('tab', { id: ID, url: 'https://example.com/' });
      h.fixture.componentRef.setInput('visible', true);
      h.fixture.detectChanges();
      h.fixture.destroy();
      await flush();
      expect(h.store.ensureTab).not.toHaveBeenCalled();
      expect(h.api.attachBrowserView).not.toHaveBeenCalled();
    });

    it('lets only the latest of overlapping connects (A→B→A) attach or clear the in-flight state', async () => {
      const h = setup();
      const show = async (id: string) => {
        h.fixture.componentRef.setInput('tab', { id, url: 'https://example.com/' });
        h.fixture.detectChanges();
        await flush();
      };
      h.fixture.componentRef.setInput('visible', true);
      await show(ID);
      await show(ID2);
      await show(ID);
      expect(h.attaches.map((a) => a.tabId)).toEqual([ID, ID2, ID]);

      // The superseded calls finish first: they detach what they got and leave `connecting` alone.
      h.attaches[0]!.resolve({ ok: true, epoch: 1 });
      h.attaches[1]!.resolve({ ok: true, epoch: 2 });
      await flush();
      expect(h.api.detachBrowserView).toHaveBeenCalledWith(ID, 1);
      expect(h.api.detachBrowserView).toHaveBeenCalledWith(ID2, 2);
      expect(h.claims).toHaveLength(0);
      h.fixture.componentRef.setInput('visible', false);
      h.fixture.detectChanges();
      h.fixture.componentRef.setInput('visible', true);
      h.fixture.detectChanges();
      await flush();
      expect(h.api.attachBrowserView).toHaveBeenCalledTimes(3);

      h.attaches[2]!.resolve({ ok: true, epoch: 3 });
      await flush();
      expect(h.claims.map((c) => [c.tabId, c.epoch])).toEqual([[ID, 3]]);
      h.claims[0]!.resolve(h.claims[0]!.port as unknown as MessagePort);
      await flush();
      expect(h.broker.subscribeSharedFrames).toHaveBeenCalledTimes(1);
      expect(h.claims[0]!.port.close).not.toHaveBeenCalled();
      expect(h.api.detachBrowserView).toHaveBeenCalledTimes(2);
    });

    it('tells tabs about page focus on attach and disconnect', async () => {
      const h = setup({ autoAttach: true });
      h.fixture.componentRef.setInput('tab', { id: ID, url: 'https://example.com/' });
      h.fixture.componentRef.setInput('visible', true);
      h.fixture.detectChanges();
      await flush();
      expect(h.api.setBrowserFocus).toHaveBeenLastCalledWith(ID, false);
      h.sink.focus();
      expect(h.api.setBrowserFocus).toHaveBeenLastCalledWith(ID, true);

      // Switching tabs while the page has focus: the old tab blurs, the new one is focused.
      h.fixture.componentRef.setInput('tab', { id: ID2, url: 'https://example.com/' });
      h.fixture.detectChanges();
      await flush();
      expect(h.api.setBrowserFocus).toHaveBeenCalledWith(ID, false);
      expect(h.api.setBrowserFocus).toHaveBeenLastCalledWith(ID2, true);
      h.sink.blur();
    });

    it('lets app accelerators and Escape through while forwarding editing keys to the page', async () => {
      const h = setup({ autoAttach: true });
      h.fixture.componentRef.setInput('tab', { id: ID, url: 'https://example.com/' });
      h.fixture.componentRef.setInput('visible', true);
      h.fixture.detectChanges();
      await flush();
      const seenByDocument: string[] = [];
      const onDocKey = (e: KeyboardEvent) => seenByDocument.push(e.key);
      document.addEventListener('keydown', onDocKey);
      const press = (init: KeyboardEventInit) => {
        const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
        h.sink.dispatchEvent(e);
        return e;
      };
      try {
        const open = press({ key: 'o', code: 'KeyO', ctrlKey: true });
        expect(open.defaultPrevented).toBe(false);
        expect(h.api.sendBrowserInput).not.toHaveBeenCalled();
        expect(press({ key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);

        const copy = press({ key: 'c', code: 'KeyC', ctrlKey: true });
        expect(copy.defaultPrevented).toBe(true);
        expect(h.api.sendBrowserInput).toHaveBeenLastCalledWith(ID, expect.objectContaining({ kind: 'key', key: 'c', modifiers: ['control'] }));

        press({ key: 'Escape', code: 'Escape' });
        expect(h.api.sendBrowserInput).toHaveBeenLastCalledWith(ID, expect.objectContaining({ kind: 'key', key: 'Escape' }));
        expect(seenByDocument).toEqual(['o', '~', 'Escape']);
      } finally {
        document.removeEventListener('keydown', onDocKey);
      }
    });

    it('releases a held mouse button when the pointer is cancelled', async () => {
      const h = setup({ autoAttach: true });
      h.fixture.componentRef.setInput('tab', { id: ID, url: 'https://example.com/' });
      h.fixture.componentRef.setInput('visible', true);
      h.fixture.detectChanges();
      await flush();
      const stage = h.root.querySelector('.browser-stage') as HTMLElement;
      let captured = false;
      Object.assign(stage, {
        setPointerCapture: () => { captured = true; },
        releasePointerCapture: () => { captured = false; },
        hasPointerCapture: () => captured,
      });
      const canvas = h.root.querySelector('canvas') as HTMLCanvasElement;
      const mouse = () => h.api.sendBrowserInput.mock.calls
        .map((c) => (c as unknown[])[1] as { kind: string; type?: string; button?: string; buttons?: string[] })
        .filter((e) => e.kind === 'mouse' && (e.type === 'down' || e.type === 'up'));

      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, button: 2, buttons: 2, clientX: 5, clientY: 5 }));
      stage.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }));
      stage.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1 }));
      expect(mouse().map((e) => [e.type, e.button, e.buttons])).toEqual([['down', 'right', ['right']], ['up', 'right', []]]);

      // A normal click's own lostpointercapture sends nothing extra.
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 2, button: 0, buttons: 1 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 2, button: 0, buttons: 0 }));
      stage.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 2 }));
      expect(mouse().map((e) => e.type)).toEqual(['down', 'up', 'down', 'up']);
    });

    it('goes back/forward on the mouse side buttons without sending them to the page', async () => {
      const h = setup({ autoAttach: true });
      h.fixture.componentRef.setInput('tab', { id: ID, url: 'https://example.com/' });
      h.fixture.componentRef.setInput('visible', true);
      h.fixture.detectChanges();
      await flush();
      const history = vi.spyOn(h.store, 'history').mockImplementation(() => undefined);
      const stage = h.root.querySelector('.browser-stage') as HTMLElement;
      Object.assign(stage, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: () => false });
      const canvas = h.root.querySelector('canvas') as HTMLCanvasElement;
      const toolbar = h.root.querySelector('.browser-toolbar') as HTMLElement;
      const fire = (target: HTMLElement, type: 'pointerdown' | 'pointerup', button: number) => {
        const e = new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button, buttons: 0, clientX: 5, clientY: 5 });
        target.dispatchEvent(e);
        return e;
      };

      const down = fire(canvas, 'pointerdown', 3);
      expect(down.defaultPrevented).toBe(true);
      expect(history).not.toHaveBeenCalled();
      fire(canvas, 'pointerup', 3);
      expect(history).toHaveBeenLastCalledWith(ID, 'back');

      // The toolbar counts too; forward is button 4.
      fire(toolbar, 'pointerdown', 4);
      fire(toolbar, 'pointerup', 4);
      expect(history).toHaveBeenLastCalledWith(ID, 'forward');

      // A release whose press started elsewhere does nothing.
      fire(canvas, 'pointerup', 3);
      expect(history).toHaveBeenCalledTimes(2);
      expect(h.api.sendBrowserInput).not.toHaveBeenCalledWith(ID, expect.objectContaining({ kind: 'mouse', type: 'down' }));
      expect(h.api.sendBrowserInput).not.toHaveBeenCalledWith(ID, expect.objectContaining({ kind: 'mouse', type: 'up' }));
    });

    it('swaps in a fresh Canvas2D canvas after the GL context is lost', async () => {
      const ctx2d = { drawImage: vi.fn(), putImageData: vi.fn() };
      const kinds = new WeakMap<HTMLCanvasElement, string>();
      const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
        const had = kinds.get(this);
        if (had && had !== kind) return null; // a canvas keeps the first kind of context it hands out
        kinds.set(this, kind);
        return (kind === 'webgl2' ? fakeGl() : ctx2d) as unknown as RenderingContext;
      } as unknown as HTMLCanvasElement['getContext']);
      const h = setup({ autoAttach: true });
      h.fixture.componentRef.setInput('tab', { id: ID, url: 'https://example.com/' });
      h.fixture.componentRef.setInput('visible', true);
      h.fixture.detectChanges();
      await flush();
      const frame = () => ({ codedWidth: 100, codedHeight: 50, visibleRect: { width: 100, height: 50 }, close: vi.fn() });
      const deliver = () => {
        const f = frame();
        h.shared[0]!({ tabId: ID, epoch: 1, seq: 1, fw: 100, fh: 50, scale: 1, frame: f });
        return f;
      };

      deliver();
      const first = h.root.querySelector('canvas') as HTMLCanvasElement;
      expect(kinds.get(first)).toBe('webgl2');

      first.dispatchEvent(new Event('webglcontextlost'));
      // Until the new canvas renders, frames are dropped (and still closed) instead of throwing.
      const dropped = deliver();
      expect(dropped.close).toHaveBeenCalledTimes(1);
      expect(ctx2d.drawImage).not.toHaveBeenCalled();

      h.fixture.detectChanges();
      await flush();
      const second = h.root.querySelector('canvas') as HTMLCanvasElement;
      expect(second).not.toBe(first);
      expect(h.root.querySelectorAll('canvas')).toHaveLength(1);
      expect(h.claims[0]!.port.postMessage).toHaveBeenCalledWith({ t: 'full' });

      deliver();
      expect(kinds.get(second)).toBe('2d');
      expect(ctx2d.drawImage).toHaveBeenCalledTimes(1);
      expect(getContext.mock.contexts.filter((c) => c === second)).toHaveLength(1);
    });
  });
});
