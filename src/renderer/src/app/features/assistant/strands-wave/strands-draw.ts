/** The Strands drawing and the loudness history behind it. No Angular and no DOM state of its own. */

const TAU = Math.PI * 2;
/** One full turn of the drawing's slowest motion takes six seconds. */
const W0 = TAU / 6;
export const STRANDS = 26;
const STEP = 4;
/** Loudness is kept in 60 samples a second, whatever the screen's refresh rate. */
const SAMPLE_RATE = 60;
const HISTORY = 16;
/** The five moments (seconds ago) averaged into one amplitude. */
const TAPS = [0, 0.04, 0.08, 0.13, 0.19].map((s) => Math.round(s * SAMPLE_RATE));

export type Rgb = readonly [number, number, number];

export interface WaveColors {
  main: Rgb;
  /** The middle strands. */
  bright: Rgb;
}

const clamp = (v: number): number => Math.min(1, Math.max(0, v));

/** Follows loudness: quick to rise, slow to fall, and averaged over the last fifth of a second. */
export class LoudnessTrail {
  private readonly samples = new Float32Array(HISTORY);
  private pending = 0;

  push(level: number, seconds: number): void {
    this.pending += seconds * SAMPLE_RATE;
    const target = Number.isFinite(level) ? clamp(level) : 0;
    while (this.pending >= 1) {
      this.pending -= 1;
      const last = this.samples[0];
      this.samples.copyWithin(1, 0, HISTORY - 1);
      this.samples[0] = last + (target - last) * (target > last ? 0.6 : 0.18);
    }
  }

  settle(level: number): void {
    this.samples.fill(clamp(level));
  }

  value(): number {
    let sum = 0;
    for (const tap of TAPS) sum += this.samples[tap];
    return sum / TAPS.length;
  }
}

export function mixColors(a: WaveColors, b: WaveColors, t: number): WaveColors {
  const mix = (p: Rgb, q: Rgb): Rgb => [
    Math.round(p[0] + (q[0] - p[0]) * t),
    Math.round(p[1] + (q[1] - p[1]) * t),
    Math.round(p[2] + (q[2] - p[2]) * t),
  ];
  return { main: mix(a.main, b.main), bright: mix(a.bright, b.bright) };
}

export function parseHexColor(hex: string | null | undefined): Rgb | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex ?? '');
  return match ? [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)] : null;
}

/** A strand that left the wave: from `x` on (to the right, or for `side` -1 to the left) it is gone. */
export interface PartedStrand {
  x: number;
  side: 1 | -1;
  /** 0 is still whole, 1 has left completely. */
  amount: number;
}

/** The wave fades out toward both ends. */
export function edgeFade(u: number): number {
  return clamp(Math.min(u, 1 - u) / 0.2);
}

function strandStyle(
  ctx: CanvasRenderingContext2D,
  width: number,
  color: Rgb,
  alpha: number,
  parted?: PartedStrand,
): CanvasGradient {
  const rgb = color.join(',');
  const g = ctx.createLinearGradient(0, 0, width, 0);
  if (!parted) {
    g.addColorStop(0, `rgba(${rgb},0)`);
    g.addColorStop(0.2, `rgba(${rgb},${alpha})`);
    g.addColorStop(0.8, `rgba(${rgb},${alpha})`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    return g;
  }
  const root = clamp(parted.x / width);
  const end = clamp(root + parted.side * 0.05);
  const left = (u: number): number => {
    const gone = root === end ? 1 : clamp((u - root) / (end - root));
    return 1 - parted.amount * gone;
  };
  for (const u of [0, 0.2, 0.8, 1, root, end].sort((a, b) => a - b)) {
    g.addColorStop(u, `rgba(${rgb},${(alpha * edgeFade(u) * left(u)).toFixed(3)})`);
  }
  return g;
}

function reachOf(height: number, loudness: number): number {
  return height * 0.5 * (0.07 + 0.93 * clamp(loudness));
}

function strandOffset(i: number): number {
  return i / (STRANDS - 1) - 0.5;
}

function isMiddle(i: number): boolean {
  return Math.abs(strandOffset(i)) < 0.12;
}

export function strandLook(i: number, colors: WaveColors): { color: Rgb; alpha: number } {
  return {
    color: isMiddle(i) ? colors.bright : colors.main,
    alpha: 0.3 + 0.5 * (1 - Math.abs(strandOffset(i)) * 2),
  };
}

/** Where one strand is at `x`: the same curve {@link drawStrands} draws, for what grows out of it. */
export function strandY(i: number, x: number, width: number, height: number, time: number, loudness: number): number {
  const u = x / width;
  const q = strandOffset(i);
  const envelope = Math.max(0, Math.sin(Math.PI * u)) ** 1.4 * reachOf(height, loudness);
  const phase = TAU * 1.7 * u - W0 * 3 * time;
  return (
    height / 2 + envelope * (0.62 * Math.sin(phase + q * 1.5) + q * 0.8 * Math.cos(TAU * 1.15 * u - W0 * time))
  );
}

/** One twisting wave of fine lines. `loudness` 0 leaves a calm, nearly flat line. */
export function drawStrands(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  time: number,
  loudness: number,
  colors: WaveColors,
  parted?: ReadonlyMap<number, PartedStrand>,
): void {
  ctx.clearRect(0, 0, width, height);
  if (width < 1 || height < 1) return;
  const reach = reachOf(height, loudness);
  const points = Math.floor(width / STEP) + 1;
  // The strands differ only by a phase, so the slow part is worked out once per point.
  const envelope = new Float32Array(points);
  const sine = new Float32Array(points);
  const cosine = new Float32Array(points);
  const twist = new Float32Array(points);
  for (let p = 0; p < points; p++) {
    const u = (p * STEP) / width;
    const phase = TAU * 1.7 * u - W0 * 3 * time;
    envelope[p] = Math.max(0, Math.sin(Math.PI * u)) ** 1.4 * reach;
    sine[p] = Math.sin(phase);
    cosine[p] = Math.cos(phase);
    twist[p] = Math.cos(TAU * 1.15 * u - W0 * time);
  }
  ctx.lineWidth = 1.1;
  for (let i = 0; i < STRANDS; i++) {
    const q = strandOffset(i);
    const cq = Math.cos(q * 1.5);
    const sq = Math.sin(q * 1.5);
    ctx.beginPath();
    for (let p = 0; p < points; p++) {
      const y = envelope[p] * (0.62 * (sine[p] * cq + cosine[p] * sq) + q * 0.8 * twist[p]);
      ctx.lineTo(p * STEP, height / 2 + y);
    }
    const { color, alpha } = strandLook(i, colors);
    ctx.strokeStyle = strandStyle(ctx, width, color, alpha, parted?.get(i));
    ctx.stroke();
  }
}

/** The wave's movement when there is no sound to follow: a slow breath, or speech-like phrases. */
export function silentLevel(mode: 'rest' | 'thinking' | 'replying', time: number): number {
  if (mode === 'thinking') return 0.2 + 0.1 * Math.sin(W0 * 2 * time) + 0.05 * Math.sin(W0 * 5 * time);
  if (mode === 'replying') {
    const phrase = clamp(0.62 + 0.75 * Math.sin(W0 * 2 * time + 0.6) + 0.3 * Math.sin(W0 * 3 * time));
    const syllable = Math.abs(Math.sin(W0 * 10 * time + 1.4 * Math.sin(W0 * 3 * time)));
    return 0.08 + 0.55 * phrase * (0.3 + 0.7 * syllable);
  }
  return 0.02 + 0.02 * Math.sin(W0 * 2 * time);
}
