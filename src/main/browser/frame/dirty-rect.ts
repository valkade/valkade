/** Integer rectangles in device pixels (offscreen `paint` dirty rects are already pixels). */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function rectArea(r: PixelRect): number {
  return Math.max(0, r.width) * Math.max(0, r.height);
}

/** Clamp to `[0, fw) × [0, fh)` and round outward to whole pixels. */
export function clampRect(r: PixelRect, fw: number, fh: number): PixelRect {
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(fw, Math.ceil(r.x + r.width));
  const y1 = Math.min(fh, Math.ceil(r.y + r.height));
  return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
}

/** Smallest rect covering both (an empty rect contributes nothing). */
export function unionRect(a: PixelRect | null, b: PixelRect): PixelRect {
  if (!a || rectArea(a) === 0) return { ...b };
  if (rectArea(b) === 0) return { ...a };
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
