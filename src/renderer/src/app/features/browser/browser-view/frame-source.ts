/** Where a view's pixels come from: GPU shared-texture VideoFrames + MessagePort, or polled previews. */
import type { BrowserFrameMessage, BrowserFrameUnloadedMessage } from '@shared/browser/browser-ipc';
import type { SharedFrameDelivery } from '../browser-frame-port-broker';
import type { FramePainter } from './frame-painter';

export interface FrameSource {
  requestFullFrame(): void;
  setActive(active: boolean): void;
  close(): void;
}

/** Size of the page a frame shows: device pixels plus the tab's scale factor. */
export interface FrameGeometry {
  fw: number;
  fh: number;
  scale: number;
}

function isFrame(data: unknown): data is BrowserFrameMessage {
  const m = data as Partial<BrowserFrameMessage> | null;
  return !!m && m.t === 'frame' && typeof m.seq === 'number' && m.data instanceof Uint8Array &&
    typeof m.scale === 'number' && m.scale > 0 &&
    [m.fw, m.fh, m.x, m.y, m.w, m.h].every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0);
}

function isUnloaded(data: unknown): data is BrowserFrameUnloadedMessage {
  const m = data as Partial<BrowserFrameUnloadedMessage> | null;
  return !!m && m.t === 'unloaded' && typeof m.epoch === 'number';
}

export interface PortFrameSourceOptions {
  port: MessagePort;
  /** Null while the view has no paintable canvas (e.g. mid canvas swap): the frame is dropped. */
  painter: () => FramePainter | null;
  epoch: number;
  onGeometry: (geometry: FrameGeometry) => void;
  onUnloaded?: () => void;
  subscribeSharedFrames?: (listener: (msg: SharedFrameDelivery) => void) => () => void;
}

/**
 * Streams frames for one attached view epoch. GPU shared-texture `VideoFrame`s arrive via
 * `subscribeSharedFrames` (zero-copy, closed immediately after GPU upload); CPU fallback bitmaps
 * and lifecycle messages (`unloaded`) arrive on `port`.
 */
export class PortFrameSource implements FrameSource {
  readonly epoch: number;
  private readonly port: MessagePort;
  private readonly unsubShared: (() => void) | null;
  private closed = false;

  constructor(opts: PortFrameSourceOptions) {
    this.port = opts.port;
    this.epoch = opts.epoch;
    this.unsubShared = opts.subscribeSharedFrames
      ? opts.subscribeSharedFrames((msg) => {
          try {
            if (this.closed || msg.epoch !== opts.epoch) return;
            const fw = msg.frame.visibleRect?.width || msg.frame.codedWidth || msg.fw;
            const fh = msg.frame.visibleRect?.height || msg.frame.codedHeight || msg.fh;
            if (fw > 0 && fh > 0) {
              opts.onGeometry({ fw, fh, scale: msg.scale });
              opts.painter()?.drawVideoFrame(msg.frame);
            }
          } finally {
            try {
              msg.frame.close();
            } catch {
              // already closed
            }
          }
        })
      : null;

    opts.port.onmessage = (event) => {
      if (this.closed) return;
      const data = event.data;
      if (isUnloaded(data) && data.epoch === opts.epoch) {
        opts.onUnloaded?.();
        return;
      }
      if (!isFrame(data) || data.epoch !== opts.epoch) return;
      try {
        opts.onGeometry({ fw: data.fw, fh: data.fh, scale: data.scale });
        opts.painter()?.paint(data);
      } finally {
        opts.port.postMessage({ t: 'ack', seq: data.seq });
      }
    };
    opts.port.start();
  }

  requestFullFrame(): void {
    if (!this.closed) this.port.postMessage({ t: 'full' });
  }

  setActive(): void {
    // main pauses painting for hidden views itself
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubShared?.();
    this.port.onmessage = null;
    this.port.close();
  }
}

/** Dev-bridge fallback: a JPEG preview of the tab a couple of times per second while visible. */
export class SnapshotPollFrameSource implements FrameSource {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private closed = false;

  constructor(
    private readonly capture: () => Promise<string | null>,
    private readonly painter: () => FramePainter | null,
    private readonly onGeometry: (geometry: FrameGeometry) => void,
    /** Page CSS width, to derive the capture's scale. */
    private readonly pageWidth: () => number,
    private readonly intervalMs = 500,
  ) {}

  requestFullFrame(): void {
    if (this.active) this.schedule(0);
  }

  setActive(active: boolean): void {
    this.active = active;
    if (active) this.schedule(0);
    else if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  close(): void {
    this.closed = true;
    this.setActive(false);
  }

  private schedule(delay: number): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delay);
  }

  private async tick(): Promise<void> {
    if (!this.active || this.closed) return;
    try {
      const dataUrl = await this.capture();
      if (dataUrl && !this.closed) {
        const blob = await (await fetch(dataUrl)).blob();
        const bitmap = await createImageBitmap(blob);
        const width = this.pageWidth();
        this.onGeometry({ fw: bitmap.width, fh: bitmap.height, scale: width > 0 ? bitmap.width / width : 1 });
        this.painter()?.drawBitmap(bitmap);
        bitmap.close();
      }
    } catch {
      // try again next tick
    }
    if (this.active) this.schedule(this.intervalMs);
  }
}
