import { describe, expect, it } from 'vitest';
import { BASELINE, EDGE, SLOT, feathers, indexAt, keepVisible, slotX, visibleSlots } from './timeline-geometry';

const WIDTH = 860;

describe('timeline geometry', () => {
  it('puts the newest moment at the right end and spaces the rest by order', () => {
    expect(slotX(9, 10, 0, WIDTH)).toBe(WIDTH - EDGE);
    expect(slotX(8, 10, 0, WIDTH)).toBe(WIDTH - EDGE - SLOT);
    expect(slotX(7, 10, 2, WIDTH)).toBe(WIDTH - EDGE);
  });

  it('finds the moment under the playhead and stays within the log', () => {
    for (let i = 3; i < 10; i++) expect(indexAt(slotX(i, 10, 0, WIDTH) + 20, 10, 0, WIDTH)).toBe(i);
    expect(indexAt(-500, 10, 0, WIDTH)).toBe(0);
    expect(indexAt(5000, 10, 0, WIDTH)).toBe(9);
  });

  it('rolls just enough to keep a moment on the strip', () => {
    const slots = visibleSlots(WIDTH);
    expect(keepVisible(39, 40, 0, WIDTH)).toBe(0);
    expect(keepVisible(5, 40, 0, WIDTH)).toBe(40 - 5 - slots);
    // Already on the strip: nothing moves.
    expect(keepVisible(30, 40, 9, WIDTH)).toBe(9);
    expect(keepVisible(39, 40, 9, WIDTH)).toBe(0);
    // Fewer moments than fit never roll.
    expect(keepVisible(0, 3, 0, WIDTH)).toBe(0);
  });

  it('draws the same feathers for the same moment: up for the assistant, down for the user', () => {
    const entry = { id: 'e1', who: 'assistant', text: 'Yes. I’ll cache it and run the tests.' } as const;
    expect(feathers(entry)).toEqual(feathers(entry));
    const tips = (who: 'you' | 'assistant') => feathers({ ...entry, who }).map((f) => Number(f.split(',').at(-1)));
    expect(tips('assistant').every((y) => y < BASELINE)).toBe(true);
    expect(tips('you').every((y) => y > BASELINE)).toBe(true);
    expect(feathers({ ...entry, who: 'work' })).toEqual([]);
  });
});
