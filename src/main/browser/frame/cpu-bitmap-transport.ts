/**
 * CPU frame transport: crop the dirty area of the latest offscreen frame to BGRA bytes and post it
 * on the view's MessagePort. Backpressure is ack-based: at most {@link MAX_IN_FLIGHT} frames are
 * unacknowledged; newer paints merge their dirty rects into one pending update cropped from the
 * newest image (every `paint` carries the full frame, so the union is always correct).
 */
import type { NativeImage, OffscreenSharedTexture, Rectangle } from 'electron';
import type { BrowserFrameMessage, BrowserFrameUnloadedMessage } from '../../../shared/browser/browser-ipc';
import { clampRect, rectArea, unionRect, type PixelRect } from './dirty-rect';
import type { FrameSinkPort, FrameTransport, FrameTransportStats, SharedTextureTargetFrame } from './frame-transport';

export const MAX_IN_FLIGHT = 2;
/** Above this dirty fraction a full frame is cheaper than a crop. */
const FULL_FRAME_FRACTION = 0.5;
const ACK_WATCHDOG_MS = 1000;

/** Copy only the bytes of `buf` (a pooled Buffer would otherwise clone its whole slab). */
function ownBytes(buf: Buffer): Uint8Array {
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) {
    return new Uint8Array(buf.buffer, 0, buf.byteLength);
  }
  return Uint8Array.prototype.slice.call(buf) as Uint8Array;
}

export class CpuBitmapFrameTransport implements FrameTransport {
  readonly kind = 'cpu-bitmap' as const;
  private port: FrameSinkPort | null = null;
  private epoch = 0;
  private seq = 0;
  private inFlight = 0;
  private latest: NativeImage | null = null;
  private pendingDirty: PixelRect | null = null;
  private needFull = true;
  /** Frame size the viewer last received; a different size must arrive whole (its texture is new). */
  private sentW = 0;
  private sentH = 0;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private readonly counters: FrameTransportStats = { sent: 0, coalesced: 0, bytes: 0 };

  constructor(
    private readonly scale: () => number = () => 1,
    private readonly onNeedRepaint?: () => void,
  ) {}

  get attached(): boolean {
    return this.port !== null;
  }

  attach(port: FrameSinkPort, epoch: number, _sharedFrame?: SharedTextureTargetFrame): void {
    this.detach();
    this.port = port;
    this.epoch = epoch;
    this.inFlight = 0;
    this.needFull = true;
    this.sentW = 0;
    this.sentH = 0;
    port.on('message', (event) => this.onReply(port, event.data));
    port.on('close', () => {
      if (this.port === port) this.detach(false);
    });
    port.start();
    if (this.latest) {
      this.pendingDirty = { x: 0, y: 0, ...this.latest.getSize() };
      this.flush();
    }
  }

  detach(close = true): void {
    const port = this.port;
    this.port = null;
    this.pendingDirty = null;
    this.inFlight = 0;
    this.clearWatchdog();
    if (port && close) {
      try {
        port.close();
      } catch {
        // already closed
      }
    }
  }

  onPaint(dirty: Rectangle, image: NativeImage, texture?: OffscreenSharedTexture): void {
    // Always release any unexpected GPU texture so Chromium's OSR texture pool never stalls.
    if (texture) {
      try { texture.release(); } catch { /* already released */ }
    }
    const { width, height } = image.getSize();
    if (width <= 0 || height <= 0) return;
    this.latest = image;
    if (!this.port) return;
    if (this.pendingDirty) this.counters.coalesced++;
    this.pendingDirty = unionRect(this.pendingDirty, dirty);
    this.flush();
  }

  requestFullFrame(): void {
    this.needFull = true;
    if (this.latest && this.port) {
      this.pendingDirty = { x: 0, y: 0, ...this.latest.getSize() };
      this.flush();
    } else if (this.port) {
      this.onNeedRepaint?.();
    }
  }

  releaseBufferedFrame(): void {
    this.latest = null;
    this.pendingDirty = null;
    this.needFull = true;
  }

  notifyUnloaded(): void {
    const port = this.port;
    if (!port) return;
    const message: BrowserFrameUnloadedMessage = { t: 'unloaded', epoch: this.epoch };
    try {
      port.postMessage(message);
    } catch {
      // port already gone
    }
    this.detach();
  }

  stats(): FrameTransportStats {
    return { ...this.counters };
  }

  dispose(): void {
    this.detach();
    this.latest = null;
  }

  private onReply(port: FrameSinkPort, data: unknown): void {
    if (port !== this.port || !data || typeof data !== 'object') return;
    const reply = data as { t?: unknown; seq?: unknown };
    if (reply.t === 'ack') {
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (this.inFlight === 0) this.clearWatchdog();
      this.flush();
    } else if (reply.t === 'full') {
      this.requestFullFrame();
    }
  }

  private flush(): void {
    const port = this.port;
    const image = this.latest;
    if (!port || !image || !this.pendingDirty || this.inFlight >= MAX_IN_FLIGHT) return;
    const { width: fw, height: fh } = image.getSize();
    if (fw <= 0 || fh <= 0) return;
    let rect = clampRect(this.pendingDirty, fw, fh);
    this.pendingDirty = null;
    if (this.needFull || fw !== this.sentW || fh !== this.sentH || rectArea(rect) >= FULL_FRAME_FRACTION * fw * fh) {
      rect = { x: 0, y: 0, width: fw, height: fh };
    }
    if (rectArea(rect) === 0) return;
    const full = rect.width === fw && rect.height === fh;
    const bitmap = full ? image.toBitmap() : image.crop(rect).toBitmap();
    if (bitmap.length !== rect.width * rect.height * 4) {
      // A crop that does not match its rect (scale-factor mismatch) is unusable; resend whole.
      this.needFull = true;
      this.pendingDirty = { x: 0, y: 0, width: fw, height: fh };
      if (!full) this.flush();
      return;
    }
    const message: BrowserFrameMessage = {
      t: 'frame', seq: ++this.seq, epoch: this.epoch, fw, fh, scale: this.scale(),
      x: rect.x, y: rect.y, w: rect.width, h: rect.height, data: ownBytes(bitmap),
    };
    try {
      port.postMessage(message);
    } catch {
      this.detach(false);
      return;
    }
    this.needFull = false;
    this.sentW = fw;
    this.sentH = fh;
    this.inFlight++;
    this.counters.sent++;
    this.counters.bytes += bitmap.length;
    this.armWatchdog();
  }

  private armWatchdog(): void {
    if (this.watchdog) return;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      // The viewer stopped acknowledging (hidden, reloaded, stalled): start over with a full frame.
      this.inFlight = 0;
      this.requestFullFrame();
    }, ACK_WATCHDOG_MS);
  }

  private clearWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
  }
}
