import type { Vec3 } from '@/nodes/generators/frames';

/**
 * Growth tendencies of a spine (pure): phototropism, droop under its own weight, and the radius-dependent stiffness of the noise.
 * Each function returns an angle in radians for one integration step; `steerToward` applies it.
 */

/** Total bend (radians) of the first generation towards the light at Phototropism 1 (later generations: see `phototropismAngle`). */
export const PHOTOTROPISM_RADIANS = 0.9;
/** Generations (0 = trunk) after which the order gain stops growing. */
const MAX_ORDER = 4;
/** Droop rate (rad / m) of 1 m of free length on a 2 cm radius at Droop 1: a cantilever bends with `length^2 / radius^2`. */
export const DROOP_RATE = 0.5;
/** Reference radius (metres) of `DROOP_RATE`. */
export const DROOP_REFERENCE_RADIUS = 0.02;
/** Upper bound of the droop rate (rad / m), so a hair-thin twig cannot fold over. */
export const MAX_DROOP_RATE = 4;
/** Limits of the radius amplitude factor. */
const MIN_AMPLITUDE = 0.25;
const MAX_AMPLITUDE = 3;

/**
 * Moves `dir` in place towards the unit vector `target` by `angle` radians (small-angle steering). The move is the part of the
 * target that is perpendicular to `dir`, so a direction that already points at the target does not change. The caller normalises.
 */
export function steerToward(dir: Vec3, target: Vec3, angle: number): void {
  const d = dir[0] * target[0] + dir[1] * target[1] + dir[2] * target[2];
  dir[0] += (target[0] - dir[0] * d) * angle;
  dir[1] += (target[1] - dir[1] * d) * angle;
  dir[2] += (target[2] - dir[2] * d) * angle;
}

/**
 * Bend towards the light for one of `steps` steps at `f` (0 = base, 1 = tip). Growth towards the light happens at the tip, and
 * higher-order branches (`generation`, 0 = trunk) react more: strength x (1 + orderGain x generation).
 */
export function phototropismAngle(strength: number, orderGain: number, generation: number, f: number, steps: number): number {
  const order = 1 + Math.max(0, orderGain) * Math.min(MAX_ORDER, Math.max(0, generation));
  const tip = 0.4 + 0.6 * Math.min(1, Math.max(0, f));
  return (strength * PHOTOTROPISM_RADIANS * order * tip) / Math.max(1, steps);
}

/**
 * Droop rate (rad / m) of a branch at `radius` with `freeLength` metres still ahead of the point: the bending moment of its own
 * weight grows with `freeLength^2` and the stiffness falls with `radius^2`, so long thin branches droop most and the thick base barely moves.
 */
export function droopRate(droop: number, freeLength: number, radius: number): number {
  const slender = DROOP_REFERENCE_RADIUS / Math.max(1e-3, radius);
  return Math.min(MAX_DROOP_RATE, Math.max(0, droop) * DROOP_RATE * freeLength * freeLength * slender * slender);
}

/**
 * Multiplier of the noise amplitude from the local radius: `(radius / baseRadius) ^ exponent`. A negative exponent lets the thin
 * tip wobble more than the stiff base; 0 is neutral (exactly 1).
 */
export function radiusAmplitude(radiusRatio: number, exponent: number): number {
  if (exponent === 0) return 1;
  return Math.min(MAX_AMPLITUDE, Math.max(MIN_AMPLITUDE, Math.pow(Math.max(0.02, radiusRatio), exponent)));
}
