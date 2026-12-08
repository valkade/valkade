import { describe, expect, it } from 'vitest';
import { CdpSession, screenMetricsForDisplay, type DebuggerLike } from './cdp-session';

function fakeDebugger(opts: { failMethod?: string } = {}) {
  let attached = false;
  const sent: Array<{ method: string; params: unknown; sessionId?: string }> = [];
  const detachListeners: Array<() => void> = [];
  const messageListeners: Array<(event: unknown, method: string, params: unknown, sessionId?: string) => void> = [];
  const dbg: DebuggerLike = {
    attach: () => { attached = true; },
    detach: () => { attached = false; },
    isAttached: () => attached,
    sendCommand: async (method, params, sessionId) => {
      sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
      if (opts.failMethod === method) throw new Error(`${method} rejected`);
      return {};
    },
    on: ((event: string, listener: never) => {
      if (event === 'detach') detachListeners.push(listener);
      if (event === 'message') messageListeners.push(listener);
      return dbg;
    }) as DebuggerLike['on'],
  };
  const lostAttachment = () => { attached = false; for (const l of detachListeners) l(); };
  const emit = (method: string, params: unknown, sessionId?: string) => { for (const l of messageListeners) l({}, method, params, sessionId); };
  return { dbg, sent, lostAttachment, emit };
}

const METRICS = { screenWidth: 2560, screenHeight: 1440 };
const overrides = (sent: Array<{ method: string; params: unknown }>) => sent.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');

describe('CdpSession screen metrics', () => {
  it('overrides only the screen size, with the window at 0,0 and the viewport left to the real view', async () => {
    const { dbg, sent } = fakeDebugger();
    await new CdpSession(dbg).setScreenMetrics(METRICS);
    expect(overrides(sent)).toEqual([{
      method: 'Emulation.setDeviceMetricsOverride',
      params: {
        width: 0, height: 0, deviceScaleFactor: 0, mobile: false, dontSetVisibleSize: true,
        screenWidth: 2560, screenHeight: 1440, positionX: 0, positionY: 0,
      },
    }]);
  });

  it('restores the override when the debugger attaches again', async () => {
    const { dbg, sent, lostAttachment } = fakeDebugger();
    const cdp = new CdpSession(dbg);
    await cdp.setScreenMetrics(METRICS);
    lostAttachment();
    await cdp.send('Page.reload');
    expect(overrides(sent)).toHaveLength(2);
  });

  it('applies a change right away on a live session', async () => {
    const { dbg, sent } = fakeDebugger();
    const cdp = new CdpSession(dbg);
    await cdp.attach();
    await cdp.setScreenMetrics(METRICS);
    await cdp.setScreenMetrics({ ...METRICS, screenWidth: 1920 });
    expect(overrides(sent).map((c) => (c.params as { screenWidth: number }).screenWidth)).toEqual([2560, 1920]);
  });

  it('never poisons the CDP session when Emulation.setDeviceMetricsOverride fails during attach', async () => {
    const { dbg, sent } = fakeDebugger({ failMethod: 'Emulation.setDeviceMetricsOverride' });
    const cdp = new CdpSession(dbg);
    await expect(cdp.setScreenMetrics(METRICS)).resolves.toBeUndefined();
    await expect(cdp.send('Page.reload')).resolves.toEqual({});
    expect(sent.some((c) => c.method === 'Page.reload')).toBe(true);
  });
});

describe('screenMetricsForDisplay', () => {
  it('reports the display size', () => {
    expect(screenMetricsForDisplay({ size: { width: 2560, height: 1440 } })).toEqual({ screenWidth: 2560, screenHeight: 1440 });
  });

  it('returns null for empty display dimensions', () => {
    expect(screenMetricsForDisplay({ size: { width: 0, height: 1080 } })).toBeNull();
  });
});

describe('CdpSession cross-site iframes', () => {
  const attachedIframe = (frameId: string, sessionId: string, extra: Record<string, unknown> = {}) =>
    ({ sessionId, targetInfo: { targetId: frameId, type: 'iframe' }, waitingForDebugger: false, ...extra });

  it('auto-attaches to iframes only, without pausing them', async () => {
    const { dbg, sent } = fakeDebugger();
    await new CdpSession(dbg).attach();
    expect(sent.find((c) => c.method === 'Target.setAutoAttach')).toEqual({
      method: 'Target.setAutoAttach',
      params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] },
    });
  });

  it('tracks attached iframe sessions, nested ones included, until they detach', async () => {
    const { dbg, sent, emit } = fakeDebugger();
    const cdp = new CdpSession(dbg);
    await cdp.attach();
    expect(cdp.hasFrameSessions()).toBe(false);
    emit('Target.attachedToTarget', attachedIframe('F1', 'S1'));
    emit('Target.attachedToTarget', attachedIframe('F2', 'S2'), 'S1');
    emit('Target.attachedToTarget', attachedIframe('F3', 'S3'));
    expect(cdp.frameSession('F1')).toBe('S1');
    expect(cdp.frameSession('F2')).toBe('S2');
    // Flattened auto-attach is per session, so each iframe is asked for its own iframes.
    expect(sent.filter((c) => c.method === 'Target.setAutoAttach').map((c) => c.sessionId)).toEqual([undefined, 'S1', 'S2', 'S3']);
    emit('Target.detachedFromTarget', { sessionId: 'S3' });
    expect(cdp.frameSession('F3')).toBeUndefined();
    expect(cdp.isFrameSessionLive('S3')).toBe(false);
    expect(cdp.isFrameSessionLive('S1')).toBe(true);
    expect(cdp.isFrameSessionLive('S2')).toBe(true);
  });

  it('forgets the iframes nested in a detached iframe, whether or not Chromium reports them', async () => {
    const { dbg, emit } = fakeDebugger();
    const cdp = new CdpSession(dbg);
    await cdp.attach();
    emit('Target.attachedToTarget', attachedIframe('F1', 'S1'));
    emit('Target.attachedToTarget', attachedIframe('F2', 'S2'), 'S1');
    emit('Target.attachedToTarget', attachedIframe('F3', 'S3'), 'S2');
    emit('Target.detachedFromTarget', { sessionId: 'S1' });
    expect(cdp.hasFrameSessions()).toBe(false);
    expect([cdp.isFrameSessionLive('S1'), cdp.isFrameSessionLive('S2'), cdp.isFrameSessionLive('S3')]).toEqual([false, false, false]);
    // A late report for an already forgotten session changes nothing.
    emit('Target.detachedFromTarget', { sessionId: 'S2' }, 'S1');
    expect(cdp.hasFrameSessions()).toBe(false);
  });

  it('resumes a target that was attached waiting for the debugger', async () => {
    const { dbg, sent, emit } = fakeDebugger();
    await new CdpSession(dbg).attach();
    emit('Target.attachedToTarget', { sessionId: 'W1', targetInfo: { targetId: 'W1', type: 'worker' }, waitingForDebugger: true });
    expect(sent.find((c) => c.method === 'Runtime.runIfWaitingForDebugger')).toMatchObject({ sessionId: 'W1' });
  });

  it('never hands an iframe session\'s events to page listeners', async () => {
    const { dbg, emit } = fakeDebugger();
    const cdp = new CdpSession(dbg);
    await cdp.attach();
    const seen: unknown[] = [];
    cdp.on('Page.lifecycleEvent', (params) => seen.push(params));
    emit('Page.lifecycleEvent', { name: 'frame' }, 'S1');
    emit('Page.lifecycleEvent', { name: 'page' });
    expect(seen).toEqual([{ name: 'page' }]);
  });

  it('sends to an iframe session when asked, and forgets iframes when the debugger detaches', async () => {
    const { dbg, sent, emit, lostAttachment } = fakeDebugger();
    const cdp = new CdpSession(dbg);
    await cdp.attach();
    emit('Target.attachedToTarget', attachedIframe('F1', 'S1'));
    await cdp.sendTo('S1', 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 2 });
    expect(sent.at(-1)).toEqual({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 1, y: 2 }, sessionId: 'S1' });
    lostAttachment();
    expect(cdp.hasFrameSessions()).toBe(false);
  });

  it('keeps the page usable when auto-attach is refused', async () => {
    const { dbg } = fakeDebugger({ failMethod: 'Target.setAutoAttach' });
    const cdp = new CdpSession(dbg);
    await expect(cdp.send('Page.reload')).resolves.toEqual({});
  });
});
