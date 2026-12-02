import { describe, expect, it, vi } from 'vitest';
import { BrowserAgentError } from '../browser-errors';
import { CdpSession, type DebuggerLike } from './cdp-session';
import { RefTable } from './element-refs';
import { VIDEO_HOOK_WORLD_NAME } from './video-hook';
import { inspectVideoOverlays } from './video-overlays';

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

describe('video-overlays', () => {
  it('inspects video overlays across main frame and ad-overlay iframes, registers clickable refs, and releases objects', async () => {
    const refs = new RefTable();
    const existingVideoRef = refs.refFor(101, 'video "Snapshot Video"');
    const released: string[] = [];

    const { cdp, sendCommand } = makeFakeCdp((method, params) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'main-frame' },
            childFrames: [{ frame: { id: 'ad-iframe' } }],
          },
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        expect(params?.['worldName']).toBe(VIDEO_HOOK_WORLD_NAME);
        return { executionContextId: params?.['frameId'] === 'main-frame' ? 11 : 22 };
      }
      if (method === 'Runtime.evaluate') {
        if (params?.['returnByValue'] === true) {
          if (params['contextId'] === 11) {
            return {
              result: {
                value: {
                  videos: [
                    {
                      frameVideoIndex: 0,
                      label: 'video "Main"',
                      adDetected: true,
                      adPod: { current: 1, total: 2, remainingAfterCurrent: 1 },
                      adRemainingSeconds: 15,
                      adSignals: ['ad-showing'],
                    },
                  ],
                  overlays: [
                    {
                      overlayListIndex: 0,
                      kind: 'skip_ad',
                      actionable: true,
                      label: 'button "Skip Ad"',
                      text: 'Skip Ad',
                      frameVideoIndex: 0,
                      rect: { x: 500, y: 300, width: 96, height: 34 },
                      overlapsVideo: true,
                    },
                    {
                      overlayListIndex: 1,
                      kind: 'ad_countdown',
                      actionable: false,
                      label: 'overlay "Skip in 4"',
                      text: 'Skip in 4',
                      countdownSeconds: 4,
                      frameVideoIndex: 0,
                      rect: { x: 500, y: 340, width: 90, height: 24 },
                      overlapsVideo: true,
                    },
                  ],
                },
              },
            };
          }
          // Ad-overlay iframe with no <video> inside it, just a detached Close Ad button.
          return {
            result: {
              value: {
                videos: [],
                overlays: [
                  {
                    overlayListIndex: 0,
                    kind: 'ad_close',
                    actionable: true,
                    label: 'button "Close ad"',
                    text: '×',
                    frameVideoIndex: -1,
                    rect: { x: 610, y: 20, width: 24, height: 24 },
                    overlapsVideo: false,
                  },
                ],
              },
            },
          };
        }
        const expr = String(params?.['expression'] ?? '');
        if (params?.['contextId'] === 11 && expr.includes('lastOverlayVideos')) return { result: { objectId: 'vid-11' } };
        if (params?.['contextId'] === 11 && expr.includes('lastOverlayList')) return { result: { objectId: 'skip-11' } };
        if (params?.['contextId'] === 22 && expr.includes('lastOverlayList')) return { result: { objectId: 'close-22' } };
        return { result: {} };
      }
      if (method === 'DOM.describeNode') {
        const oid = String(params?.['objectId']);
        if (oid === 'vid-11') return { node: { backendNodeId: 101 } };
        if (oid === 'skip-11') return { node: { backendNodeId: 202 } };
        if (oid === 'close-22') return { node: { backendNodeId: 303 } };
        return { node: {} };
      }
      if (method === 'Runtime.releaseObject') {
        released.push(String(params?.['objectId']));
        return {};
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    });

    const res = await inspectVideoOverlays(cdp, refs);
    expect(res.adDetected).toBe(true);
    expect(res.adPod).toEqual({ current: 1, total: 2, remainingAfterCurrent: 1 });
    expect(res.adRemainingSeconds).toBe(15);
    expect(res.videos).toHaveLength(1);
    expect(res.videos[0]!.adPod).toEqual({ current: 1, total: 2, remainingAfterCurrent: 1 });
    expect(res.videos[0]!.adRemainingSeconds).toBe(15);
    expect(res.videos[0]!.videoRef).toBe(existingVideoRef);
    expect(refs.label(existingVideoRef)).toBe('video "Snapshot Video"');
    expect(res.videos[0]!.overlays).toHaveLength(2);
    expect(res.videos[0]!.overlays[0]!.kind).toBe('skip_ad');
    expect(res.videos[0]!.overlays[0]!.actionable).toBe(true);
    expect(res.videos[0]!.overlays[0]!.ref).toBe('e2');
    expect(res.videos[0]!.overlays[1]!.kind).toBe('ad_countdown');
    expect(res.videos[0]!.overlays[1]!.countdownSeconds).toBe(4);
    expect(res.videos[0]!.overlays[1]!.ref).toBeUndefined();

    expect(res.detachedOverlays).toHaveLength(1);
    expect(res.detachedOverlays[0]!.kind).toBe('ad_close');
    expect(res.detachedOverlays[0]!.frame).toBe('iframe');
    expect(res.detachedOverlays[0]!.ref).toBe('e3');
    expect(res.refs).toEqual({
      [existingVideoRef]: 'video "Snapshot Video"',
      e2: 'button "Skip Ad"',
      e3: 'button "Close ad"',
    });
    expect(released).toEqual(['vid-11', 'skip-11', 'close-22']);
    expect(sendCommand.mock.calls.map((c) => c[0])).not.toContain('Runtime.enable');
  });

  it('filters by video ref and rejects non-video refs or out-of-range videoIndex', async () => {
    const refs = new RefTable();
    const buttonRef = refs.refFor(999, 'button "Other"');
    const videoRef = refs.refFor(101, 'video "Main"');

    const { cdp } = makeFakeCdp((method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 10 };
      if (method === 'Runtime.evaluate') {
        if (params?.['returnByValue'] === true) {
          return {
            result: {
              value: {
                videos: [{ frameVideoIndex: 0, label: 'video "Main"', adDetected: false, adSignals: [] }],
                overlays: [],
              },
            },
          };
        }
        return { result: { objectId: 'vid-1' } };
      }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 101 } };
      if (method === 'Runtime.releaseObject') return {};
      throw new Error(`Unexpected ${method}`);
    });

    const filtered = await inspectVideoOverlays(cdp, refs, { ref: videoRef });
    expect(filtered.videos).toHaveLength(1);
    expect(filtered.adDetected).toBe(false);

    await expect(inspectVideoOverlays(cdp, refs, { ref: buttonRef })).rejects.toThrow(BrowserAgentError);
    await expect(inspectVideoOverlays(cdp, refs, { videoIndex: 3 })).rejects.toThrow(BrowserAgentError);
  });
});
