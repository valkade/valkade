import { describe, expect, it } from 'vitest';
import {
  agentNews,
  agentsInList,
  agentsOnWave,
  arrangeAgents,
  doingWords,
  exchangeHeading,
  stopWords,
} from './assistant-agents';
import { agent, exchange, team } from './assistant-testing';

const notes = { id: 'p2', name: 'notes' };
const ended = { state: 'done', endedAt: '2026-12-22T10:00:00.000Z' } as const;

describe('arrangeAgents', () => {
  it('groups those at work by project, in the order they were started', () => {
    const agents = [agent('a'), agent('b', { project: notes }), agent('c'), agent('d', { project: null })];
    expect(arrangeAgents(agents).projects.map((p) => [p.name, p.teams.map((t) => t.top.id)])).toEqual([
      ['weather', ['a', 'c']],
      ['notes', ['b']],
      ['No project', ['d']],
    ]);
  });

  it('keeps a team whole until all of it has ended', () => {
    const [lead, m1, m2] = team();
    const working = arrangeAgents([{ ...lead, ...ended }, { ...m1, ...ended }, m2]);
    expect(working.projects[0].teams[0].members.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(working.ended).toEqual([]);
    expect(arrangeAgents(team(ended)).projects).toEqual([]);
  });

  it('puts the latest that ended first', () => {
    const later = agent('b', { ...ended, endedAt: '2026-12-22T11:00:00.000Z' });
    expect(arrangeAgents([agent('a', ended), later]).ended.map((t) => t.top.id)).toEqual(['b', 'a']);
  });
});

it('hangs on the wave who works, and a lead for as long as its team does', () => {
  const [lead, m1, m2] = team();
  const [x, y] = [agent('x', { project: notes }), agent('y', { project: notes })];
  const agents = [x, { ...lead, ...ended }, { ...m1, ...ended }, m2, y];
  expect(agentsOnWave(agents).map((a) => [a.id, a.parent, a.shown])).toEqual([
    ['x', null, true],
    ['y', null, true],
    ['l', null, true],
    ['m1', 'l', false],
    ['m2', 'l', true],
  ]);
  expect(agentsInList(arrangeAgents(agents).projects).every((a) => a.shown)).toBe(true);
});

it('says what an agent does, else how it stands', () => {
  expect(doingWords(agent('a', { activity: 'Reading a.ts' }))).toBe('Reading a.ts');
  expect(doingWords(agent('a'))).toBe('Working');
  expect(doingWords(agent('a', { state: 'waiting', activity: 'Reading a.ts' }))).toBe('Needs your answer');
  expect(stopWords(team()[0])).toBe('Stop Agent l and its team');
});

it('tells what started, ended and goes on, in one go', () => {
  const before = [agent('a'), agent('b', ended)];
  const after = [agent('a', ended), agent('b'), agent('c'), agent('d')];
  expect(agentNews(before, after)).toBe('Agent c and Agent d started work. Agent b is working again. Agent a is done.');
  expect(agentNews(after, after)).toBe('');
});

it('heads what was sent from the side of the agent it is shown under', () => {
  const [lead, m1] = team();
  const nameOf = (id: string): string => ({ l: 'Lead', m1: 'One', m2: 'Two' })[id] ?? '?';
  const head = (over: Parameters<typeof exchange>[1], of = m1): string => exchangeHeading(exchange('x', over), of, nameOf);
  expect(head({ to: 'l' }, lead)).toBe('What I sent');
  expect(head({ from: 'l', to: 'm1' })).toBe('What Lead sent');
  expect(head({ from: 'l', to: 'm1' }, lead)).toBe('What it sent One');
  expect(head({ to: 'm1', kind: 'message' })).toBe('I sent');
  expect(head({ to: 'm1', kind: 'message', interrupts: true })).toBe('I interrupted it');
  expect(head({ from: 'l', to: 'm1', kind: 'message', interrupts: true })).toBe('Lead interrupted it');
  expect(head({ from: 'l', to: 'm1', kind: 'message', interrupts: true }, lead)).toBe('It interrupted One');
  expect(head({ from: 'm1', to: 'm2', kind: 'message' })).toBe('It told Two');
  expect(head({ from: 'm2', to: 'm1', kind: 'message' })).toBe('Two told it');
  expect(head({ from: 'm1', to: 'l', kind: 'report' })).toBe('Its report to Lead');
  expect(head({ from: 'm1', to: 'l', kind: 'report' }, lead)).toBe('One reported back');
  expect(head({ from: 'l', to: 'assistant', kind: 'report' }, lead)).toBe('Its report to me');
});
