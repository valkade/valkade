import { describe, expect, it, vi } from 'vitest';
import { buildAxSnapshot, type AXNode } from './ax-snapshot';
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
    expect(moves[moves.length - 1]).toEqual({ type: 'mouseMove', x: 30, y: 20, clickCount: 0, modifiers: [] });
    expect(sentEvents.slice(-4)).toEqual([
      { type: 'mouseDown', x: 30, y: 20, button: 'left', clickCount: 1, modifiers: ['leftbuttondown'] },
      { type: 'mouseUp', x: 30, y: 20, button: 'left', clickCount: 1, modifiers: [] },
      { type: 'mouseDown', x: 30, y: 20, button: 'left', clickCount: 2, modifiers: ['leftbuttondown'] },
      { type: 'mouseUp', x: 30, y: 20, button: 'left', clickCount: 2, modifiers: [] },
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
      { type: 'mouseMove', x: 30, y: 20, clickCount: 0, modifiers: [] },
      { type: 'mouseDown', x: 30, y: 20, button: 'right', clickCount: 1, modifiers: ['rightbuttondown'] },
      { type: 'mouseUp', x: 30, y: 20, button: 'right', clickCount: 1, modifiers: [] },
    ]);

    sentEvents.length = 0;
    sleeps.length = 0;
    await controller.hover(lease, ref);
    expect(sentEvents).toEqual([{ type: 'mouseMove', x: 30, y: 20, clickCount: 0, modifiers: [] }]);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.hoverSettleMs[0]);
    expect(sleeps[0]).toBeLessThanOrEqual(DEFAULT_AGENT_POINTER_MOTION.hoverSettleMs[1]);

    // Scrolling viewport center glides smoothly from (30, 20) to (400, 300) before wheeling.
    sentEvents.length = 0;
    await controller.scroll(lease, { direction: 'down', amount: 300 });
    expect(sentEvents.length).toBeGreaterThan(2);
    expect(sentEvents[sentEvents.length - 2]).toEqual({ type: 'mouseMove', x: 400, y: 300, clickCount: 0, modifiers: [] });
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
});
