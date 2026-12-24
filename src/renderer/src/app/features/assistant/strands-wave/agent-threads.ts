/**
 * The agents as strands that left the wave: who is there, how far each strand is out, and what runs
 * along it. Only time and numbers; `threads-draw.ts` draws it.
 */
import { ASSISTANT_AGENT_ID, type AssistantAgentExchange } from '@shared/types/assistant';

/** How one agent takes part in the picture. */
export interface ThreadAgent {
  id: string;
  /** The agent its strand comes from; null: from the assistant itself. */
  parent: string | null;
  state: 'queued' | 'working' | 'waiting' | 'ended';
  /** Has a point. An ended agent loses it, unless its team is still there. */
  shown: boolean;
  /** Agents of one group stand closer together. */
  group: string;
  /** When it was started (epoch ms). */
  since: number;
}

export interface Place {
  x: number;
  y: number;
}

export interface ThreadNode {
  readonly id: string;
  parent: string | null;
  group: string;
  state: ThreadAgent['state'];
  /** Which of the wave's strands are its own. */
  readonly slot: number;
  x: number;
  y: number;
  toX: number;
  toY: number;
  /** 0: still part of what it comes from, 1: at its place. */
  out: number;
  staying: boolean;
  /** Seconds before it moves. */
  wait: number;
  /** Runs while it works, so its strand and point move only then. */
  clock: number;
  /** 1 right after something reached it, then fades. */
  glow: number;
}

/** Something on its way from one agent to another. */
export interface Pulse {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** 0 to 1 along the way; below 0 it has not left yet. */
  at: number;
}

/** One stretch of a pulse's way: a strand (`up` toward its parent), or straight between two of a team. */
export type Leg = { node: string; up: boolean } | { across: readonly [string, string] };

/** What happened longer ago than this is not acted out any more: the user sees the result. */
export const FRESH_MS = 6000;
export const PART_S = 1.15;
export const PULSE_S = 1.25;
/** Between agents started together, so each is seen leaving. */
const STAGGER_S = 0.22;
/** An ended agent's report may come a moment after its end. */
const LINGER_S = 0.4;
/** Between two pulses on the same way, as a part of it. */
const FOLLOW = 0.3;
const MOST_PULSES = 24;

/** Smooth start and end. */
export function ease(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
}

export class AgentThreads {
  readonly nodes = new Map<string, ThreadNode>();
  pulses: Pulse[] = [];
  /** Grows when a point comes or goes: the places have to be worked out again. */
  revision = 0;

  private seen = new Set<string>();
  /** Agents of the last snapshot, with or without a point. */
  private known = new Set<string>();
  private started = false;

  /** `rooted`: agents without a parent hang on the wave, so what the assistant sends runs down to them. */
  constructor(private readonly rooted: boolean) {}

  /**
   * Take in a snapshot. With `animate` false (window hidden, less motion, nothing on screen) and for
   * the first one, everything is simply where it belongs.
   */
  sync(
    agents: readonly ThreadAgent[],
    exchanges: readonly AssistantAgentExchange[],
    now: number,
    animate: boolean,
  ): void {
    const act = animate && this.started;
    this.started = true;
    let newcomers = 0;
    const order = new Map<string, ThreadNode>();
    for (const agent of agents) {
      let node = this.nodes.get(agent.id);
      if (!node) {
        if (!agent.shown) continue;
        // One that ended and goes on again leaves the wave like one that was just started.
        const leaves = act && (this.known.has(agent.id) || now - agent.since < FRESH_MS);
        node = {
          id: agent.id,
          parent: agent.parent,
          group: agent.group,
          state: agent.state,
          slot: this.freeSlot(),
          x: NaN,
          y: NaN,
          toX: NaN,
          toY: NaN,
          out: leaves ? 0 : 1,
          staying: true,
          wait: leaves ? STAGGER_S * newcomers++ : 0,
          clock: 0,
          glow: 0,
        };
        this.nodes.set(agent.id, node);
        this.revision++;
      }
      node.parent = agent.parent;
      node.group = agent.group;
      node.state = agent.state;
      if (node.staying !== agent.shown) {
        node.staying = agent.shown;
        node.wait = agent.shown ? 0 : LINGER_S;
      }
      order.set(node.id, node);
    }
    for (const node of this.nodes.values()) {
      if (order.has(node.id)) continue;
      node.staying = false;
      order.set(node.id, node);
    }
    this.nodes.clear();
    for (const [id, node] of order) this.nodes.set(id, node);
    this.known = new Set(agents.map((a) => a.id));

    const seen = new Set<string>();
    for (const exchange of exchanges) {
      const fresh = now - Date.parse(exchange.at) < FRESH_MS;
      // Words for an ended agent come before its strand does: they are kept until it is there.
      if (act && fresh && !this.seen.has(exchange.id) && !this.send(exchange)) continue;
      seen.add(exchange.id);
    }
    this.seen = seen;
    if (!animate) this.settle();
  }

  private freeSlot(): number {
    const taken = new Set([...this.nodes.values()].map((n) => n.slot));
    let slot = 0;
    while (taken.has(slot)) slot++;
    return slot;
  }

  private send({ id, from, to }: AssistantAgentExchange): boolean {
    if (!this.onPicture(from) || !this.onPicture(to)) return false;
    const ahead = this.pulses.filter((p) => p.from === from && p.to === to);
    const wait = Math.max(this.nodes.get(from)?.wait ?? 0, this.nodes.get(to)?.wait ?? 0) / PULSE_S;
    const after = ahead.length > 0 ? Math.min(...ahead.map((p) => p.at)) - FOLLOW : 0;
    if (this.pulses.length < MOST_PULSES) this.pulses.push({ id, from, to, at: Math.min(0, after, -wait) });
    return true;
  }

  private onPicture(id: string): boolean {
    return id === ASSISTANT_AGENT_ID || this.nodes.has(id);
  }

  /** Let `seconds` pass. */
  step(seconds: number): void {
    for (const pulse of this.pulses) {
      pulse.at += seconds / PULSE_S;
      const node = pulse.at >= 1 ? this.nodes.get(pulse.to) : undefined;
      if (node) node.glow = 1;
    }
    this.pulses = this.pulses.filter((p) => p.at < 1);

    const glide = 1 - Math.exp(-seconds * 6);
    const toward = (at: number, to: number): number => (Math.abs(to - at) < 0.3 ? to : at + (to - at) * glide);
    for (const node of [...this.nodes.values()]) {
      if (node.state === 'working') node.clock += seconds;
      node.glow = node.glow < 0.01 ? 0 : node.glow * Math.exp(-seconds * 2.2);
      node.x = toward(node.x, node.toX);
      node.y = toward(node.y, node.toY);
      const parent = node.parent === null ? undefined : this.nodes.get(node.parent);
      if (node.staying ? node.out === 1 || (parent && parent.out < 0.85) : this.held(node)) continue;
      node.wait -= seconds;
      if (node.wait > 0) continue;
      node.out = Math.min(1, Math.max(0, node.out + (node.staying ? 1 : -1) * (seconds / PART_S)));
      if (node.out === 0) this.drop(node.id);
    }
  }

  /** It goes back only when nothing is on its strand and nobody hangs on it. */
  private held(node: ThreadNode): boolean {
    return (
      this.pulses.some((p) => p.from === node.id || p.to === node.id) ||
      [...this.nodes.values()].some((n) => n.parent === node.id)
    );
  }

  private drop(id: string): void {
    this.nodes.delete(id);
    this.revision++;
  }

  /** Skip to where everything ends up. */
  settle(): void {
    this.pulses = [];
    for (const node of [...this.nodes.values()]) {
      if (node.staying) Object.assign(node, { x: node.toX, y: node.toY, out: 1, wait: 0, glow: 0 });
      else this.drop(node.id);
    }
  }

  /** `glide` lets points that are already there move over; new ones start at their place. */
  place(places: ReadonlyMap<string, Place>, glide: boolean): void {
    for (const node of this.nodes.values()) {
      const to = places.get(node.id);
      if (!to) continue;
      node.toX = to.x;
      node.toY = to.y;
      if (glide && !Number.isNaN(node.x)) continue;
      node.x = to.x;
      node.y = to.y;
    }
  }

  /** `acting`: something is on its way. `living`: only the quiet motion of agents at work. */
  motion(): 'acting' | 'living' | 'still' {
    if (this.pulses.length > 0) return 'acting';
    let living = false;
    for (const node of this.nodes.values()) {
      const moves = node.toX - node.x || node.toY - node.y;
      if (node.out !== (node.staying ? 1 : 0) || node.glow > 0 || moves) return 'acting';
      living ||= node.state === 'working';
    }
    return living ? 'living' : 'still';
  }

  /** The way from one to the other along the strands; empty when nothing joins them. */
  route(from: string, to: string): Leg[] {
    const a = this.nodes.get(from);
    const b = this.nodes.get(to);
    if (a && b && a.parent !== null && a.parent === b.parent) return [{ across: [from, to] }];
    const up = this.chain(from);
    const down = this.chain(to);
    const meet = up.find((id) => down.includes(id));
    if (meet === undefined) return [];
    return [
      ...up.slice(0, up.indexOf(meet)).map((node) => ({ node, up: true })),
      ...down
        .slice(0, down.indexOf(meet))
        .reverse()
        .map((node) => ({ node, up: false })),
    ];
  }

  /** An agent and what its strand hangs on, up to the assistant where that is on the picture. */
  private chain(id: string): string[] {
    const chain: string[] = [];
    for (let at: string | null = id; at !== null && !chain.includes(at); at = this.nodes.get(at)?.parent ?? null) {
      if (at !== ASSISTANT_AGENT_ID) chain.push(at);
    }
    return this.rooted ? [...chain, ASSISTANT_AGENT_ID] : chain;
  }
}

export interface Spread {
  places: Map<string, Place>;
  /** Room each point has to itself, in px. */
  room: number;
}

/** The widest two points stand apart. */
const WIDEST = 138;
/** Kept free at both ends, where the wave has faded out. */
const SIDE = 0.13;
/** Between two groups, in points' distances. */
const GROUP_GAP = 0.6;

/**
 * Points in a row under the wave, in the order given and centered. A lead stands above the middle of
 * its team; one that works alone stands between the two rows.
 */
export function spreadAgents(
  nodes: readonly Pick<ThreadNode, 'id' | 'parent' | 'group'>[],
  width: number,
  rows: { alone: number; lead: number; member: number },
): Spread {
  const ids = new Set(nodes.map((n) => n.id));
  const units = new Map<string, { at: number; y: number }>();
  let next = 0;
  let group: string | null = null;
  for (const node of nodes) {
    if (node.parent !== null && ids.has(node.parent)) continue;
    if (group !== null && group !== node.group) next += GROUP_GAP;
    group = node.group;
    const members = nodes.filter((n) => n.parent === node.id);
    if (members.length === 0) {
      units.set(node.id, { at: next++, y: rows.alone });
      continue;
    }
    units.set(node.id, { at: next + (members.length - 1) / 2, y: rows.lead });
    for (const member of members) units.set(member.id, { at: next++, y: rows.member });
  }
  const span = Math.max(0, next - 1);
  const room = Math.min(WIDEST, span > 0 ? (width * (1 - 2 * SIDE)) / span : WIDEST);
  const places = new Map<string, Place>();
  for (const [id, { at, y }] of units) places.set(id, { x: width / 2 + (at - span / 2) * room, y });
  return { places, room };
}
