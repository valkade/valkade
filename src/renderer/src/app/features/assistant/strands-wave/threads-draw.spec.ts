import { describe, expect, it } from 'vitest';
import { AgentThreads, spreadAgents, type ThreadAgent } from './agent-threads';
import { strandY } from './strands-draw';
import { hangFromWave, hangInRows, leavesAt, lengthOf, strandOf, stretch, type ThreadColors } from './threads-draw';

const colors: ThreadColors = { main: [1, 1, 1], bright: [2, 2, 2], waiting: [3, 3, 3] };
const field = { width: 600, height: 84, time: 2, loudness: 0.5 };
const thread = (id: string, parent: string | null = null): ThreadAgent => ({
  id,
  parent,
  state: 'working',
  shown: true,
  group: '',
  since: 0,
});

function threadsOf(...agents: ThreadAgent[]): AgentThreads {
  const threads = new AgentThreads(true);
  threads.sync(agents, [], 0, false);
  const { places } = spreadAgents([...threads.nodes.values()], 600, { alone: 118, lead: 100, member: 138 });
  threads.place(places, false);
  return threads;
}

describe('hangFromWave', () => {
  it('grows each strand out of the wave’s own, and ends it at the point', () => {
    const picture = hangFromWave(threadsOf(thread('a')), field, colors);
    const { curve, filaments } = picture.strands.get('a')!;
    filaments.forEach(({ lift }, j) => {
      expect(curve[0].y + lift).toBeCloseTo(strandY(strandOf(0, j), curve[0].x, 600, 84, 2, 0.5));
    });
    expect(curve[3]).toEqual({ x: 300, y: 118 });
    expect(picture.parted.size).toBe(3);
  });

  it('starts with the strand still lying in the wave', () => {
    const threads = threadsOf(thread('a'));
    threads.nodes.get('a')!.out = 0;
    const { tips, parted } = hangFromWave(threads, field, colors);
    expect(tips.get('a')!.y).toBeGreaterThan(0);
    expect(tips.get('a')!.y).toBeLessThan(84);
    expect(parted.size).toBe(0);
  });

  it('hangs members on their lead’s point', () => {
    const picture = hangFromWave(threadsOf(thread('l'), thread('m1', 'l'), thread('m2', 'l')), field, colors);
    expect(picture.strands.get('m1')!.curve[0]).toEqual(picture.tips.get('l'));
  });

  it('leaves the wave from the middle outward, without a leap across the middle', () => {
    expect(leavesAt(500, 600).x).toBeLessThan(500);
    expect(leavesAt(100, 600).x).toBeGreaterThan(100);
    for (let x = 80; x < 520; x += 2) {
      expect(Math.abs(leavesAt(x + 2, 600).x - leavesAt(x, 600).x)).toBeLessThan(4);
    }
  });
});

it('leaves out points without a place, and gives a lead in a list no strand', () => {
  const threads = threadsOf(thread('l'), thread('m1', 'l'));
  threads.sync([thread('l'), thread('m1', 'l'), thread('m2', 'l')], [], 0, true);
  const picture = hangInRows(threads, colors);
  expect([...picture.tips.keys()]).toEqual(['l', 'm1']);
  expect([...picture.strands.keys()]).toEqual(['m1']);
});

it('cuts a stretch out of a way', () => {
  const way = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 10 },
  ];
  expect(stretch(way, 5, 12)).toEqual([
    { x: 5, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 2 },
  ]);
  expect(lengthOf(stretch(way, 5, 99))).toBe(15);
  expect(stretch(way, 30, 40)).toEqual([]);
});
