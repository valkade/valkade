/**
 * Zero-copy GPU frame transport: imports each `paint` event's `OffscreenSharedTexture` and sends it
 * directly to the viewer frame via Electron's `sharedTexture` API (preload extracts a GPU-backed
 * `VideoFrame` and transfers it to the page).
 *
 * Texture-pool discipline: Chromium keeps a tiny pool of OSR shared textures, so every texture is
 * released immediately when dropped/detached or via `allReferencesReleased` once the viewer closes
 * its `VideoFrame`. If backpressure drops a frame, a repaint is triggered once a slot opens so the
 * final resting frame is never lost.
 *
 * Software fallback: if Chromium falls back to CPU painting (no `event.texture`, non-empty
 * `NativeImage`), paints automatically flow through an embedded {@link CpuBitmapFrameTransport}.
 */
import { sharedTexture, type NativeImage, type OffscreenSharedTexture, type Rectangle, type SharedTextureImported, type TextureInfo, type WebFrameMain } from 'electron';
import type { BrowserSharedFrameMeta } from '../../../shared/browser/browser-ipc';
import { CpuBitmapFrameTransport, MAX_IN_FLIGHT } from './cpu-bitmap-transport';
import type { FrameSinkPort, FrameTransport, FrameTransportStats, SharedTextureTargetFrame } from './frame-transport';

const MAX_CONSECUTIVE_GPU_ERRORS = 3;

/** Minimal `electron.sharedTexture` surface (fakeable in tests). */
export interface SharedTextureApi {
  importSharedTexture(options: { textureInfo: TextureInfo; allReferencesReleased?: () => void }): Pick<SharedTextureImported, 'release'>;
  sendSharedTexture(
    options: { frame: WebFrameMain; importedSharedTexture: Pick<SharedTextureImported, 'release'> },
    ...args: unknown[]
  ): Promise<void>;
}

export interface SharedTextureTransportOptions {
  tabId: string;
  scale: () => number;
  /** Ask Chromium to emit a fresh GPU shared-texture frame. */
  onNeedRepaint: () => void;
  /** Called after persistent GPU transfer errors so the manager can downgrade to CPU mode. */
  onGpuError?: () => void;
  /** Override for unit tests; defaults to Electron's `sharedTexture`. */
  api?: SharedTextureApi;
}

export class SharedTextureFrameTransport implements FrameTransport {
  readonly kind = 'shared-texture' as const;
  private readonly api: SharedTextureApi;
  private readonly cpuFallback: CpuBitmapFrameTransport;
  private port: FrameSinkPort | null = null;
  private sharedFrame: SharedTextureTargetFrame | null = null;
  private epoch = 0;
  private seq = 0;
  private inFlight = 0;
  private droppedWhileBusy = false;
  private consecutiveErrors = 0;
  private gpuFailed = false;
  private readonly counters: FrameTransportStats = { sent: 0, coalesced: 0, bytes: 0 };

  constructor(private readonly opts: SharedTextureTransportOptions) {
    this.api = opts.api ?? (sharedTexture as unknown as SharedTextureApi);
    this.cpuFallback = new CpuBitmapFrameTransport(opts.scale, opts.onNeedRepaint);
  }

  get attached(): boolean {
    return this.port !== null;
  }

  attach(port: FrameSinkPort, epoch: number, sharedFrame?: SharedTextureTargetFrame): void {
    this.detach();
    this.port = port;
    this.sharedFrame = sharedFrame ?? null;
    this.epoch = epoch;
    this.inFlight = 0;
    this.droppedWhileBusy = false;
    this.consecutiveErrors = 0;
    // Share the port with CPU fallback for control messages (`full`) and software-GPU fallback paints.
    this.cpuFallback.attach(port, epoch);
    port.on('close', () => {
      if (this.port === port) {
        this.port = null;
        this.sharedFrame = null;
        this.inFlight = 0;
        this.droppedWhileBusy = false;
      }
    });
  }

  detach(): void {
    this.port = null;
    this.sharedFrame = null;
    this.inFlight = 0;
    this.droppedWhileBusy = false;
    this.cpuFallback.detach();
  }

  onPaint(dirty: Rectangle, image: NativeImage, texture?: OffscreenSharedTexture): void {
    if (!texture) {
      // Either a software-fallback CPU frame (populated image) or an empty synthetic paint (ignore).
      const { width, height } = image.getSize();
      if (width > 0 && height > 0) this.cpuFallback.onPaint(dirty, image);
      return;
    }

    const releaseNow = () => {
      try { texture.release(); } catch { /* already released */ }
    };

    const info = texture.textureInfo;
    if (!info || info.widgetType !== 'frame') {
      releaseNow();
      return;
    }

    const target = this.sharedFrame;
    if (!this.port || !target || target.isDestroyed() || this.gpuFailed) {
      releaseNow();
      return;
    }

    if (this.inFlight >= MAX_IN_FLIGHT) {
      this.counters.coalesced++;
      this.droppedWhileBusy = true;
      releaseNow();
      return;
    }

    const fw = info.visibleRect?.width || info.codedSize.width;
    const fh = info.visibleRect?.height || info.codedSize.height;
    if (fw <= 0 || fh <= 0) {
      releaseNow();
      return;
    }

    let released = false;
    const releaseSourceOnce = () => {
      if (released) return;
      released = true;
      releaseNow();
    };

    let imported: Pick<SharedTextureImported, 'release'>;
    try {
      imported = this.api.importSharedTexture({
        textureInfo: info,
        allReferencesReleased: releaseSourceOnce,
      });
    } catch {
      releaseSourceOnce();
      this.recordGpuFailure();
      return;
    }

    const sendEpoch = this.epoch;
    this.inFlight++;
    const meta: BrowserSharedFrameMeta = {
      tabId: this.opts.tabId,
      epoch: sendEpoch,
      seq: ++this.seq,
      fw,
      fh,
      scale: this.opts.scale(),
    };

    void this.api
      .sendSharedTexture(
        { frame: target as WebFrameMain, importedSharedTexture: imported },
        meta,
      )
      .then(() => {
        if (this.epoch === sendEpoch) {
          this.consecutiveErrors = 0;
          this.counters.sent++;
        }
      })
      .catch(() => {
        if (this.epoch === sendEpoch) this.recordGpuFailure();
      })
      .finally(() => {
        try { imported.release(); } catch { /* already released */ }
        if (this.epoch !== sendEpoch) return;
        this.inFlight = Math.max(0, this.inFlight - 1);
        if (this.droppedWhileBusy && this.inFlight < MAX_IN_FLIGHT && this.attached && !this.gpuFailed) {
          this.droppedWhileBusy = false;
          this.opts.onNeedRepaint();
        }
      });
  }

  requestFullFrame(): void {
    if (!this.attached) return;
    if (this.sharedFrame && !this.sharedFrame.isDestroyed() && !this.gpuFailed) {
      this.opts.onNeedRepaint();
      return;
    }
    this.cpuFallback.requestFullFrame();
  }

  releaseBufferedFrame(): void {
    this.droppedWhileBusy = false;
    this.cpuFallback.releaseBufferedFrame();
  }

  notifyUnloaded(): void {
    this.sharedFrame = null;
    this.port = null;
    this.inFlight = 0;
    this.droppedWhileBusy = false;
    this.cpuFallback.notifyUnloaded();
  }

  stats(): FrameTransportStats {
    const cpu = this.cpuFallback.stats();
    return {
      sent: this.counters.sent + cpu.sent,
      coalesced: this.counters.coalesced + cpu.coalesced,
      bytes: this.counters.bytes + cpu.bytes,
    };
  }

  dispose(): void {
    this.detach();
    this.cpuFallback.dispose();
  }

  private recordGpuFailure(): void {
    this.consecutiveErrors++;
    if (this.consecutiveErrors >= MAX_CONSECUTIVE_GPU_ERRORS && !this.gpuFailed) {
      this.gpuFailed = true;
      this.opts.onGpuError?.();
    }
  }
}
