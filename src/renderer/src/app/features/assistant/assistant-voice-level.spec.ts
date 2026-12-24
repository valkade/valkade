import { describe, expect, it } from 'vitest';
import { LevelEnvelope, loudness } from './assistant-voice-level';

describe('loudness', () => {
  it('puts normal speech in the upper middle and silence at zero', () => {
    expect(loudness(0)).toBe(0);
    expect(loudness(0.003)).toBe(0);
    expect(loudness(0.0325)).toBeGreaterThanOrEqual(0.4);
    expect(loudness(0.15)).toBeLessThanOrEqual(0.9);
    expect(loudness(1)).toBe(1);
  });
});

describe('LevelEnvelope', () => {
  function after(ms: number, step: number, from: number, to: number): number {
    const env = new LevelEnvelope();
    let t = 0;
    for (; t < 2000; t += 10) env.update(from, t);
    let value = 0;
    for (const end = t + ms; t < end; t += step) value = env.update(to, t);
    return value;
  }

  it('rises faster than it falls, and ends flat', () => {
    expect(after(100, 10, 0, 1)).toBeGreaterThan(0.85);
    expect(after(100, 10, 1, 0)).toBeGreaterThan(0.5);
    expect(after(2000, 10, 1, 0)).toBe(0);
  });

  it('does not depend on the frame rate', () => {
    expect(after(96, 8, 0, 1)).toBeCloseTo(after(96, 16, 0, 1), 1);
  });

  it('does not move when read twice in one frame', () => {
    const env = new LevelEnvelope();
    env.update(1, 0);
    const value = env.update(1, 16);
    expect(env.update(1, 16)).toBe(value);
  });
});
