import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeImage } from 'electron';
import { CpuBitmapFrameTransport, MAX_IN_FLIGHT } from './cpu-bitmap-transport';
import type { FrameSinkPort } from './frame-transport';
import { clampRect, unionRect } from './dirty-rect';

function fakeImage(width: number, height: number): NativeImage {
  const bitmap = (w: number, h: number) => Buffer.alloc(w * h * 4, 7);
  return {
    getSize: () => ({ width, height }),
    toBitmap: () => bitmap(width, height),
    crop: (r: { width: number; height: number }) => ({ toBitmap: () => bitmap(r.width, r.height) }),
  } as unknown as NativeImage;
}

class FakePort implements FrameSinkPort {
  sent: any[] = [];
  private listeners: Record<string, ((e?: any) => void)[]> = {};
  closed = false;
  postMessage(message: unknown): void {
    this.sent.push(message);
  }
  on(event: string, listener: (e?: any) => void): unknown {
    (this.listeners[event] ??= []).push(listener);
    return this;
  }
  start(): void {}
  close(): void {
    this.closed = true;
  }
  reply(data: unknown): void {
    for (const l of this.listeners['message'] ?? []) l({ data });
  }
  emitClose(): void {
    for (const l of this.listeners['close'] ?? []) l();
  }
}

describe('dirty rect helpers', () => {
  it('clamps and unions', () => {
    expect(clampRect({ x: -5, y: 2.5, width: 20, height: 10 }, 10, 10)).toEqual({ x: 0, y: 2, width: 10, height: 8 });
    expect(unionRect(null, { x: 1, y: 1, width: 2, height: 2 })).toEqual({ x: 1, y: 1, width: 2, height: 2 });
    expect(unionRect({ x: 0, y: 0, width: 2, height: 2 }, { x: 5, y: 5, width: 1, height: 1 })).toEqual({ x: 0, y: 0, width: 6, height: 6 });
  });
});

describe('CpuBitmapFrameTransport', () => {
  let transport: CpuBitmapFrameTransport;
  let port: FakePort;
  const image = fakeImage(100, 100);

  beforeEach(() => {
    vi.useFakeTimers();
    transport = new CpuBitmapFrameTransport(() => 1.5);
    port = new FakePort();
  });
  afterEach(() => {
    transport.dispose();
    vi.useRealTimers();
  });

  it('sends a full first frame, then dirty crops', () => {
    transport.attach(port, 3);
    transport.onPaint({ x: 10, y: 10, width: 5, height: 5 }, image);
    expect(port.sent[0]).toMatchObject({ t: 'frame', epoch: 3, fw: 100, fh: 100, scale: 1.5, x: 0, y: 0, w: 100, h: 100 });
    expect(port.sent[0].data).toBeInstanceOf(Uint8Array);
    expect(port.sent[0].data.length).toBe(100 * 100 * 4);
    port.reply({ t: 'ack', seq: port.sent[0].seq });
    transport.onPaint({ x: 10, y: 20, width: 5, height: 6 }, image);
    expect(port.sent[1]).toMatchObject({ x: 10, y: 20, w: 5, h: 6 });
    expect(port.sent[1].data.length).toBe(5 * 6 * 4);
  });

  it('caps frames in flight and coalesces dirty rects until acked', () => {
    transport.attach(port, 1);
    for (let i = 0; i < MAX_IN_FLIGHT; i++) transport.onPaint({ x: 0, y: 0, width: 1, height: 1 }, image);
    expect(port.sent).toHaveLength(MAX_IN_FLIGHT);
    transport.onPaint({ x: 1, y: 1, width: 2, height: 2 }, image);
    transport.onPaint({ x: 10, y: 10, width: 2, height: 2 }, image);
    expect(port.sent).toHaveLength(MAX_IN_FLIGHT);
    port.reply({ t: 'ack', seq: 1 });
    expect(port.sent).toHaveLength(MAX_IN_FLIGHT + 1);
    expect(port.sent.at(-1)).toMatchObject({ x: 1, y: 1, w: 11, h: 11 });
    expect(transport.stats().coalesced).toBeGreaterThan(0);
  });

  it('sends a full frame when most of the frame is dirty or the viewer asks', () => {
    transport.attach(port, 1);
    transport.onPaint({ x: 0, y: 0, width: 1, height: 1 }, image);
    port.reply({ t: 'ack', seq: 1 });
    transport.onPaint({ x: 0, y: 0, width: 80, height: 80 }, image);
    expect(port.sent.at(-1)).toMatchObject({ w: 100, h: 100 });
    port.reply({ t: 'ack', seq: 2 });
    port.reply({ t: 'full' });
    expect(port.sent.at(-1)).toMatchObject({ w: 100, h: 100 });
  });

  it('sends the whole frame when the frame size changes, even for a small dirty rect', () => {
    transport.attach(port, 1);
    transport.onPaint({ x: 0, y: 0, width: 1, height: 1 }, image);
    port.reply({ t: 'ack', seq: 1 });
    // After a resize the viewer reallocates its texture; a partial update would leave it blank.
    transport.onPaint({ x: 5, y: 5, width: 2, height: 2 }, fakeImage(120, 90));
    expect(port.sent.at(-1)).toMatchObject({ fw: 120, fh: 90, x: 0, y: 0, w: 120, h: 90 });
    port.reply({ t: 'ack', seq: 2 });
    transport.onPaint({ x: 5, y: 5, width: 2, height: 2 }, fakeImage(120, 90));
    expect(port.sent.at(-1)).toMatchObject({ x: 5, y: 5, w: 2, h: 2 });
  });

  it('recovers with a full frame when acks stop', () => {
    transport.attach(port, 1);
    for (let i = 0; i < MAX_IN_FLIGHT; i++) transport.onPaint({ x: 0, y: 0, width: 1, height: 1 }, image);
    const before = port.sent.length;
    vi.advanceTimersByTime(1100);
    expect(port.sent.length).toBe(before + 1);
    expect(port.sent.at(-1)).toMatchObject({ w: 100, h: 100 });
  });

  it('stops when the viewer detaches or closes', () => {
    transport.attach(port, 1);
    transport.detach();
    expect(port.closed).toBe(true);
    transport.onPaint({ x: 0, y: 0, width: 1, height: 1 }, image);
    expect(port.sent).toHaveLength(0);
    const next = new FakePort();
    transport.attach(next, 2);
    expect(next.sent[0]).toMatchObject({ epoch: 2, w: 100 });
    next.emitClose();
    expect(transport.attached).toBe(false);
  });
});
