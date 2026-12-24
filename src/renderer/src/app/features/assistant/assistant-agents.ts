/** What the assistant window says about the agents, and how it orders them. No Angular. */
import {
  ASSISTANT_AGENT_ID,
  type AssistantAgent,
  type AssistantAgentExchange,
  type AssistantAgentState,
} from '@shared/types/assistant';
import type { ThreadAgent } from './strands-wave/agent-threads';

export function hasEnded(agent: Pick<AssistantAgent, 'state'>): boolean {
  return agent.state === 'done' || agent.state === 'stopped' || agent.state === 'failed';
}

export function activeAgents(agents: readonly AssistantAgent[]): AssistantAgent[] {
  return agents.filter((a) => !hasEnded(a));
}

const STATE_WORDS: Record<AssistantAgentState, string> = {
  queued: 'Waiting for its turn',
  working: 'Working',
  waiting: 'Needs your answer',
  done: 'Done',
  stopped: 'Stopped',
  failed: 'Did not finish',
};

export function stateWords(agent: AssistantAgent): string {
  return STATE_WORDS[agent.state];
}

/** What it does right now, else how it stands. */
export function doingWords(agent: AssistantAgent): string {
  return (agent.state === 'working' && agent.activity.trim()) || stateWords(agent);
}

export function workingWords(count: number): string {
  return count === 1 ? '1 agent is working' : `${count} agents are working`;
}

export function projectWords(agent: AssistantAgent): string {
  return agent.project?.name ?? 'No project';
}

export function stopWords(agent: AssistantAgent): string {
  return agent.kind === 'lead' ? `Stop ${agent.name} and its team` : `Stop ${agent.name}`;
}

/** One that works alone, or a lead with its team. */
export interface AgentTeam {
  top: AssistantAgent;
  members: AssistantAgent[];
}

export interface AgentProject {
  id: string;
  name: string;
  teams: AgentTeam[];
}

function teamsOf(agents: readonly AssistantAgent[]): AgentTeam[] {
  const ids = new Set(agents.map((a) => a.id));
  const isTop = (a: AssistantAgent): boolean => a.leadId === null || !ids.has(a.leadId);
  return agents.filter(isTop).map((top) => ({ top, members: agents.filter((a) => a.leadId === top.id && a !== top) }));
}

function teamWorks({ top, members }: AgentTeam): boolean {
  return [top, ...members].some((a) => !hasEnded(a));
}

/**
 * Agents at work by project, in the order they were started, and under them the ones that ended, latest
 * first. A team stays whole: a member that is done waits with its lead until the whole team has ended.
 */
export function arrangeAgents(agents: readonly AssistantAgent[]): { projects: AgentProject[]; ended: AgentTeam[] } {
  const teams = teamsOf(agents);
  const projects = new Map<string, AgentProject>();
  for (const team of teams.filter(teamWorks)) {
    const id = team.top.project?.id ?? '';
    const project = projects.get(id) ?? { id, name: projectWords(team.top), teams: [] };
    project.teams.push(team);
    projects.set(id, project);
  }
  const endOf = (team: AgentTeam): string =>
    [team.top, ...team.members].map((a) => a.endedAt ?? '').reduce((a, b) => (a > b ? a : b));
  const ended = teams.filter((t) => !teamWorks(t)).sort((a, b) => endOf(b).localeCompare(endOf(a)));
  return { projects: [...projects.values()], ended };
}

function threadAgent(agent: AssistantAgent, parent: string | null, group: string, shown: boolean): ThreadAgent {
  return {
    id: agent.id,
    parent,
    state: hasEnded(agent) ? 'ended' : (agent.state as ThreadAgent['state']),
    shown,
    group,
    since: Date.parse(agent.startedAt),
  };
}

/** The agents for the picture under the wave: those at work, and a lead for as long as its team is. */
export function agentsOnWave(agents: readonly AssistantAgent[]): ThreadAgent[] {
  const teams = teamsOf(agents);
  const groups = [...new Set(teams.map((t) => t.top.project?.id ?? ''))];
  return groups.flatMap((group) =>
    teams
      .filter((t) => (t.top.project?.id ?? '') === group)
      .flatMap((team) => [
        threadAgent(team.top, null, group, teamWorks(team)),
        ...team.members.map((m) => threadAgent(m, team.top.id, group, !hasEnded(m))),
      ]),
  );
}

/** The agents for the list: every one in a team that has work. */
export function agentsInList(projects: readonly AgentProject[]): ThreadAgent[] {
  return projects.flatMap((project) =>
    project.teams.flatMap(({ top, members }) => [
      threadAgent(top, null, project.id, true),
      ...members.map((m) => threadAgent(m, top.id, project.id, true)),
    ]),
  );
}

function listed(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length > 4) return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** What changed between two snapshots, for a screen reader; empty when there is nothing to tell. */
export function agentNews(before: readonly AssistantAgent[], after: readonly AssistantAgent[]): string {
  const old = new Map(before.map((a) => [a.id, a]));
  const names = (keep: (now: AssistantAgent, was: AssistantAgent | undefined) => boolean): string[] =>
    after.filter((a) => keep(a, old.get(a.id))).map((a) => a.name);
  const started = names((a, was) => !hasEnded(a) && !was);
  const again = names((a, was) => !hasEnded(a) && !!was && hasEnded(was));
  const ended = (state: AssistantAgentState) => names((a, was) => a.state === state && !!was && !hasEnded(was));
  const news: [string[], string, string][] = [
    [started, 'started work', 'started work'],
    [again, 'is working again', 'are working again'],
    [ended('done'), 'is done', 'are done'],
    [ended('stopped'), 'was stopped', 'were stopped'],
    [ended('failed'), 'did not finish', 'did not finish'],
  ];
  return news
    .filter(([who]) => who.length > 0)
    .map(([who, one, many]) => `${listed(who)} ${who.length === 1 ? one : many}.`)
    .join(' ');
}

/** Heading of something that was sent, for the agent it is shown under. */
export function exchangeHeading(
  exchange: AssistantAgentExchange,
  agent: AssistantAgent,
  nameOf: (id: string) => string,
): string {
  const mine = exchange.from === ASSISTANT_AGENT_ID;
  const toMe = exchange.to === ASSISTANT_AGENT_ID;
  if (exchange.kind === 'task') {
    if (exchange.from === agent.id) return `What it sent ${nameOf(exchange.to)}`;
    return mine ? 'What I sent' : `What ${nameOf(exchange.from)} sent`;
  }
  if (exchange.interrupts) {
    const by = mine ? 'I' : exchange.from === agent.id ? 'It' : nameOf(exchange.from);
    return `${by} interrupted ${exchange.to === agent.id ? 'it' : nameOf(exchange.to)}`;
  }
  if (mine) return exchange.to === agent.id ? 'I sent' : `I sent to ${nameOf(exchange.to)}`;
  if (exchange.kind === 'report' && exchange.from === agent.id) {
    return toMe ? 'Its report to me' : `Its report to ${nameOf(exchange.to)}`;
  }
  const from = exchange.from === agent.id ? 'It' : nameOf(exchange.from);
  if (exchange.kind === 'report') return `${from} reported back`;
  if (toMe) return `${from} told me`;
  return `${from} told ${exchange.to === agent.id ? 'it' : nameOf(exchange.to)}`;
}
