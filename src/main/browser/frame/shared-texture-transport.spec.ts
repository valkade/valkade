import { describe, expect, it, vi } from 'vitest';
import type { IpcRenderer, NativeImage, OffscreenSharedTexture, SharedTexture, TextureInfo } from 'electron';
import { installBrowserFramePortRelay } from '../../../preload/apis/browser-frame-port-relay';
import type { FrameSinkPort, SharedTextureTargetFrame } from './frame-transport';
import { SharedTextureFrameTransport, type SharedTextureApi } from './shared-texture-transport';
import { MAX_IN_FLIGHT } from './cpu-bitmap-transport';

const TAB = '0f8fad5b-d9cb-469f-a165-70867728950e';

function emptyImage(): NativeImage {
  return { getSize: () => ({ width: 0, height: 0 }) } as unknown as NativeImage;
}

function cpuImage(width: number, height: number): NativeImage {
  const bitmap = (w: number, h: number) => Buffer.alloc(w * h * 4, 9);
  return {
    getSize: () => ({ width, height }),
    toBitmap: () => bitmap(width, height),
    crop: (r: { width: number; height: number }) => ({ toBitmap: () => bitmap(r.width, r.height) }),
  } as unknown as NativeImage;
}

function fakeTexture(opts: { width?: number; height?: number; widgetType?: 'frame' | 'popup' } = {}) {
  const width = opts.width ?? 800;
  const height = opts.height ?? 600;
  const release = vi.fn();
  const textureInfo = {
    widgetType: opts.widgetType ?? 'frame',
    pixelFormat: 'bgra',
    codedSize: { width, height },
    visibleRect: { x: 0, y: 0, width, height },
    contentRect: { x: 0, y: 0, width, height },
    timestamp: 1,
    colorSpace: {},
    metadata: {},
    handle: {},
  } as unknown as TextureInfo;
  const texture: OffscreenSharedTexture = { textureInfo, release };
  return { texture, release };
}

class FakePort implements FrameSinkPort {
  sent: any[] = [];
  closed = false;
  private listeners: Record<string, ((e?: any) => void)[]> = {};
  postMessage(message: unknown): void { this.sent.push(message); }
  on(event: string, listener: (e?: any) => void): unknown {
    (this.listeners[event] ??= []).push(listener);
    return this;
  }
  start(): void {}
  close(): void { this.closed = true; }
  reply(data: unknown): void { for (const l of this.listeners['message'] ?? []) l({ data }); }
  emitClose(): void { for (const l of this.listeners['close'] ?? []) l(); }
}

function makeFakeApi() {
  const importedReleases: Array<{ release: ReturnType<typeof vi.fn>; allReleased?: () => void }> = [];
  const pendingSends: Array<{ resolve: () => void; reject: (e: Error) => void; meta: unknown }> = [];
  const api: SharedTextureApi = {
    importSharedTexture: vi.fn((opts) => {
      const entry = { release: vi.fn(), allReleased: opts.allReferencesReleased };
      importedReleases.push(entry);
      return { release: entry.release };
    }),
    sendSharedTexture: vi.fn((_opts, meta) => new Promise<void>((resolve, reject) => {
      pendingSends.push({ resolve, reject, meta });
    })),
  };
  return { api, importedReleases, pendingSends };
}

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('SharedTextureFrameTransport', () => {
  const liveFrame: SharedTextureTargetFrame = { isDestroyed: () => false };

  it('imports, transfers metadata, releases imported ref, and releases source when all refs drop', async () => {
    const { api, importedReleases, pendingSends } = makeFakeApi();
    const onNeedRepaint = vi.fn();
    const transport = new SharedTextureFrameTransport({ tabId: TAB, scale: () => 2, onNeedRepaint, api });
    const port = new FakePort();
    transport.attach(port, 4, liveFrame);

    const { texture, release } = fakeTexture({ width: 1200, height: 800 });
    transport.onPaint({ x: 0, y: 0, width: 1200, height: 800 }, emptyImage(), texture);

    expect(pendingSends).toHaveLength(1);
    expect(pendingSends[0]!.meta).toEqual({ tabId: TAB, epoch: 4, seq: 1, fw: 1200, fh: 800, scale: 2 });
    expect(release).not.toHaveBeenCalled();

    pendingSends[0]!.resolve();
    await flushMicrotasks();
    expect(importedReleases[0]!.release).toHaveBeenCalledTimes(1);
    expect(transport.stats().sent).toBe(1);

    // Electron triggers allReferencesReleased after renderer closes its VideoFrame.
    importedReleases[0]!.allReleased?.();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('immediately releases popup widgets and textures arriving while detached', () => {
    const { api, pendingSends } = makeFakeApi();
    const transport = new SharedTextureFrameTransport({ tabId: TAB, scale: () => 1, onNeedRepaint: vi.fn(), api });

    const detached = fakeTexture();
    transport.onPaint({ x: 0, y: 0, width: 800, height: 600 }, emptyImage(), detached.texture);
    expect(detached.release).toHaveBeenCalledTimes(1);

    transport.attach(new FakePort(), 1, liveFrame);
    const popup = fakeTexture({ widgetType: 'popup', width: 100, height: 80 });
    transport.onPaint({ x: 0, y: 0, width: 100, height: 80 }, emptyImage(), popup.texture);
    expect(popup.release).toHaveBeenCalledTimes(1);
    expect(pendingSends).toHaveLength(0);
  });

  it('enforces MAX_IN_FLIGHT backpressure and requests a repaint after dropping a busy frame', async () => {
    const { api, pendingSends } = makeFakeApi();
    const onNeedRepaint = vi.fn();
    const transport = new SharedTextureFrameTransport({ tabId: TAB, scale: () => 1, onNeedRepaint, api });
    transport.attach(new FakePort(), 1, liveFrame);

    for (let i = 0; i < MAX_IN_FLIGHT; i++) {
      transport.onPaint({ x: 0, y: 0, width: 800, height: 600 }, emptyImage(), fakeTexture().texture);
    }
    expect(pendingSends).toHaveLength(MAX_IN_FLIGHT);

    const dropped = fakeTexture();
    transport.onPaint({ x: 0, y: 0, width: 800, height: 600 }, emptyImage(), dropped.texture);
    expect(dropped.release).toHaveBeenCalledTimes(1);
    expect(transport.stats().coalesced).toBe(1);
    expect(onNeedRepaint).not.toHaveBeenCalled();

    pendingSends[0]!.resolve();
    await flushMicrotasks();
    expect(onNeedRepaint).toHaveBeenCalledTimes(1);
  });

  it('falls back to CPU MessagePort frames when Chromium delivers a populated NativeImage without texture', () => {
    const { api } = makeFakeApi();
    const transport = new SharedTextureFrameTransport({ tabId: TAB, scale: () => 1, onNeedRepaint: vi.fn(), api });
    const port = new FakePort();
    transport.attach(port, 2, liveFrame);

    // Empty paint without texture is ignored.
    transport.onPaint({ x: 0, y: 0, width: 100, height: 100 }, emptyImage());
    expect(port.sent).toHaveLength(0);

    // Populated NativeImage goes out via embedded CPU fallback.
    transport.onPaint({ x: 0, y: 0, width: 40, height: 30 }, cpuImage(40, 30));
    expect(port.sent).toHaveLength(1);
    expect(port.sent[0]).toMatchObject({ t: 'frame', epoch: 2, fw: 40, fh: 30 });
  });

  it('triggers onGpuError after 3 consecutive GPU failures and notifies viewer on unload', async () => {
    const { api, pendingSends } = makeFakeApi();
    const onGpuError = vi.fn();
    const transport = new SharedTextureFrameTransport({ tabId: TAB, scale: () => 1, onNeedRepaint: vi.fn(), onGpuError, api });
    const port = new FakePort();
    transport.attach(port, 7, liveFrame);

    for (let i = 0; i < 3; i++) {
      transport.onPaint({ x: 0, y: 0, width: 100, height: 100 }, emptyImage(), fakeTexture({ width: 100, height: 100 }).texture);
      pendingSends.at(-1)!.reject(new Error('gpu timeout'));
      await flushMicrotasks();
    }
    expect(onGpuError).toHaveBeenCalledTimes(1);

    // Subsequent textures release immediately once latched failed.
    const afterFail = fakeTexture();
    transport.onPaint({ x: 0, y: 0, width: 100, height: 100 }, emptyImage(), afterFail.texture);
    expect(afterFail.release).toHaveBeenCalledTimes(1);

    transport.notifyUnloaded();
    expect(port.sent).toContainEqual({ t: 'unloaded', epoch: 7 });
    expect(port.closed).toBe(true);
    expect(transport.attached).toBe(false);
  });
});

describe('installBrowserFramePortRelay', () => {
  it('only installs the GPU sharedTexture receiver in sandboxed renderers', () => {
    const ipc = { on: vi.fn() } as unknown as IpcRenderer;
    const setSharedTextureReceiver = vi.fn();
    const sharedTex = { setSharedTextureReceiver } as unknown as SharedTexture;

    expect(installBrowserFramePortRelay(ipc, sharedTex, false)).toBe(false);
    expect(setSharedTextureReceiver).not.toHaveBeenCalled();

    expect(installBrowserFramePortRelay(ipc, sharedTex, true)).toBe(true);
    expect(setSharedTextureReceiver).toHaveBeenCalledTimes(1);
  });
});
