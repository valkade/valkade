import { describe, expect, it } from 'vitest';
import { LoudnessTrail, mixColors, parseHexColor, silentLevel } from './strands-draw';

describe('LoudnessTrail', () => {
  it('moves the same at 60 and at 144 frames a second', () => {
    const run = (fps: number, level: number, seconds: number, trail = new LoudnessTrail()): LoudnessTrail => {
      for (let i = 0; i < Math.round(fps * seconds); i++) trail.push(level, 1 / fps);
      return trail;
    };
    const slow = run(60, 0, 0.15, run(60, 1, 0.3));
    const fast = run(144, 0, 0.15, run(144, 1, 0.3));
    expect(fast.value()).toBeGreaterThan(0.2);
    expect(Math.abs(fast.value() - slow.value())).toBeLessThan(0.12);
  });

  it('settles to nothing in silence and ignores a broken level', () => {
    const trail = new LoudnessTrail();
    trail.settle(1);
    for (let i = 0; i < 120; i++) trail.push(i % 2 ? Number.NaN : 0, 1 / 60);
    expect(trail.value()).toBeLessThan(0.01);
  });
});

it('eases between the two voices’ colors', () => {
  const a = { main: [0, 0, 0], bright: [100, 100, 100] } as const;
  const b = { main: [200, 100, 50], bright: [100, 100, 100] } as const;
  expect(mixColors(a, b, 0.5)).toEqual({ main: [100, 50, 25], bright: [100, 100, 100] });
  expect(parseHexColor('#f5a826')).toEqual([245, 168, 38]);
  expect(parseHexColor(null)).toBeNull();
});

it('stays calm at rest and within range otherwise', () => {
  for (let t = 0; t < 12; t += 0.1) {
    expect(silentLevel('rest', t)).toBeLessThan(0.05);
    for (const mode of ['thinking', 'replying'] as const) {
      expect(silentLevel(mode, t)).toBeGreaterThanOrEqual(0);
      expect(silentLevel(mode, t)).toBeLessThanOrEqual(1);
    }
  }
});
