/**
 * Collects browser frame ports (`BROWSER_FRAME_PORT_MESSAGE`) and GPU shared-texture VideoFrames
 * (`BROWSER_SHARED_FRAME_MESSAGE`) that preload posts to this window, routing each to the view
 * attached for that `(tabId, epoch)` and closing any stale/unclaimed GPU VideoFrame promptly.
 */
import { Injectable, OnDestroy } from '@angular/core';
import {
  BROWSER_FRAME_PORT_MESSAGE,
  BROWSER_SHARED_FRAME_MESSAGE,
  type BrowserSharedFrameEnvelope,
} from '@shared/browser/browser-ipc';

const UNCLAIMED_TTL_MS = 10_000;
const UNCLAIMED_SHARED_FRAME_TTL_MS = 2_000;

export type SharedFrameDelivery = BrowserSharedFrameEnvelope<VideoFrame>;

function isVideoFrameLike(value: unknown): value is VideoFrame {
  return !!value && typeof value === 'object' && typeof (value as VideoFrame).close === 'function';
}

function safeCloseFrame(frame: VideoFrame): void {
  try {
    frame.close();
  } catch {
    // already closed
  }
}

@Injectable({ providedIn: 'root' })
export class BrowserFramePortBroker implements OnDestroy {
  private readonly ports = new Map<string, { port: MessagePort; timer: ReturnType<typeof setTimeout> }>();
  private readonly waiters = new Map<string, (port: MessagePort | null) => void>();
  private readonly sharedListeners = new Map<string, (msg: SharedFrameDelivery) => void>();
  private readonly pendingShared = new Map<string, { msg: SharedFrameDelivery; timer: ReturnType<typeof setTimeout> }>();

  private readonly onMessage = (event: MessageEvent): void => {
    if (event.source !== window) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return;

    if (data['type'] === BROWSER_FRAME_PORT_MESSAGE) {
      if (!event.ports.length || typeof data['tabId'] !== 'string' || typeof data['epoch'] !== 'number') return;
      this.handlePort(data['tabId'], data['epoch'], event.ports[0]!);
      return;
    }

    if (data['type'] === BROWSER_SHARED_FRAME_MESSAGE) {
      const frame = data['frame'];
      if (!isVideoFrameLike(frame)) return;
      if (
        typeof data['tabId'] !== 'string' ||
        typeof data['epoch'] !== 'number' ||
        typeof data['seq'] !== 'number' ||
        typeof data['fw'] !== 'number' ||
        typeof data['fh'] !== 'number' ||
        typeof data['scale'] !== 'number' ||
        data['scale'] <= 0
      ) {
        safeCloseFrame(frame);
        return;
      }
      this.handleSharedFrame(data as unknown as SharedFrameDelivery);
    }
  };

  constructor() {
    window.addEventListener('message', this.onMessage);
  }

  /** The port main sent for this attach, or null if it never arrives. */
  claim(tabId: string, epoch: number, timeoutMs = 5000): Promise<MessagePort | null> {
    const key = `${tabId}:${epoch}`;
    const ready = this.ports.get(key);
    if (ready) {
      clearTimeout(ready.timer);
      this.ports.delete(key);
      return Promise.resolve(ready.port);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(key);
        resolve(null);
      }, timeoutMs);
      this.waiters.set(key, (port) => {
        clearTimeout(timer);
        resolve(port);
      });
    });
  }

  /**
   * Subscribe to GPU-backed `VideoFrame` deliveries for `(tabId, epoch)`.
   * The listener owns `msg.frame` and MUST call `msg.frame.close()` when done.
   */
  subscribeSharedFrames(
    tabId: string,
    epoch: number,
    listener: (msg: SharedFrameDelivery) => void,
  ): () => void {
    const key = `${tabId}:${epoch}`;
    this.sharedListeners.set(key, listener);
    const pending = this.pendingShared.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingShared.delete(key);
      this.deliverSharedFrame(listener, pending.msg);
    }
    return () => {
      if (this.sharedListeners.get(key) === listener) {
        this.sharedListeners.delete(key);
      }
      this.dropPendingShared(key);
    };
  }

  ngOnDestroy(): void {
    window.removeEventListener('message', this.onMessage);
    for (const { port, timer } of this.ports.values()) {
      clearTimeout(timer);
      port.close();
    }
    this.ports.clear();
    for (const { msg, timer } of this.pendingShared.values()) {
      clearTimeout(timer);
      safeCloseFrame(msg.frame);
    }
    this.pendingShared.clear();
    this.sharedListeners.clear();
  }

  private handlePort(tabId: string, epoch: number, port: MessagePort): void {
    const key = `${tabId}:${epoch}`;
    const waiter = this.waiters.get(key);
    if (waiter) {
      this.waiters.delete(key);
      waiter(port);
      return;
    }
    const existing = this.ports.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.port.close();
    }
    const timer = setTimeout(() => {
      this.ports.get(key)?.port.close();
      this.ports.delete(key);
    }, UNCLAIMED_TTL_MS);
    this.ports.set(key, { port, timer });
  }

  private handleSharedFrame(msg: SharedFrameDelivery): void {
    const key = `${msg.tabId}:${msg.epoch}`;
    const listener = this.sharedListeners.get(key);
    if (listener) {
      this.deliverSharedFrame(listener, msg);
      return;
    }
    // Buffer at most the single newest frame briefly in case attach's IPC reply is still resolving.
    this.dropPendingShared(key);
    const timer = setTimeout(() => this.dropPendingShared(key), UNCLAIMED_SHARED_FRAME_TTL_MS);
    this.pendingShared.set(key, { msg, timer });
  }

  private deliverSharedFrame(listener: (msg: SharedFrameDelivery) => void, msg: SharedFrameDelivery): void {
    try {
      listener(msg);
    } catch {
      safeCloseFrame(msg.frame);
    }
  }

  private dropPendingShared(key: string): void {
    const entry = this.pendingShared.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pendingShared.delete(key);
    safeCloseFrame(entry.msg.frame);
  }
}
