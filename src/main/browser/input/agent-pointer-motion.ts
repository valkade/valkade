/**
 * Natural pointer motion and click-timing synthesizer for agent-driven browser tabs.
 * Generates curved, minimum-jerk trajectories that land on the exact target pixel and randomizes
 * every step, hover, press-dwell, and inter-click delay within bounded ranges.
 */

export type DelayRange = readonly [minMs: number, maxMs: number];

export interface PointerPoint {
  x: number;
  y: number;
}

export interface PointerStep extends PointerPoint {
  /** Wait before dispatching this step, in milliseconds. */
  delayMs: number;
}

export interface AgentPointerMotionConfig {
  /** Per-frame step delay during a pointer glide (~60–120 Hz). */
  stepDelayMs: DelayRange;
  /** Total target glide duration bounds for multi-step pointer moves. */
  durationMs: DelayRange;
  /** Short delay for tiny 1–2 px adjustments. */
  shortMoveDelayMs: DelayRange;
  /** Hover settle pause after landing on a click target and before mouseDown. */
  preClickPauseMs: DelayRange;
  /** Button press hold duration between mouseDown and mouseUp. */
  clickHoldMs: DelayRange;
  /** Gap between clicks in a double-click (mouseUp -> next mouseDown). */
  interClickPauseMs: DelayRange;
  /** Settle pause after hover completes. */
  hoverSettleMs: DelayRange;
  /** Brief pause after moving onto a scroll target and before dispatching wheel. */
  preWheelPauseMs: DelayRange;
  /** Settle pause after wheel dispatch. */
  scrollSettleMs: DelayRange;
  minSteps: number;
  maxSteps: number;
  /** Max perpendicular arc amplitude as a fraction of travel distance. */
  curveFactor: number;
  /** Hard cap on perpendicular arc amplitude in CSS pixels. */
  maxArcPx: number;
}

export const DEFAULT_AGENT_POINTER_MOTION: AgentPointerMotionConfig = {
  stepDelayMs: [8, 16],
  durationMs: [95, 420],
  shortMoveDelayMs: [16, 40],
  preClickPauseMs: [25, 75],
  clickHoldMs: [45, 110],
  interClickPauseMs: [55, 115],
  hoverSettleMs: [110, 190],
  preWheelPauseMs: [20, 55],
  scrollSettleMs: [110, 190],
  minSteps: 5,
  maxSteps: 42,
  curveFactor: 0.14,
  maxArcPx: 48,
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clampCoord(value: number, limit: number): number {
  const rounded = Math.round(value);
  if (limit <= 0) return Math.max(0, rounded);
  return clamp(rounded, 0, Math.max(0, Math.floor(limit) - 1));
}

function unitRandom(random: () => number): number {
  const r = random();
  if (!Number.isFinite(r)) return 0.5;
  return clamp(r, 0, 1 - Number.EPSILON);
}

/** Pick an integer delay (ms) uniformly within `[min, max]` inclusive. */
export function randomDelay(range: DelayRange, random: () => number = Math.random): number {
  const lo = Math.max(0, Math.round(Math.min(range[0], range[1])));
  const hi = Math.max(lo, Math.round(Math.max(range[0], range[1])));
  if (lo === hi) return lo;
  return lo + Math.floor(unitRandom(random) * (hi - lo + 1));
}

/** Minimum-jerk easing (`10t³ - 15t⁴ + 6t⁵`): zero velocity & acceleration at both ends. */
function minimumJerk(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function cubicBezier(p0: number, p1: number, p2: number, p3: number, u: number): number {
  const inv = 1 - u;
  return (
    inv * inv * inv * p0 +
    3 * inv * inv * u * p1 +
    3 * inv * u * u * p2 +
    u * u * u * p3
  );
}

/**
 * Choose a plausible starting point inside the viewport for the agent's very first move on a tab,
 * nudged away from the target if the target is already near center so the entry glide is visible.
 */
export function initialPointerOrigin(
  target: PointerPoint,
  viewport: { width: number; height: number },
  random: () => number = Math.random,
): PointerPoint {
  const width = Math.max(1, viewport.width);
  const height = Math.max(1, viewport.height);
  const tx = clampCoord(target.x, width);
  const ty = clampCoord(target.y, height);
  let sx = width * (0.42 + unitRandom(random) * 0.16);
  let sy = height * (0.42 + unitRandom(random) * 0.16);
  if (Math.hypot(tx - sx, ty - sy) < 40) {
    const offsetX = (tx > width / 2 ? -1 : 1) * Math.min(120, width * 0.25);
    const offsetY = (ty > height / 2 ? -1 : 1) * Math.min(90, height * 0.25);
    sx = tx + offsetX;
    sy = ty + offsetY;
  }
  return { x: clampCoord(sx, width), y: clampCoord(sy, height) };
}

/**
 * Plan a pixel-exact sequence of `mouseMove` steps from `from` to `to` along a subtly curved
 * minimum-jerk path. Every intermediate point stays inside the viewport and the final step is
 * guaranteed to land on the exact target pixel.
 */
export function planPointerPath(
  from: PointerPoint,
  to: PointerPoint,
  viewport: { width: number; height: number },
  config: AgentPointerMotionConfig = DEFAULT_AGENT_POINTER_MOTION,
  random: () => number = Math.random,
): PointerStep[] {
  const startX = clampCoord(from.x, viewport.width);
  const startY = clampCoord(from.y, viewport.height);
  const targetX = clampCoord(to.x, viewport.width);
  const targetY = clampCoord(to.y, viewport.height);

  const dx = targetX - startX;
  const dy = targetY - startY;
  const distance = Math.hypot(dx, dy);

  if (distance === 0) return [];
  if (distance <= 2) {
    return [{ x: targetX, y: targetY, delayMs: randomDelay(config.shortMoveDelayMs, random) }];
  }

  const nominalDuration = 90 + Math.sqrt(distance) * 13;
  const jitteredDuration = nominalDuration * (0.82 + unitRandom(random) * 0.38);
  const duration = clamp(jitteredDuration, config.durationMs[0], config.durationMs[1]);
  const avgStepMs = Math.max(1, (config.stepDelayMs[0] + config.stepDelayMs[1]) / 2);
  const stepCount = clamp(Math.round(duration / avgStepMs), config.minSteps, config.maxSteps);

  const perpX = -dy / distance;
  const perpY = dx / distance;
  const sign = unitRandom(random) < 0.5 ? -1 : 1;
  const arc = Math.min(config.maxArcPx, distance * config.curveFactor) * (0.35 + unitRandom(random) * 0.65) * sign;

  const t1 = 0.24 + unitRandom(random) * 0.14;
  const t2 = 0.62 + unitRandom(random) * 0.16;
  const arc1 = arc * (0.7 + unitRandom(random) * 0.45);
  const arc2 = arc * (0.45 + unitRandom(random) * 0.5);

  const p1x = startX + dx * t1 + perpX * arc1;
  const p1y = startY + dy * t1 + perpY * arc1;
  const p2x = startX + dx * t2 + perpX * arc2;
  const p2y = startY + dy * t2 + perpY * arc2;

  const steps: PointerStep[] = [];
  let prevX = startX;
  let prevY = startY;
  let carryDelay = 0;

  for (let i = 1; i <= stepCount; i++) {
    const isFinal = i === stepCount;
    const t = i / stepCount;
    const u = minimumJerk(t);
    const stepDelay = i === 1 ? 0 : randomDelay(config.stepDelayMs, random);

    let x: number;
    let y: number;
    if (isFinal) {
      x = targetX;
      y = targetY;
    } else {
      const jitterScale = Math.min(1.2, distance / 80) * Math.sin(Math.PI * t);
      const jx = (unitRandom(random) - 0.5) * 2 * jitterScale;
      const jy = (unitRandom(random) - 0.5) * 2 * jitterScale;
      x = clampCoord(cubicBezier(startX, p1x, p2x, targetX, u) + jx, viewport.width);
      y = clampCoord(cubicBezier(startY, p1y, p2y, targetY, u) + jy, viewport.height);
    }

    if (x === prevX && y === prevY) {
      carryDelay = Math.min(config.stepDelayMs[1], carryDelay + stepDelay);
      continue;
    }

    const delayMs = steps.length === 0 ? 0 : Math.min(config.stepDelayMs[1], stepDelay + carryDelay);
    carryDelay = 0;
    steps.push({ x, y, delayMs });
    prevX = x;
    prevY = y;
  }

  return steps;
}
