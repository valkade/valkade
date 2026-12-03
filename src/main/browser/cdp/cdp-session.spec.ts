import { describe, expect, it } from 'vitest';
import { CdpSession, screenMetricsForDisplay, type DebuggerLike } from './cdp-session';

function fakeDebugger(opts: { failMethod?: string } = {}) {
  let attached = false;
  const sent: Array<{ method: string; params: unknown }> = [];
  const detachListeners: Array<() => void> = [];
  const dbg: DebuggerLike = {
    attach: () => { attached = true; },
    detach: () => { attached = false; },
    isAttached: () => attached,
    sendCommand: async (method, params) => {
      sent.push({ method, params });
      if (opts.failMethod === method) throw new Error(`${method} rejected`);
      return {};
    },
    on: ((event: string, listener: () => void) => {
      if (event === 'detach') detachListeners.push(listener);
      return dbg;
    }) as DebuggerLike['on'],
  };
  const lostAttachment = () => { attached = false; for (const l of detachListeners) l(); };
  return { dbg, sent, lostAttachment };
}

const METRICS = { screenWidth: 2560, screenHeight: 1440, positionX: 100, positionY: 50 };
const overrides = (sent: Array<{ method: string; params: unknown }>) => sent.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');

describe('CdpSession screen metrics', () => {
  it('overrides only the screen and position, leaving the viewport to the real view', async () => {
    const { dbg, sent } = fakeDebugger();
    await new CdpSession(dbg).setScreenMetrics(METRICS);
    expect(overrides(sent)).toEqual([{
      method: 'Emulation.setDeviceMetricsOverride',
      params: {
        width: 0, height: 0, deviceScaleFactor: 0, mobile: false, dontSetVisibleSize: true,
        screenWidth: 2560, screenHeight: 1440, positionX: 100, positionY: 50,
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
    await cdp.setScreenMetrics({ ...METRICS, positionX: 900 });
    expect(overrides(sent).map((c) => (c.params as { positionX: number }).positionX)).toEqual([100, 900]);
  });

  it('clamps negative and out-of-screen coordinates to valid CDP ranges', async () => {
    const { dbg, sent } = fakeDebugger();
    await new CdpSession(dbg).setScreenMetrics({
      screenWidth: 1920,
      screenHeight: 1080,
      positionX: -8,
      positionY: 2500,
    });
    expect(overrides(sent)).toEqual([{
      method: 'Emulation.setDeviceMetricsOverride',
      params: {
        width: 0, height: 0, deviceScaleFactor: 0, mobile: false, dontSetVisibleSize: true,
        screenWidth: 1920, screenHeight: 1080, positionX: 0, positionY: 1080,
      },
    }]);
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
  it('clamps Windows maximized negative frame overhang to 0', () => {
    const display = { size: { width: 2560, height: 1440 }, bounds: { x: 0, y: 0 }, workArea: { x: 0, y: 0 } };
    expect(screenMetricsForDisplay(display, { x: -8, y: -8 })).toEqual({
      screenWidth: 2560,
      screenHeight: 1440,
      positionX: 0,
      positionY: 0,
    });
  });

  it('converts secondary monitor global coordinates into display-local bounds', () => {
    const leftMonitor = { size: { width: 1920, height: 1080 }, bounds: { x: -1920, y: 0 }, workArea: { x: -1920, y: 0 } };
    expect(screenMetricsForDisplay(leftMonitor, { x: -1800, y: 120 })).toEqual({
      screenWidth: 1920,
      screenHeight: 1080,
      positionX: 120,
      positionY: 120,
    });

    const rightMonitor = { size: { width: 1920, height: 1080 }, bounds: { x: 2560, y: 0 }, workArea: { x: 2560, y: 0 } };
    expect(screenMetricsForDisplay(rightMonitor, { x: 2700, y: 40 })).toEqual({
      screenWidth: 1920,
      screenHeight: 1080,
      positionX: 140,
      positionY: 40,
    });
  });

  it('returns null for empty display dimensions', () => {
    const empty = { size: { width: 0, height: 1080 }, bounds: { x: 0, y: 0 }, workArea: { x: 0, y: 0 } };
    expect(screenMetricsForDisplay(empty, { x: 0, y: 0 })).toBeNull();
  });
});
