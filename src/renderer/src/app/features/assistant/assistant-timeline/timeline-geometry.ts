import type { AssistantLogEntry } from '@shared/types/assistant';

/** Space one moment takes on the strip, and the margin at both ends. */
export const SLOT = 92;
export const EDGE = 56;
export const BASELINE = 62;

/** Whole moments that fit across the strip. */
export function visibleSlots(width: number): number {
  return Math.max(1, Math.floor((width - 2 * EDGE) / SLOT) + 1);
}

/**
 * Moments are placed by order, so a quiet night takes no room. The newest sits at the right end when
 * `fromEnd` is 0; a larger value rolls the strip that many moments into the past.
 */
export function slotX(index: number, count: number, fromEnd: number, width: number): number {
  return width - EDGE - (count - 1 - fromEnd - index) * SLOT;
}

export function indexAt(x: number, count: number, fromEnd: number, width: number): number {
  const index = Math.round(count - 1 - fromEnd - (width - EDGE - x) / SLOT);
  return Math.min(count - 1, Math.max(0, index));
}

/** Roll the strip just enough to keep a moment on it. */
export function keepVisible(index: number, count: number, fromEnd: number, width: number): number {
  const slots = visibleSlots(width);
  const last = count - 1 - fromEnd;
  let next = fromEnd;
  if (index > last) next = count - 1 - index;
  else if (index < last - slots + 1) next = count - index - slots;
  return Math.min(Math.max(0, count - slots), Math.max(0, next));
}

function seedOf(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return h >>> 0;
}

const FEATHER_STEP = 5.5;

/**
 * One moment as a group of slanted feathers around x = 0: up for the assistant, down for the user.
 * More was said, more feathers; the shape always comes out the same for the same moment.
 */
export function feathers(entry: Pick<AssistantLogEntry, 'id' | 'who' | 'text'>): string[] {
  if (entry.who === 'work') return [];
  const count = Math.min(11, Math.max(5, Math.round(entry.text.length / 5)));
  const up = entry.who === 'assistant';
  let seed = seedOf(entry.id);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const swell = 0.45 + 0.55 * Math.sin((Math.PI * (i + 0.5)) / count);
    const tall = 6 + 34 * swell * (0.4 + 0.6 * (seed / 4294967295));
    const x = (i - count / 2) * FEATHER_STEP;
    const y = (d: number): string => (BASELINE + (up ? -d : d)).toFixed(1);
    const lean = tall * 0.45;
    out.push(
      `${x.toFixed(1)},${BASELINE} ${(x + 3).toFixed(1)},${BASELINE} ` +
        `${(x + 3 + lean).toFixed(1)},${y(tall * 0.86)} ${(x + 1.4 + lean).toFixed(1)},${y(tall)}`,
    );
  }
  return out;
}
