import { describe, expect, it, vi } from 'vitest';
import { buildAxSnapshot, extractMediaElementHints, type AXNode, type DomSnapshotPayload } from './ax-snapshot';
import { CdpController, SCREENSHOT_MAX_FULL_PAGE_HEIGHT, type CdpControllerHost, type CdpControllerOptions } from './cdp-controller';
import { RefTable } from './element-refs';
import { DEFAULT_AGENT_POINTER_MOTION } from '../input/agent-pointer-motion';
import { ControlArbiter } from '../input/control-arbiter';
import { InputRouter } from '../input/input-router';

const v = (value: unknown) => ({ value });

const TREE: AXNode[] = [
  { nodeId: '1', role: v('RootWebArea'), name: v('Sign in'), childIds: ['2', '3', '6'], backendDOMNodeId: 1, properties: [{ name: 'focusable', value: v(true) }] },
  { nodeId: '2', parentId: '1', role: v('heading'), name: v('Welcome back'), childIds: ['2a'], properties: [{ name: 'level', value: v(1) }] },
  { nodeId: '2a', parentId: '2', role: v('StaticText'), name: v('Welcome back') },
  { nodeId: '3', parentId: '1', role: v('generic'), childIds: ['4', '5'] },
  { nodeId: '4', parentId: '3', role: v('textbox'), name: v('Email'), value: v('a@b.c'), backendDOMNodeId: 40, properties: [{ name: 'focused', value: v(true) }] },
  { nodeId: '5', parentId: '3', role: v('button'), name: v('Continue'), backendDOMNodeId: 50, childIds: [] },
  { nodeId: '6', parentId: '1', ignored: true, childIds: ['7'] },
  { nodeId: '7', parentId: '6', role: v('link'), name: v('Help'), backendDOMNodeId: 70, properties: [{ name: 'url', value: v('https://example.com/help') }] },
];

describe('buildAxSnapshot', () => {
  it('renders roles, names, states and refs, flattening noise', () => {
    const refs = new RefTable();
    const snap = buildAxSnapshot(TREE, refs);
    expect(snap.text).toBe([
      '- heading "Welcome back" [level=1]',
      '- textbox "Email" [ref=e1] [value="a@b.c"] [focused]',
      '- button "Continue" [ref=e2]',
      '- link "Help" [ref=e3] [url=https://example.com/help]',
    ].join('\n'));
    expect(snap.refCount).toBe(3);
    expect(snap.refs).toEqual({ e1: 'textbox "Email"', e2: 'button "Continue"', e3: 'link "Help"' });
    expect(snap.truncated).toBe(false);
  });

  it('keeps refs stable across snapshots and retires them on navigation', () => {
    const refs = new RefTable();
    buildAxSnapshot(TREE, refs);
    const again = buildAxSnapshot(TREE, refs);
    expect(again.refs['e2']).toBe('button "Continue"');
    expect(refs.resolve('e2')).toBe(50);
    refs.invalidate();
    expect(() => refs.resolve('e2')).toThrow(expect.objectContaining({ code: 'STALE_REF' }));
    expect(() => refs.resolve('e99')).toThrow(expect.objectContaining({ code: 'REF_NOT_FOUND' }));
    const fresh = buildAxSnapshot(TREE, refs);
    expect(Object.keys(fresh.refs)).toEqual(['e4', 'e5', 'e6']);
  });

  it('truncates large pages and says so', () => {
    const nodes: AXNode[] = [{ nodeId: 'r', role: v('RootWebArea'), childIds: [] }];
    for (let i = 0; i < 500; i++) {
      nodes[0]!.childIds!.push(`b${i}`);
      nodes.push({ nodeId: `b${i}`, parentId: 'r', role: v('button'), name: v(`Button ${i}`), backendDOMNodeId: 1000 + i });
    }
    const snap = buildAxSnapshot(nodes, new RefTable(), { maxChars: 2000, maxNodes: 1500 });
    expect(snap.truncated).toBe(true);
    expect(snap.text.length).toBeLessThan(2200);
    expect(snap.text.endsWith('snapshot again)')).toBe(true);
  });

  it('omits [value=...] on protected password textboxes', () => {
    const nodes: AXNode[] = [
      { nodeId: '1', role: v('RootWebArea'), childIds: ['2'] },
      {
        nodeId: '2',
        parentId: '1',
        role: v('textbox'),
        name: v('Password'),
        value: v('s3cr3t'),
        backendDOMNodeId: 20,
        properties: [{ name: 'protected', value: v(true) }],
      },
    ];
    const snap = buildAxSnapshot(nodes, new RefTable());
    expect(snap.text).toBe('- textbox "Password" [ref=e1]');
    expect(snap.text).not.toContain('s3cr3t');
  });

  it('assigns stable refs to image, canvas, svg and figure roles and enriches them with DOMSnapshot hints', () => {
    const nodes: AXNode[] = [
      { nodeId: '1', role: v('RootWebArea'), childIds: ['2', '3', '4', '5'] },
      { nodeId: '2', parentId: '1', role: v('image'), name: v('Hero banner'), backendDOMNodeId: 201 },
      { nodeId: '3', parentId: '1', role: v('Canvas'), name: v(''), backendDOMNodeId: 202 },
      { nodeId: '4', parentId: '1', role: v('none'), ignored: true, backendDOMNodeId: 203 },
      { nodeId: '5', parentId: '1', role: v('figure'), name: v('Architecture'), backendDOMNodeId: 204 },
    ];
    // 2x DPR DOMSnapshot: bounds are device px (divided by scaleFactor=2 -> CSS px).
    const domSnap: DomSnapshotPayload = {
      strings: [
        'HTML', 'IMG', 'CANVAS', 'svg', 'visible', 'hidden', '1', '0',
        'alt', 'src', 'aria-label', 'title',
        'Hero banner', 'https://cdn.example/photos/sunset.jpg?token=secret#frag',
        'Sales chart', 'data:image/png;base64,AAAA', 'Tiny icon',
      ],
      documents: [{
        nodes: {
          parentIndex: [-1, 0, 0, 0, 0, 0, 0, 5],
          nodeName: [0, 1, 2, 1, 1, 3, 1, 3],
          backendNodeId: [1, 201, 202, 203, 205, 206, 207, 208],
          attributes: [
            [],
            [8, 12], // img#201 alt="Hero banner"
            [10, 14], // canvas#202 aria-label="Sales chart"
            [8, 6, 9, 13], // img#203 alt="1"? Wait: let's test empty alt + src basename below!
            [9, 15, 11, 16], // img#205 tiny 16x16 icon
            [], // svg#206 160x120 CSS px
            [9, 13], // img#207 hidden
            [], // nested svg#208 inside svg#206
          ],
        },
        layout: {
          nodeIndex: [1, 2, 3, 4, 5, 6, 7],
          bounds: [
            [0, 0, 1200, 600], // 201 -> 600x300
            [0, 300, 800, 400], // 202 -> 400x200
            [0, 700, 640, 480], // 203 -> 320x240 (AX-ignored img)
            [0, 0, 32, 32], // 205 -> 16x16 (too small for supplemental)
            [0, 900, 320, 240], // 206 -> 160x120 (AX-ignored svg)
            [0, 0, 400, 400], // 207 -> hidden
            [0, 900, 200, 200], // 208 -> nested svg (skipped)
          ],
          styles: [
            [4, 6],
            [4, 6],
            [4, 6],
            [4, 6],
            [4, 6],
            [5, 6], // visibility: hidden
            [4, 6],
          ],
        },
      }],
    };
    // Make img#203 have empty alt so filename extraction from src (stripping ?token=secret#frag) is exercised.
    domSnap.strings!.push('');
    domSnap.documents![0]!.nodes!.attributes![3] = [8, domSnap.strings!.length - 1, 9, 13];

    const hints = extractMediaElementHints(domSnap, 2);
    expect(hints.map((h) => [h.backendNodeId, h.kind, h.name, h.width, h.height])).toEqual([
      [201, 'image', 'Hero banner', 600, 300],
      [202, 'canvas', 'Sales chart', 400, 200],
      [203, 'image', 'sunset.jpg', 320, 240],
      [205, 'image', 'Tiny icon', 16, 16],
      [206, 'svg', '', 160, 120],
    ]);

    const refs = new RefTable();
    const snap = buildAxSnapshot(nodes, refs, { maxChars: 30_000, maxNodes: 1500, mediaHints: hints });
    expect(snap.text).toBe([
      '- image "Hero banner" [ref=e1] [600x300]',
      '- Canvas "Sales chart" [ref=e2] [400x200]',
      '- figure "Architecture" [ref=e3]',
      '- image "sunset.jpg" [ref=e4] [320x240]',
      '- svg [ref=e5] [160x120]',
    ].join('\n'));
    expect(snap.text).not.toContain('token=secret');
    expect(snap.text).not.toContain('Tiny icon');
    expect(refs.resolve('e1')).toBe(201);
    expect(refs.resolve('e4')).toBe(203);
    expect(refs.resolve('e5')).toBe(206);
  });
});

function makeTestHost(opts: CdpControllerOptions = {}) {
  const arbiter = new ControlArbiter();
  const router = new InputRouter({ arbiter, platform: 'win32', recorder: () => null, includeTypedText: () => false });
  const navListeners = new Set<() => void>();
  const inPageListeners = new Set<() => void>();
  const stopListeners = new Set<() => void>();
  const refs = new RefTable();
  let url = 'https://example.com/';
  let title = 'Example';
  let loading = false;
  let canBack = false;
  let canForward = false;
  let axNodes: AXNode[] = TREE;
  const sentEvents: unknown[] = [];
  const sleeps: number[] = [];
  let seed = 42;
  const deterministicRandom = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const fastSleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) throw signal.reason;
    sleeps.push(ms);
  };

  const host: CdpControllerHost = {
    tabId: 't1',
    cdp: {
      send: vi.fn(async (method: string) => {
        if (method === 'DOM.describeNode') return { node: { nodeName: 'INPUT', attributes: ['type', 'text'] } };
        if (method === 'DOM.getContentQuads') return { quads: [[10, 10, 50, 10, 50, 30, 10, 30]] };
        if (method === 'Accessibility.getFullAXTree') return { nodes: axNodes };
        return {};
      }),
      setFocusEmulation: vi.fn(async () => undefined),
    } as never,
    refs,
    input: {
      isDestroyed: () => false,
      sendInputEvent: vi.fn((ev: unknown) => { sentEvents.push(ev); }),
      copy: vi.fn(), cut: vi.fn(), paste: vi.fn(), selectAll: vi.fn(), undo: vi.fn(), redo: vi.fn(),
      insertText: vi.fn(async () => undefined),
    },
    platform: 'win32',
    scaleFactor: 2,
    viewportCss: () => ({ width: 800, height: 600 }),
    loadURL: vi.fn(async () => undefined),
    history: vi.fn(),
    canGoBack: () => canBack,
    canGoForward: () => canForward,
    currentUrl: () => url,
    title: () => title,
    lastHttpStatus: () => 200,
    isLoading: () => loading,
    onNavigationStart: (l) => { navListeners.add(l); return () => navListeners.delete(l); },
    onInPageNavigation: (l) => { inPageListeners.add(l); return () => inPageListeners.delete(l); },
    onStopLoading: (l) => { stopListeners.add(l); return () => stopListeners.delete(l); },
  };
  return {
    arbiter,
    router,
    host,
    controller: new CdpController(host, router, {
      random: deterministicRandom,
      sleep: fastSleep,
      ...opts,
    }),
    refs,
    navListeners,
    inPageListeners,
    stopListeners,
    sentEvents,
    sleeps,
    setUrl: (u: string) => { url = u; },
    setTitle: (t: string) => { title = t; },
    setLoading: (l: boolean) => { loading = l; },
    setHistoryFlags: (back: boolean, forward: boolean) => { canBack = back; canForward = forward; },
    setAxNodes: (n: AXNode[]) => { axNodes = n; },
  };
}

describe('CdpController actions & cleanup', () => {
  it('does not leak navigation listeners on non-submit type() or aborted click()', async () => {
    const { arbiter, host, controller, refs, navListeners, stopListeners } = makeTestHost();
    const ref = refs.refFor(42, 'textbox "Q"');
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });
    await controller.type(lease, ref, 'hello', { submit: false });
    expect(navListeners.size).toBe(0);
    expect(stopListeners.size).toBe(0);

    // Abort mid-click -> dispatchAgent throws -> watchNavigation listener still disposed in finally.
    let events = 0;
    (host.input.sendInputEvent as ReturnType<typeof vi.fn>).mockImplementation(() => {
      if (++events === 1) arbiter.takeOver('t1', 'user-input');
    });
    await expect(controller.click(lease, ref)).rejects.toMatchObject({ code: 'USER_TOOK_OVER' });
    expect(navListeners.size).toBe(0);
    expect(stopListeners.size).toBe(0);
  });

  it('glides pixel-perfectly with randomized delays on double-click, right-click, hover, scroll, and pressKey', async () => {
    const { arbiter, controller, refs, sentEvents, sleeps } = makeTestHost();
    const ref = refs.refFor(42, 'button "Go"');
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });

    await controller.click(lease, ref, { clickCount: 2, button: 'left' });
    const moves = sentEvents.slice(0, -4);
    expect(moves.length).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.minSteps);
    expect(moves.every((e) => (e as { type: string }).type === 'mouseMove')).toBe(true);
    expect(moves[moves.length - 1]).toEqual({ type: 'mouseMove', x: 30, y: 20, globalX: 30, globalY: 20, clickCount: 0, modifiers: [] });
    expect(sentEvents.slice(-4)).toEqual([
      { type: 'mouseDown', x: 30, y: 20, globalX: 30, globalY: 20, button: 'left', clickCount: 1, modifiers: ['leftbuttondown'] },
      { type: 'mouseUp', x: 30, y: 20, globalX: 30, globalY: 20, button: 'left', clickCount: 1, modifiers: [] },
      { type: 'mouseDown', x: 30, y: 20, globalX: 30, globalY: 20, button: 'left', clickCount: 2, modifiers: ['leftbuttondown'] },
      { type: 'mouseUp', x: 30, y: 20, globalX: 30, globalY: 20, button: 'left', clickCount: 2, modifiers: [] },
    ]);
    // Last 4 sleeps are: preClickPause, clickHold #1, interClickPause, clickHold #2.
    const [preClick, hold1, interClick, hold2] = sleeps.slice(-4);
    expect(preClick).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.preClickPauseMs[0]);
    expect(preClick).toBeLessThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.preClickPauseMs[1]);
    expect(hold1).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.clickHoldMs[0]);
    expect(hold1).toBeLessThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.clickHoldMs[1]);
    expect(interClick).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.interClickPauseMs[0]);
    expect(interClick).toBeLessThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.interClickPauseMs[1]);
    expect(hold2).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.clickHoldMs[0]);
    expect(hold2).toBeLessThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.clickHoldMs[1]);

    // Cursor is already on (30, 20), so right-clicking the same element refreshes hover without extra glide.
    sentEvents.length = 0;
    await controller.click(lease, ref, { button: 'right' });
    expect(sentEvents).toEqual([
      { type: 'mouseMove', x: 30, y: 20, globalX: 30, globalY: 20, clickCount: 0, modifiers: [] },
      { type: 'mouseDown', x: 30, y: 20, globalX: 30, globalY: 20, button: 'right', clickCount: 1, modifiers: ['rightbuttondown'] },
      { type: 'mouseUp', x: 30, y: 20, globalX: 30, globalY: 20, button: 'right', clickCount: 1, modifiers: [] },
    ]);

    sentEvents.length = 0;
    sleeps.length = 0;
    await controller.hover(lease, ref);
    expect(sentEvents).toEqual([{ type: 'mouseMove', x: 30, y: 20, globalX: 30, globalY: 20, clickCount: 0, modifiers: [] }]);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.hoverSettleMs[0]);
    expect(sleeps[0]).toBeLessThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.hoverSettleMs[1]);

    // Scrolling viewport center glides smoothly from (30, 20) to (400, 300) before wheeling.
    sentEvents.length = 0;
    await controller.scroll(lease, { direction: 'down', amount: 300 });
    expect(sentEvents.length).toBeGreaterThan(2);
    expect(sentEvents[sentEvents.length - 2]).toEqual({ type: 'mouseMove', x: 400, y: 300, globalX: 400, globalY: 300, clickCount: 0, modifiers: [] });
    expect(sentEvents[sentEvents.length - 1]).toEqual(
      expect.objectContaining({ type: 'mouseWheel', x: 400, y: 300, deltaX: 0, deltaY: -300, canScroll: true }),
    );

    sentEvents.length = 0;
    await controller.pressKey(lease, 'Escape');
    expect(sentEvents).toEqual([
      { type: 'keyDown', keyCode: 'Escape', modifiers: [] },
      { type: 'keyUp', keyCode: 'Escape', modifiers: [] },
    ]);

    await expect(controller.pressKey(lease, 'v', ['control'])).rejects.toMatchObject({ code: 'POLICY_BLOCKED' });
  });

  it('handles history back/forward/reload and read-only waitFor conditions', async () => {
    const { arbiter, host, controller, navListeners, inPageListeners, stopListeners, setUrl, setHistoryFlags } = makeTestHost();
    const lease = arbiter.acquire('t1', { id: 's1', label: 'Agent' });

    // Cannot go back when history is empty -> returns navigated: false without calling host.history
    const noBack = await controller.history(lease, 'back');
    expect(noBack.navigated).toBe(false);
    expect(host.history).not.toHaveBeenCalled();

    // Cross-document back resolves as soon as stopLoading fires after navigationStart
    setHistoryFlags(true, false);
    (host.history as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      setUrl('https://example.com/prev');
      for (const l of navListeners) l();
      for (const l of stopListeners) l();
    });
    const wentBack = await controller.history(lease, 'back');
    expect(wentBack).toMatchObject({ url: 'https://example.com/prev', navigated: true });
    expect(navListeners.size).toBe(0);
    expect(inPageListeners.size).toBe(0);
    expect(stopListeners.size).toBe(0);

    // Same-document SPA forward resolves via in-page navigation
    setHistoryFlags(false, true);
    (host.history as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      setUrl('https://example.com/prev#tab2');
      for (const l of inPageListeners) l();
    });
    const wentForward = await controller.history(lease, 'forward');
    expect(wentForward).toMatchObject({ url: 'https://example.com/prev#tab2', navigated: true });

    // waitFor matches existing text + URL substring immediately and times out cleanly when absent
    const matched = await controller.waitFor(
      { text: 'welcome back', urlContains: '#tab2', timeoutMs: 300 },
      async () => undefined,
    );
    expect(matched.matched).toBe(true);

    const missed = await controller.waitFor(
      { text: 'never appears', timeoutMs: 120 },
      async () => undefined,
    );
    expect(missed.matched).toBe(false);
  });

  it('captures viewport and CSS-scaled full-page PNG screenshots and rejects bad image data', async () => {
    const { host, controller } = makeTestHost();
    const png = (width: number, height: number): string => {
      const buf = Buffer.alloc(33);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf.toString('base64');
    };
    const send = host.cdp.send as ReturnType<typeof vi.fn>;
    send.mockImplementation(async (method: string) => {
      if (method === 'Page.getLayoutMetrics') return { cssContentSize: { width: 800, height: 9000.4 } };
      if (method === 'Page.captureScreenshot') return { data: png(1600, 1200) };
      return {};
    });

    expect(await controller.screenshot()).toEqual({ pngBase64: png(1600, 1200), width: 1600, height: 1200, fullPage: false });
    expect(send).toHaveBeenLastCalledWith('Page.captureScreenshot', { format: 'png', fromSurface: true }, 15_000);

    // Full page clips to the content size (capped) and renders at CSS pixels on a 2x tab.
    await controller.screenshot({ fullPage: true });
    expect(send).toHaveBeenLastCalledWith(
      'Page.captureScreenshot',
      {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 800, height: SCREENSHOT_MAX_FULL_PAGE_HEIGHT, scale: 0.5 },
      },
      15_000,
    );

    send.mockImplementation(async () => ({ data: Buffer.from('not a png').toString('base64') }));
    await expect(controller.screenshot()).rejects.toMatchObject({ code: 'CDP_ERROR' });
    send.mockImplementation(async () => ({}));
    await expect(controller.screenshot()).rejects.toMatchObject({ code: 'CDP_ERROR' });
  });

  it('captures individual element screenshots by ref using page-space clip, scrollIntoView, and box-model fallback', async () => {
    const { host, controller, refs } = makeTestHost();
    const png = (width: number, height: number): string => {
      const buf = Buffer.alloc(33);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf.toString('base64');
    };
    const imgRef = refs.refFor(301, 'image "Sunset"');
    const svgRef = refs.refFor(302, 'svg');
    const hiddenRef = refs.refFor(303, 'image "Hidden"');
    const send = host.cdp.send as ReturnType<typeof vi.fn>;
    send.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'DOM.scrollIntoViewIfNeeded') return {};
      if (method === 'DOM.getContentQuads') {
        if (params?.['backendNodeId'] === 301) return { quads: [[40, 120, 240, 120, 240, 270, 40, 270]] };
        if (params?.['backendNodeId'] === 302) return { quads: [] };
        return { quads: [] };
      }
      if (method === 'DOM.getBoxModel') {
        if (params?.['backendNodeId'] === 302) {
          return { model: { content: [10, 20, 110, 20, 110, 100, 10, 100] } };
        }
        throw new Error('no box');
      }
      if (method === 'Page.getLayoutMetrics') {
        return { cssLayoutViewport: { pageX: 0, pageY: 500 } };
      }
      if (method === 'Page.captureScreenshot') return { data: png(400, 300) };
      return {};
    });

    const shot = await controller.screenshot({ ref: imgRef, expectLabel: 'image "Sunset"' });
    expect(shot).toEqual({
      pngBase64: png(400, 300),
      width: 400,
      height: 300,
      fullPage: false,
      ref: imgRef,
      label: 'image "Sunset"',
      viewportRect: { x: 40, y: 120, width: 200, height: 150 },
    });
    expect(send).toHaveBeenCalledWith('DOM.scrollIntoViewIfNeeded', { backendNodeId: 301 });
    expect(send).toHaveBeenLastCalledWith(
      'Page.captureScreenshot',
      {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: true,
        // Viewport (40, 120, 200x150) + pageY 500 -> document (40, 620); 2x DPR at scale 1 = 400x300 px.
        clip: { x: 40, y: 620, width: 200, height: 150, scale: 1 },
      },
      15_000,
    );

    // Fallback to DOM.getBoxModel when getContentQuads returns empty.
    const svgShot = await controller.screenshot({ ref: svgRef });
    expect(svgShot.ref).toBe(svgRef);
    expect(send).toHaveBeenLastCalledWith(
      'Page.captureScreenshot',
      expect.objectContaining({ clip: { x: 10, y: 520, width: 100, height: 80, scale: 1 } }),
      15_000,
    );

    // Rejects stale label, hidden element, and unknown ref.
    await expect(controller.screenshot({ ref: imgRef, expectLabel: 'image "Wrong"' })).rejects.toMatchObject({ code: 'STALE_REF' });
    await expect(controller.screenshot({ ref: hiddenRef })).rejects.toMatchObject({ code: 'NOT_INTERACTABLE' });
    await expect(controller.screenshot({ ref: 'e999' })).rejects.toMatchObject({ code: 'REF_NOT_FOUND' });
  });

  it('caps formatted ref labels to 240 chars, strips control chars, avoids phantom refs on truncation, and filters ancestor opacity:0 / off-document media', () => {
    const refs = new RefTable();
    const quoted = 'a"b\\c\u0007'.repeat(60);
    const snap = buildAxSnapshot(
      [
        { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3'] },
        { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: quoted }, backendDOMNodeId: 10 },
        { nodeId: '3', parentId: '1', role: { value: 'button' }, name: { value: 'Second Button' }, backendDOMNodeId: 11 },
      ],
      refs,
      { maxChars: 260, maxNodes: 100 },
    );
    expect(snap.truncated).toBe(true);
    expect(Object.keys(snap.refs)).toEqual(['e1']);
    expect(snap.refCount).toBe(1);
    expect(snap.refs['e1']!.length).toBeLessThanOrEqual(240);
    expect(snap.refs['e1']).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(refs.hasNode(11)).toBe(false);

    const hints = extractMediaElementHints({
      strings: ['DIV', 'IMG', 'visible', '0', '1', 'alt', 'Fade', 'OffDoc', 'Ok'],
      documents: [
        {
          nodes: {
            nodeName: [0, 1, 1, 1],
            parentIndex: [-1, 0, -1, -1],
            backendNodeId: [1, 2, 3, 4],
            attributes: [[], [5, 6], [5, 7], [5, 8]],
          },
          layout: {
            nodeIndex: [0, 1, 2, 3],
            bounds: [
              [0, 0, 200, 200],
              [10, 10, 100, 100],
              [-500, 10, 100, 100],
              [20, 20, 100, 100],
            ],
            styles: [
              [2, 3], // ancestor opacity: 0
              [2, 4], // child opacity: 1
              [2, 4], // off-document x+w <= 0
              [2, 4], // visible on-document
            ],
          },
        },
      ],
    });
    expect(hints.map((h) => h.backendNodeId)).toEqual([4]);
  });

  it('waitFor(text) does not mutate live RefTable labels or call DOMSnapshot, and allowScroll:false skips scrollIntoView', async () => {
    const { host, controller, refs } = makeTestHost();
    const png = (width: number, height: number): string => {
      const buf = Buffer.alloc(33);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf.toString('base64');
    };
    const skipRef = refs.refFor(55, 'Skip Ad');
    const borderRef = refs.refFor(56, 'button "Icon"');
    const send = host.cdp.send as ReturnType<typeof vi.fn>;
    send.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
            { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Skip Ad' }, backendDOMNodeId: 55 },
          ],
        };
      }
      if (method === 'DOM.getContentQuads') {
        // Degenerate 0x0 content quad -> should fall back to DOM.getBoxModel border box.
        return { quads: [[10, 20, 10, 20, 10, 20, 10, 20]] };
      }
      if (method === 'DOM.getBoxModel') {
        return {
          model: {
            content: [10, 20, 10, 20, 10, 20, 10, 20],
            border: [10, 20, 50, 20, 50, 60, 10, 60],
          },
        };
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssLayoutViewport: { pageX: 0, pageY: 100 },
          cssVisualViewport: { pageX: 0.5, pageY: 100.5 },
        };
      }
      if (method === 'Page.captureScreenshot') return { data: png(40, 40) };
      if (method === 'DOM.scrollIntoViewIfNeeded') return {};
      throw new Error(`unexpected ${method} ${JSON.stringify(params)}`);
    });

    const waited = await controller.waitFor({ text: 'Skip Ad', timeoutMs: 500 }, async () => undefined);
    expect(waited.matched).toBe(true);
    expect(refs.label(skipRef)).toBe('Skip Ad');
    expect(send.mock.calls.map((c) => c[0])).not.toContain('DOMSnapshot.captureSnapshot');

    send.mockClear();
    await controller.screenshot({ ref: borderRef, allowScroll: false });
    expect(send.mock.calls.map((c) => c[0])).not.toContain('DOM.scrollIntoViewIfNeeded');
    expect(send).toHaveBeenLastCalledWith(
      'Page.captureScreenshot',
      expect.objectContaining({ clip: { x: 10.5, y: 120.5, width: 40, height: 40, scale: 1 } }),
      15_000,
    );
  });
});
