import { describe, expect, it } from 'vitest';
import { CdpSession, type DebuggerLike } from './cdp-session';

function fakeDebugger() {
  let attached = false;
  const sent: Array<{ method: string; params: unknown }> = [];
  const detachListeners: Array<() => void> = [];
  const dbg: DebuggerLike = {
    attach: () => { attached = true; },
    detach: () => { attached = false; },
    isAttached: () => attached,
    sendCommand: async (method, params) => { sent.push({ method, params }); return {}; },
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
});
