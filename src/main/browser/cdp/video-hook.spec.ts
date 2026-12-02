import { describe, expect, it, vi } from 'vitest';
import { BrowserAgentError } from '../browser-errors';
import { CdpSession, type DebuggerLike } from './cdp-session';
import { RefTable } from './element-refs';
import { controlVideo, inspectVideos, VIDEO_HOOK_WORLD_NAME } from './video-hook';

function makeRawVideo(overrides: Record<string, unknown> = {}) {
  return {
    frameIndex: 0,
    area: 640 * 360,
    label: 'video "Demo"',
    visible: true,
    rect: { width: 640, height: 360 },
    videoWidth: 1280,
    videoHeight: 720,
    paused: true,
    ended: false,
    seeking: false,
    live: false,
    currentTime: 12.5,
    duration: 120,
    playbackRate: 1,
    muted: false,
    volume: 0.8,
    readyState: 4,
    readyStateLabel: 'HAVE_ENOUGH_DATA',
    networkState: 1,
    sourceType: 'url',
    buffered: [{ start: 0, end: 45 }],
    textTracks: [{ index: 0, kind: 'captions', label: 'English', language: 'en', mode: 'showing', cueCount: 2 }],
    activeCues: [{ trackIndex: 0, startTime: 10, endTime: 15, text: 'Hello world' }],
    nearbyCues: [{ trackIndex: 0, startTime: 10, endTime: 15, text: 'Hello world' }],
    recentEvents: [{ type: 'pause', currentTime: 12.5, agoMs: 500 }],
    ...overrides,
  };
}

function makeFakeCdp(handler: (method: string, params: Record<string, unknown> | undefined) => unknown) {
  const sendCommand = vi.fn(async (method: string, params?: unknown) => {
    if (method === 'Page.enable' || method === 'Page.setLifecycleEventsEnabled') return {};
    return handler(method, params as Record<string, unknown> | undefined);
  });
  const dbg: DebuggerLike = {
    attach: vi.fn(),
    detach: vi.fn(),
    isAttached: vi.fn(() => true),
    sendCommand,
    on: vi.fn(),
  };
  return { cdp: new CdpSession(dbg), sendCommand };
}

describe('video-hook', () => {
  it('inspects videos across main frame and iframes in isolated worlds, preserves existing refs, and releases objects', async () => {
    const refs = new RefTable();
    const existingRef = refs.refFor(101, 'video "Snapshot Label"');
    const released: string[] = [];
    let evalCount = 0;

    const { cdp, sendCommand } = makeFakeCdp((method, params) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'main-frame' },
            childFrames: [{ frame: { id: 'child-frame' } }],
          },
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        expect(params?.['worldName']).toBe(VIDEO_HOOK_WORLD_NAME);
        return { executionContextId: params?.['frameId'] === 'main-frame' ? 11 : 22 };
      }
      if (method === 'Runtime.evaluate') {
        if (params?.['returnByValue'] === true) {
          evalCount++;
          if (params['contextId'] === 11) {
            return { result: { value: [makeRawVideo({ frameIndex: 0, paused: true, area: 300 * 200 })] } };
          }
          return {
            result: {
              value: [makeRawVideo({ frameIndex: 0, paused: false, label: 'video "Embedded"', area: 400 * 225 })],
            },
          };
        }
        return { result: { objectId: `obj-${params?.['contextId']}` } };
      }
      if (method === 'DOM.describeNode') {
        return { node: { backendNodeId: params?.['objectId'] === 'obj-11' ? 101 : 202 } };
      }
      if (method === 'Runtime.releaseObject') {
        released.push(String(params?.['objectId']));
        return {};
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    });

    const result = await inspectVideos(cdp, refs);
    expect(evalCount).toBe(2);
    expect(released).toEqual(['obj-11', 'obj-22']);
    expect(result.videos).toHaveLength(2);

    // Main-frame video reused existing snapshot ref without overwriting its label.
    expect(result.videos[0]!.ref).toBe(existingRef);
    expect(result.videos[0]!.frame).toBe('main');
    expect(result.videos[0]!.primary).toBe(false);
    expect(refs.label(existingRef)).toBe('video "Snapshot Label"');

    // Playing iframe video is chosen as primary and gets a fresh ref.
    expect(result.videos[1]!.ref).toBe('e2');
    expect(result.videos[1]!.frame).toBe('iframe');
    expect(result.videos[1]!.primary).toBe(true);
    expect(result.refs).toEqual({ [existingRef]: 'video "Snapshot Label"', e2: 'video "Embedded"' });

    // Never enables global Runtime domain.
    const methods = sendCommand.mock.calls.map((c) => c[0]);
    expect(methods).not.toContain('Runtime.enable');
  });

  it('filters by ref or videoIndex and rejects non-video refs', async () => {
    const refs = new RefTable();
    const buttonRef = refs.refFor(999, 'button "Submit"');
    const videoRef = refs.refFor(101, 'video "Demo"');

    const { cdp } = makeFakeCdp((method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 10 };
      if (method === 'Runtime.evaluate') {
        if (params?.['returnByValue'] === true) return { result: { value: [makeRawVideo()] } };
        return { result: { objectId: 'obj-1' } };
      }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 101 } };
      if (method === 'Runtime.releaseObject') return {};
      throw new Error(`Unexpected ${method}`);
    });

    const byRef = await inspectVideos(cdp, refs, { ref: videoRef });
    expect(byRef.videos).toHaveLength(1);
    expect(byRef.videos[0]!.ref).toBe(videoRef);

    await expect(inspectVideos(cdp, refs, { ref: buttonRef })).rejects.toThrow(BrowserAgentError);
    await expect(inspectVideos(cdp, refs, { videoIndex: 5 })).rejects.toThrow(BrowserAgentError);
  });

  it('controls the targeted video with userGesture=true and returns updated state', async () => {
    const refs = new RefTable();
    const videoRef = refs.refFor(101, 'video "Demo"');
    let controlled = false;
    let controlParams: Record<string, unknown> | undefined;

    const { cdp } = makeFakeCdp((method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 10 };
      if (method === 'Runtime.evaluate') {
        if (params?.['awaitPromise'] === true) {
          controlParams = params;
          controlled = true;
          return { result: { value: { ok: true } } };
        }
        if (params?.['returnByValue'] === true) {
          return {
            result: {
              value: [makeRawVideo({ paused: !controlled, currentTime: controlled ? 30 : 12.5 })],
            },
          };
        }
        return { result: { objectId: 'obj-1' } };
      }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 101 } };
      if (method === 'Runtime.releaseObject') return {};
      throw new Error(`Unexpected ${method}`);
    });

    const res = await controlVideo(cdp, refs, { action: 'seek', ref: videoRef, timeSeconds: 30 });
    expect(controlParams?.['userGesture']).toBe(true);
    expect(controlParams?.['awaitPromise']).toBe(true);
    expect(controlParams?.['contextId']).toBe(10);
    expect(res.action).toBe('seek');
    expect(res.video.currentTime).toBe(30);
    expect(res.video.ref).toBe(videoRef);
  });

  it('resolves custom control schema refs including hover-hidden controls and releases all objects', async () => {
    const refs = new RefTable();
    const released: string[] = [];

    const { cdp } = makeFakeCdp((method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 10 };
      if (method === 'Runtime.evaluate') {
        if (params?.['returnByValue'] === true) {
          return {
            result: {
              value: [
                makeRawVideo({
                  controls: {
                    nativeControls: false,
                    controlsAutoHidden: true,
                    items: [
                      {
                        controlIndex: 0,
                        kind: 'play_pause',
                        label: 'button "Play (k)"',
                        role: 'button',
                        visibility: 'hover_hidden',
                        shortcut: 'k',
                      },
                      {
                        controlIndex: 1,
                        kind: 'settings',
                        label: 'button "Settings"',
                        role: 'button',
                        visibility: 'hover_hidden',
                        expanded: false,
                      },
                    ],
                  },
                }),
              ],
            },
          };
        }
        const expr = String(params?.['expression'] ?? '');
        if (expr.includes('lastList')) return { result: { objectId: 'vid-1' } };
        if (expr.includes('lastControlLists') && expr.includes('[0]?.[0]')) return { result: { objectId: 'ctrl-0' } };
        if (expr.includes('lastControlLists') && expr.includes('[0]?.[1]')) return { result: { objectId: 'ctrl-1' } };
        return { result: {} };
      }
      if (method === 'DOM.describeNode') {
        const oid = String(params?.['objectId']);
        if (oid === 'vid-1') return { node: { backendNodeId: 101 } };
        if (oid === 'ctrl-0') return { node: { backendNodeId: 201 } };
        if (oid === 'ctrl-1') return { node: { backendNodeId: 202 } };
        return { node: {} };
      }
      if (method === 'Runtime.releaseObject') {
        released.push(String(params?.['objectId']));
        return {};
      }
      throw new Error(`Unexpected ${method}`);
    });

    const out = await inspectVideos(cdp, refs);
    expect(out.videos).toHaveLength(1);
    const schema = out.videos[0]!.controls;
    expect(schema).toBeDefined();
    expect(schema?.controlsAutoHidden).toBe(true);
    expect(schema?.items).toHaveLength(2);
    expect(schema?.items[0]).toMatchObject({ kind: 'play_pause', ref: 'e2', visibility: 'hover_hidden', shortcut: 'k' });
    expect(schema?.items[1]).toMatchObject({ kind: 'settings', ref: 'e3', visibility: 'hover_hidden', expanded: false });
    expect(out.refs).toEqual({
      e1: 'video "Demo"',
      e2: 'button "Play (k)"',
      e3: 'button "Settings"',
    });
    expect(released).toEqual(['vid-1', 'ctrl-0', 'ctrl-1']);
  });

  it('validates numeric control inputs and honors AbortSignal before mutating Runtime.evaluate', async () => {
    const refs = new RefTable();
    const ac = new AbortController();
    const { cdp, sendCommand } = makeFakeCdp((method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 10 };
      if (method === 'Runtime.evaluate') {
        if (params?.['userGesture']) {
          throw new Error('should not execute mutating Runtime.evaluate after abort');
        }
        if (params?.['returnByValue'] === true) {
          // Abort mid-enumeration to verify controlVideo stops before dispatching userGesture eval.
          ac.abort();
          return { result: { value: [sampleRaw()] } };
        }
        return { result: { objectId: 'vid-1' } };
      }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 101 } };
      if (method === 'Runtime.releaseObject') return {};
      throw new Error(`Unexpected ${method}`);
    });

    await expect(controlVideo(cdp, refs, { action: 'set_rate', rate: Number.NaN })).rejects.toMatchObject({
      code: 'NOT_INTERACTABLE',
    });
    await expect(controlVideo(cdp, refs, { action: 'set_volume', volume: 2 })).rejects.toMatchObject({
      code: 'NOT_INTERACTABLE',
    });
    await expect(controlVideo(cdp, refs, { action: 'play', signal: ac.signal })).rejects.toMatchObject({
      code: 'USER_TOOK_OVER',
    });
    expect(sendCommand.mock.calls.some(([, p]) => (p as Record<string, unknown> | undefined)?.['userGesture'])).toBe(false);
  });
});
