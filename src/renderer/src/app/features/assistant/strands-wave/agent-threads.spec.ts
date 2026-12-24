import { beforeEach, describe, expect, it } from 'vitest';
import type { AssistantAgentExchange } from '@shared/types/assistant';
import { AgentThreads, FRESH_MS, spreadAgents, type ThreadAgent } from './agent-threads';

const NOW = Date.parse('2026-12-22T09:14:00.000Z');
const ROWS = { alone: 118, lead: 100, member: 138 };

const thread = (id: string, over: Partial<ThreadAgent> = {}): ThreadAgent => ({
  id,
  parent: null,
  state: 'working',
  shown: true,
  group: '',
  since: NOW,
  ...over,
});
const sent = (id: string, from: string, to: string, ago = 0): AssistantAgentExchange => ({
  id,
  from,
  to,
  at: new Date(NOW - ago).toISOString(),
  kind: 'message',
});

describe('AgentThreads', () => {
  let threads: AgentThreads;
  const sync = (agents: ThreadAgent[], exchanges: AssistantAgentExchange[] = [], animate = true): void => {
    threads.sync(agents, exchanges, NOW, animate);
    threads.place(spreadAgents([...threads.nodes.values()], 600, ROWS).places, true);
  };
  const run = (seconds: number): void => {
    for (let t = 0; t < seconds; t += 1 / 60) threads.step(1 / 60);
  };
  const out = (id: string): number | undefined => threads.nodes.get(id)?.out;

  beforeEach(() => (threads = new AgentThreads(true)));

  it('replays nothing when the window opens onto agents at work', () => {
    sync([thread('a'), thread('b')], [sent('x1', 'assistant', 'a')]);
    expect([out('a'), out('b')]).toEqual([1, 1]);
    expect(threads.pulses).toEqual([]);
    expect(threads.motion()).toBe('living');
    sync([thread('a'), thread('b')], [sent('x1', 'assistant', 'a')]);
    expect(threads.pulses).toEqual([]);
  });

  it('parts a new agent’s strand once, with its task running down', () => {
    sync([]);
    const again = (): void => sync([thread('a')], [sent('x1', 'assistant', 'a')]);
    again();
    expect(out('a')).toBe(0);
    run(0.5);
    const half = out('a') ?? 0;
    expect(half).toBeGreaterThan(0.2);
    expect(half).toBeLessThan(0.8);
    again();
    expect(out('a')).toBe(half);
    expect(threads.pulses).toHaveLength(1);
    run(3);
    again();
    expect(out('a')).toBe(1);
    expect(threads.pulses).toEqual([]);
  });

  it('does not act out what comes late, or while nobody could see it', () => {
    sync([]);
    sync([thread('a', { since: NOW - FRESH_MS - 1 })], [sent('x1', 'assistant', 'a', FRESH_MS + 1)]);
    expect(out('a')).toBe(1);
    expect(threads.pulses).toEqual([]);
    sync([thread('a'), thread('b')], [sent('x2', 'assistant', 'b')], false);
    expect(out('b')).toBe(1);
    sync([thread('a'), thread('b')], [sent('x2', 'assistant', 'b')]);
    expect(threads.pulses).toEqual([]);
  });

  it('lets the report arrive before the strand goes back, and then nothing is left', () => {
    sync([thread('a')]);
    sync([thread('a', { state: 'ended', shown: false })]);
    run(0.2);
    // The report comes a moment after the end.
    sync([thread('a', { state: 'ended', shown: false })], [sent('r', 'a', 'assistant')]);
    run(1);
    expect(out('a')).toBe(1);
    expect(threads.pulses).toHaveLength(1);
    run(3);
    expect(threads.nodes.size).toBe(0);
    expect(threads.motion()).toBe('still');
  });

  it('parts an agent again that goes on, and keeps the words that caused it until then', () => {
    const ended = thread('a', { state: 'ended', shown: false, since: NOW - 60_000 });
    sync([ended]);
    sync([ended], [sent('x', 'assistant', 'a')]);
    expect(threads.pulses).toEqual([]);
    sync([thread('a', { since: NOW - 60_000 })], [sent('x', 'assistant', 'a')]);
    expect(out('a')).toBe(0);
    expect(threads.pulses).toHaveLength(1);
  });

  it('parts members from their lead only once it is there, and takes it back after them', () => {
    sync([]);
    sync([thread('l'), thread('m', { parent: 'l' })]);
    run(0.5);
    expect(out('m')).toBe(0);
    run(3);
    expect(out('m')).toBe(1);
    const ended = { state: 'ended', shown: false } as const;
    sync([thread('l', ended), thread('m', { parent: 'l', ...ended })]);
    run(1);
    expect(out('l')).toBe(1);
    run(3);
    expect(threads.nodes.size).toBe(0);
  });

  it('sends things the right way: along the strands, and straight between two of a team', () => {
    sync([thread('l'), thread('m1', { parent: 'l' }), thread('m2', { parent: 'l' })]);
    expect(threads.route('assistant', 'm1')).toEqual([
      { node: 'l', up: false },
      { node: 'm1', up: false },
    ]);
    expect(threads.route('m1', 'l')).toEqual([{ node: 'm1', up: true }]);
    expect(threads.route('l', 'assistant')).toEqual([{ node: 'l', up: true }]);
    expect(threads.route('m2', 'm1')).toEqual([{ across: ['m2', 'm1'] }]);
    const list = new AgentThreads(false);
    list.sync([thread('l')], [], NOW, true);
    expect(list.route('l', 'assistant')).toEqual([]);
  });

  it('rests when agents only wait', () => {
    sync([thread('a', { state: 'queued' }), thread('b', { state: 'waiting' })]);
    expect(threads.motion()).toBe('still');
  });

  it('goes straight to the end when told to settle', () => {
    sync([thread('a')]);
    sync([thread('a', { state: 'ended', shown: false }), thread('b')], [sent('x', 'assistant', 'b')]);
    threads.settle();
    expect([...threads.nodes.keys()]).toEqual(['b']);
    expect(out('b')).toBe(1);
    expect(threads.pulses).toEqual([]);
  });
});

describe('spreadAgents', () => {
  it('puts one in the middle, and a dozen inside the wave with their projects apart', () => {
    expect(spreadAgents([thread('a')], 600, ROWS).places.get('a')).toEqual({ x: 300, y: 118 });
    const many = Array.from({ length: 12 }, (_, i) => thread(`a${i}`, { group: i < 5 ? 'p' : 'q' }));
    const { places, room } = spreadAgents(many, 476, ROWS);
    const xs = [...places.values()].map((p) => p.x);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(60);
    expect(Math.max(...xs)).toBeLessThanOrEqual(416);
    expect(room).toBeGreaterThan(24);
    expect(xs[5] - xs[4]).toBeGreaterThan(xs[1] - xs[0]);
  });

  it('puts a lead above the middle of its team', () => {
    const nodes = [thread('l'), thread('m1', { parent: 'l' }), thread('m2', { parent: 'l' }), thread('s')];
    const { places } = spreadAgents(nodes, 600, ROWS);
    const [l, m1, m2, s] = ['l', 'm1', 'm2', 's'].map((id) => places.get(id)!);
    expect(l.x).toBeCloseTo((m1.x + m2.x) / 2);
    expect(l.y).toBeLessThan(m1.y);
    expect(s.x).toBeGreaterThan(m2.x);
  });
});
