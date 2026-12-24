/** Drawing the agents' strands, points and what runs along them, in the wave's own fine lines. */
import { ease, type AgentThreads, type Leg, type Place, type ThreadNode } from './agent-threads';
import { STRANDS, edgeFade, strandLook, strandY, type PartedStrand, type Rgb, type WaveColors } from './strands-draw';

const TAU = Math.PI * 2;
const SAMPLES = 26;
/** Strands of the wave that make one agent's. */
const FILAMENTS = 3;

type Bow = 'up' | 'left';

export type Curve = readonly [Place, Place, Place, Place];

export interface ThreadColors extends WaveColors {
  /** An agent that waits for the user. */
  waiting: Rgb;
}

/** One fine line of an agent's strand. */
interface Filament {
  color: Rgb;
  alpha: number;
  /** Where it starts, above or below the middle of the strand. */
  lift: number;
}

export interface Strand {
  curve: Curve;
  filaments: Filament[];
  /** How far the filaments swing apart. */
  swing: number;
  /** Opacity where it starts: the wave itself is faint near its ends. */
  from: number;
}

/** What one frame shows: a strand for every agent that hangs on something, and where each point is. */
export interface Picture {
  strands: Map<string, Strand>;
  tips: Map<string, Place>;
  parted: Map<number, PartedStrand>;
  /** Agents whose point is not drawn: their row has a mark of its own. */
  marked: Set<string>;
  /** Where a strand between two of a team swings out to. */
  bow: Bow;
}

function emptyPicture(bow: Bow): Picture {
  return { strands: new Map(), tips: new Map(), parted: new Map(), marked: new Set(), bow };
}

/** A point nobody has placed yet is not drawn. */
function placed(threads: AgentThreads): ThreadNode[] {
  return [...threads.nodes.values()].filter((n) => !Number.isNaN(n.x));
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export function pointOn(curve: Curve, t: number): Place {
  const s = 1 - t;
  const [a, b, c, d] = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
  const [p, q, r, e] = curve;
  return { x: a * p.x + b * q.x + c * r.x + d * e.x, y: a * p.y + b * q.y + c * r.y + d * e.y };
}

/** Of three filaments two go as it gets crowded, so many agents side by side stay clear single lines. */
function filamentWeight(j: number, crowd: number): number {
  return j === 0 ? 1 : Math.min(1, Math.max(0, (10 - crowd) / 4));
}

/** Which strand of the wave is an agent's `j`th: spread over the whole wave, all different. */
export function strandOf(slot: number, j: number): number {
  return (7 * (slot * FILAMENTS + j) + 3) % STRANDS;
}

export interface WaveField {
  width: number;
  /** Of the wave alone; the agents have the room under it. */
  height: number;
  time: number;
  loudness: number;
}

/**
 * Where a strand leaves the wave for a point at `x`: from the middle's side, so strands fall outward to
 * both ends. Smooth across the middle, for a point that moves over.
 */
export function leavesAt(x: number, width: number): { x: number; side: 1 | -1; lean: number } {
  const lean = Math.tanh((x - width / 2 + 34) / 60);
  return { x: x - lean * Math.min(96, width * 0.16), side: lean < 0 ? -1 : 1, lean: Math.abs(lean) };
}

/** Strands out of the wave, and members' out of their lead's point. */
export function hangFromWave(threads: AgentThreads, field: WaveField, colors: ThreadColors): Picture {
  const picture = emptyPicture('up');
  const { width, height, time, loudness } = field;
  const nodes = placed(threads);
  const waveY = (i: number, x: number): number => strandY(i, x, width, height, time, loudness);
  for (const node of nodes) {
    if (node.parent !== null && threads.nodes.has(node.parent)) continue;
    const out = ease(node.out);
    const leave = leavesAt(node.x, width);
    const own = Array.from({ length: FILAMENTS }, (_, j) => strandOf(node.slot, j));
    const mean = (x: number): number => own.reduce((sum, i) => sum + waveY(i, x), 0) / FILAMENTS;
    const root = { x: leave.x, y: mean(leave.x) };
    const slope = (mean(leave.x + leave.side * 4) - root.y) / (leave.side * 4);
    // At first it lies along the wave; then its end comes out and down.
    const tip = { x: node.x, y: lerp(mean(node.x), node.y, out) };
    const dx = tip.x - root.x;
    const fall = tip.y - root.y;
    picture.tips.set(node.id, tip);
    picture.strands.set(node.id, {
      curve: [
        root,
        { x: root.x + dx * 0.62, y: root.y + slope * dx * 0.62 },
        { x: tip.x - dx * 0.4 * (1 - out), y: tip.y - fall * 0.62 * out },
        tip,
      ],
      filaments: own.map((i, j) => {
        const { color, alpha } = strandLook(i, colors);
        // The one that is left when it gets crowded has to be seen by itself.
        const seen = j === 0 ? Math.max(alpha, 0.6) : alpha;
        return { color, alpha: seen * filamentWeight(j, nodes.length), lift: waveY(i, root.x) - root.y };
      }),
      swing: 4.5,
      from: edgeFade(root.x / width),
    });
    own.forEach((i, j) => {
      const amount = Math.min(1, node.out * 3) * leave.lean * filamentWeight(j, nodes.length);
      if (amount > (picture.parted.get(i)?.amount ?? 0)) picture.parted.set(i, { x: root.x, side: leave.side, amount });
    });
  }
  joinTeams(threads, nodes, colors, picture, (lead, tip) => {
    const fall = tip.y - lead.y;
    return [lead, { x: lead.x, y: lead.y + fall * 0.6 }, { x: tip.x, y: tip.y - fall * 0.65 }, tip];
  });
  return picture;
}

/** In a list: points at the start of their rows, members' strands down from their lead's. */
export function hangInRows(threads: AgentThreads, colors: ThreadColors): Picture {
  const picture = emptyPicture('left');
  const nodes = placed(threads);
  for (const node of nodes) {
    if (node.state === 'ended') picture.marked.add(node.id);
    if (node.parent === null || !threads.nodes.has(node.parent)) picture.tips.set(node.id, { x: node.x, y: node.y });
  }
  joinTeams(threads, nodes, colors, picture, (lead, tip) => [
    lead,
    { x: lead.x, y: lerp(lead.y, tip.y, 0.75) },
    { x: lead.x, y: tip.y },
    tip,
  ]);
  return picture;
}

function joinTeams(
  threads: AgentThreads,
  nodes: readonly ThreadNode[],
  colors: ThreadColors,
  picture: Picture,
  curve: (lead: Place, tip: Place) => Curve,
): void {
  for (const node of nodes) {
    const lead = node.parent === null ? undefined : picture.tips.get(node.parent);
    if (!lead) continue;
    const out = ease(node.out);
    const tip = { x: lerp(lead.x, node.x, out), y: lerp(lead.y, node.y, out) };
    const ended = node.state === 'ended';
    const quiet = ended ? 0.35 : 1;
    picture.tips.set(node.id, tip);
    picture.strands.set(node.id, {
      curve: curve(lead, tip),
      filaments: [
        { color: colors.bright, alpha: 0.75 * quiet, lift: 0 },
        { color: colors.main, alpha: 0.6 * quiet * filamentWeight(1, threads.nodes.size), lift: 0 },
      ],
      swing: ended ? 0 : 2.6,
      from: 1,
    });
  }
}

const rgba = (color: Rgb, alpha: number): string => `rgba(${color.join(',')},${Math.min(1, alpha).toFixed(3)})`;

function trace(ctx: CanvasRenderingContext2D, at: (t: number) => Place): void {
  ctx.beginPath();
  for (let s = 0; s <= SAMPLES; s++) {
    const p = at(s / SAMPLES);
    ctx.lineTo(p.x, p.y);
  }
  ctx.stroke();
}

function disc(ctx: CanvasRenderingContext2D, at: Place, radius: number, fill: string | CanvasGradient): void {
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.arc(at.x, at.y, radius, 0, TAU);
  ctx.fill();
}

function halo(ctx: CanvasRenderingContext2D, at: Place, radius: number, color: Rgb, alpha: number): void {
  const g = ctx.createRadialGradient(at.x, at.y, 0, at.x, at.y, radius);
  g.addColorStop(0, rgba(color, alpha));
  g.addColorStop(0.3, rgba(color, alpha * 0.45));
  g.addColorStop(1, rgba(color, 0));
  disc(ctx, at, radius, g);
}

/** Each filament swings around the curve and closes in at the point. */
function drawStrand(ctx: CanvasRenderingContext2D, node: ThreadNode, strand: Strand): void {
  const [root, , , tip] = strand.curve;
  const shown = Math.min(1, node.out * 6) * (node.state === 'queued' ? 0.55 : 1);
  const clock = node.clock * 1.3 + node.slot * 1.7;
  ctx.lineWidth = 1.1;
  strand.filaments.forEach(({ color, alpha, lift }, j) => {
    if (alpha * shown < 0.02) return;
    const g = ctx.createLinearGradient(root.x, root.y, tip.x, tip.y);
    g.addColorStop(0, rgba(color, alpha * shown * strand.from));
    g.addColorStop(0.6, rgba(color, alpha * shown));
    ctx.strokeStyle = g;
    trace(ctx, (t) => {
      const p = pointOn(strand.curve, t);
      const swing = strand.swing * Math.sin(Math.PI * t) * Math.cos(TAU * 0.8 * t - clock + j * 2.1);
      return { x: p.x + swing, y: p.y + lift * (1 - t) ** 2 + swing * 0.35 };
    });
  });
}

/** An agent's point: a small skein of the same line. Its shape says how the agent is doing. */
function drawPoint(ctx: CanvasRenderingContext2D, node: ThreadNode, at: Place, lead: boolean, colors: ThreadColors): void {
  const shown = ease(node.out * 2);
  if (shown < 0.02) return;
  const r = lead ? 8 : 6;
  if (node.glow > 0) halo(ctx, at, r * 2.8, colors.bright, 0.7 * node.glow);
  const ring = (radius: number, width: number, color: Rgb, alpha: number): void => {
    ctx.lineWidth = width;
    ctx.strokeStyle = rgba(color, alpha * shown);
    ctx.beginPath();
    ctx.arc(at.x, at.y, radius, 0, TAU);
    ctx.stroke();
  };
  if (node.state === 'queued') {
    // Only its place is there yet.
    ring(r * 0.62, 1.1, colors.main, 0.75);
    return;
  }
  if (node.state === 'waiting') {
    ring(r, 1.6, colors.waiting, 1);
    disc(ctx, at, 2.8, rgba(colors.waiting, shown));
    return;
  }
  const loops = lead ? 4 : 3;
  ctx.lineWidth = 1.1;
  for (let i = 0; i < loops; i++) {
    const flat = 0.42 + 0.16 * Math.sin(node.clock * 0.9 + i * 2);
    ctx.strokeStyle = rgba(i === 0 ? colors.bright : colors.main, 0.85 * shown);
    ctx.beginPath();
    ctx.ellipse(at.x, at.y, r, r * flat, node.clock * 0.55 + node.slot + (i * Math.PI) / loops, 0, TAU);
    ctx.stroke();
  }
  disc(ctx, at, 2, rgba(colors.bright, shown));
}

/** Two of a team have no strand between them: one is there while something passes, and swings out. */
function acrossCurve(a: Place, b: Place, bow: Bow): Curve {
  const far = Math.hypot(b.x - a.x, b.y - a.y);
  const depth = 1.33 * (bow === 'up' ? Math.min(30, 12 + far * 0.1) : Math.min(22, 10 + far * 0.1));
  const [dx, dy] = bow === 'up' ? [0, -depth] : [-depth, 0];
  return [
    a,
    { x: lerp(a.x, b.x, 0.2) + dx, y: lerp(a.y, b.y, 0.2) + dy },
    { x: lerp(a.x, b.x, 0.8) + dx, y: lerp(a.y, b.y, 0.8) + dy },
    b,
  ];
}

function curveOf(leg: Leg, picture: Picture): Curve | null {
  if ('node' in leg) return picture.strands.get(leg.node)?.curve ?? null;
  const [a, b] = leg.across.map((id) => picture.tips.get(id));
  return a && b ? acrossCurve(a, b, picture.bow) : null;
}

export function lengthOf(points: readonly Place[]): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return length;
}

/** The part of a way between two distances from its start. */
export function stretch(points: readonly Place[], from: number, to: number): Place[] {
  const out: Place[] = [];
  let gone = 0;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length === 0) continue;
    const start = Math.max(0, (from - gone) / length);
    const end = Math.min(1, (to - gone) / length);
    gone += length;
    if (start >= end) continue;
    if (out.length === 0) out.push({ x: lerp(a.x, b.x, start), y: lerp(a.y, b.y, start) });
    out.push({ x: lerp(a.x, b.x, end), y: lerp(a.y, b.y, end) });
  }
  return out;
}

const TAIL = 46;

/** A stretch of the strand lights up and runs along it. */
function drawPulse(ctx: CanvasRenderingContext2D, at: number, way: readonly Place[], colors: ThreadColors): void {
  const whole = lengthOf(way);
  // It runs on past the end, so its tail arrives too.
  const head = ease(at) * (whole + TAIL * 0.6);
  const lit = stretch(way, Math.max(0, head - TAIL), Math.min(whole, head));
  const last = lit.at(-1);
  if (!last) return;
  const strength = Math.min(1, at * 8, (1 - at) * 6);
  ctx.lineCap = 'round';
  for (let i = 1; i < lit.length; i++) {
    const f = i / (lit.length - 1);
    ctx.lineWidth = 1.1 + 1.5 * f;
    ctx.strokeStyle = rgba(colors.bright, f * strength);
    ctx.beginPath();
    ctx.moveTo(lit[i - 1].x, lit[i - 1].y);
    ctx.lineTo(lit[i].x, lit[i].y);
    ctx.stroke();
  }
  ctx.lineCap = 'butt';
  if (head <= whole) halo(ctx, last, 9, colors.bright, 0.8 * strength);
}

export function drawThreads(
  ctx: CanvasRenderingContext2D,
  threads: AgentThreads,
  picture: Picture,
  colors: ThreadColors,
): void {
  const leads = new Set([...threads.nodes.values()].map((n) => n.parent));
  for (const node of threads.nodes.values()) {
    const strand = picture.strands.get(node.id);
    if (strand) drawStrand(ctx, node, strand);
  }
  for (const pulse of threads.pulses) {
    if (pulse.at <= 0) continue;
    const way: Place[] = [];
    for (const leg of threads.route(pulse.from, pulse.to)) {
      const curve = curveOf(leg, picture);
      if (!curve) continue;
      const back = 'node' in leg && leg.up;
      for (let s = 0; s <= SAMPLES; s++) way.push(pointOn(curve, back ? 1 - s / SAMPLES : s / SAMPLES));
      if ('node' in leg) continue;
      ctx.lineWidth = 1.1;
      ctx.strokeStyle = rgba(colors.main, 0.7 * Math.sin(Math.PI * pulse.at));
      trace(ctx, (t) => pointOn(curve, t));
    }
    drawPulse(ctx, pulse.at, way, colors);
  }
  for (const node of threads.nodes.values()) {
    const tip = picture.tips.get(node.id);
    if (tip && !picture.marked.has(node.id)) drawPoint(ctx, node, tip, leads.has(node.id), colors);
  }
}
