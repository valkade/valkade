/**
 * Moves painted frames from a tab's offscreen renderer to the view that shows it: either via
 * Electron's zero-copy GPU `sharedTexture` path or via cropped CPU bitmaps over a MessagePort.
 */
import type { NativeImage, OffscreenSharedTexture, Rectangle, WebFrameMain } from 'electron';

/** The subset of `MessagePortMain` a transport uses (fakeable in tests). */
export interface FrameSinkPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  start(): void;
  close(): void;
}

/** Minimal `WebFrameMain` surface for sending GPU shared textures (fakeable in tests). */
export type SharedTextureTargetFrame = Pick<WebFrameMain, 'isDestroyed'>;

export interface FrameTransportStats {
  sent: number;
  coalesced: number;
  bytes: number;
}

export interface FrameTransport {
  readonly kind: 'cpu-bitmap' | 'shared-texture';
  /** Start streaming to a new viewer; replaces (and closes) any previous one. */
  attach(port: FrameSinkPort, epoch: number, sharedFrame?: SharedTextureTargetFrame): void;
  detach(): void;
  /** True while a viewer is attached. */
  readonly attached: boolean;
  onPaint(dirty: Rectangle, image: NativeImage, texture?: OffscreenSharedTexture): void;
  /** Next frame goes out whole (viewer lost its surface, resize, reattach). */
  requestFullFrame(): void;
  /** Drop cached CPU frame buffers while hidden to reclaim memory immediately. */
  releaseBufferedFrame(): void;
  /** Tell the attached viewer the host is being unloaded before detaching. */
  notifyUnloaded(): void;
  stats(): FrameTransportStats;
  dispose(): void;
}
