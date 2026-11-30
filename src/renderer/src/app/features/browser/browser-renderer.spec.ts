import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_SHARED_FRAME_MESSAGE, type BrowserTabState } from '@shared/browser/browser-ipc';
import { lucideAppProviders } from '../../lucide-setup';
import { BrowserFramePortBroker } from './browser-frame-port-broker';
import { BrowserTabStore } from './browser-tab-store';
import { BrowserViewComponent } from './browser-view/browser-view';
import { PortFrameSource } from './browser-view/frame-source';
import { bgraToRgba, WebGl2FramePainter, type FramePainter } from './browser-view/frame-painter';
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
  keyToBrowserInput,
  pointerToBrowserInput,
  toPagePoint,
  wheelToBrowserInput,
} from './browser-view/browser-input-capture';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const NO_MODS = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };

describe('browser tabs in the editor grid', () => {
  it('uses browser:<id> as tab id and model key, with no Monaco model', () => {
    const tab = browserChatFileTab({ id: ID, url: 'https://example.com/a', title: 'Example' });
    expect(chatFileTabId(tab)).toBe(`browser:${ID}`);
    expect(chatFileTabModelKey(tab)).toBe(`browser:${ID}`);
    expect(isBrowserTabModelKey(chatFileTabId(tab))).toBe(true);
    expect(openEditorFileRefFromTab(tab)).toBeNull();
    expect(chatFileTabBasename(tab)).toBe('Example');
    expect(chatFileTabBasename(browserChatFileTab({ id: ID, url: 'https://docs.example.org/x' }))).toBe('docs.example.org');
    expect(chatFileTabBasename(browserChatFileTab({ id: ID }))).toBe('New Tab');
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
});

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
});
