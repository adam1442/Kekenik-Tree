import { createSimplex, type SimplexNoise } from '@/core/noise';

/**
 * Skin > Irregularity (pure). A slow, seeded wobble of the radius along a branch: swells and pinches with a second octave at
 * three times the frequency and 0.4 of the amplitude. The generators multiply the spine radius with it while the spine is grown,
 * so children, welds and the mesh all see the same (real) radius.
 */
export interface RadiusIrregularity {
  /** Fraction of the radius (RMS). 0 = off. */
  amount: number;
  /** Wavelength of the first octave in metres. */
  scale: number;
  seed: number;
}

export const NEUTRAL_IRREGULARITY: RadiusIrregularity = { amount: 0, scale: 1, seed: 1 };

/** The factor never drops below this, so a pinch cannot close the tube. */
export const MIN_IRREGULARITY_FACTOR = 0.4;

/** Second octave: frequency and amplitude relative to the first. */
const OCTAVE_FREQUENCY = 3;
const OCTAVE_AMPLITUDE = 0.4;
/** RMS of the raw two-octave sum, measured on many seeds (see tests/organicProfile.test.ts); makes `amount` the RMS roughness. */
const RAW_RMS = 0.4391;

export interface RadiusNoise {
  /** Unit-RMS field at arc length `s` (metres); `phase` shifts the field (per branch variation). */
  field(s: number, phase: number): number;
  /** Radius factor `1 + amount x field`, never below `MIN_IRREGULARITY_FACTOR`. */
  factor(s: number, phase: number, amount: number): number;
  readonly scale: number;
}

export function createRadiusNoise(scale: number, seed: number): RadiusNoise {
  const gen: SimplexNoise = createSimplex(Math.round(seed) * 7919 + 104729);
  const wavelength = Math.max(0.02, scale);
  const norm = 1 / (RAW_RMS * Math.sqrt(1 + OCTAVE_AMPLITUDE * OCTAVE_AMPLITUDE));
  const field = (s: number, phase: number): number => {
    const x = s / wavelength + phase;
    return (gen.noise3(x, 0.5, 1.3) + OCTAVE_AMPLITUDE * gen.noise3(x * OCTAVE_FREQUENCY, 4.1, 2.7)) * norm;
  };
  return {
    field,
    factor: (s, phase, amount) => (amount > 0 ? Math.max(MIN_IRREGULARITY_FACTOR, 1 + amount * field(s, phase)) : 1),
    scale: wavelength,
  };
}

/**
 * Fade for the irregularity near the end of a spine that splits: the halves take their radius from the tip, so the wobble dies out
 * over the last 15 % and the crotch keeps its clean geometry.
 */
export function irregularityEndFade(f: number, splits: boolean): number {
  if (!splits) return 1;
  const x = Math.min(1, Math.max(0, (1 - f) / 0.15));
  return x * x * (3 - 2 * x);
}

/** Bending strain (`curvature x radius`) at which the reaction wood bulge is complete. */
export const REACTION_WOOD_STRAIN = 0.2;
/** Largest bulge on the underside (fraction of the radius) at Reaction wood 1. */
export const REACTION_WOOD_BULGE = 0.35;

/**
 * Reaction wood (pure): a branch that is bent hard lays down extra wood on its underside. Bulge strength (fraction of the radius)
 * from the bending `strain` (`curvature x radius`, dimensionless) and the share of horizontal growth `horizontality` (0 = vertical,
 * 1 = horizontal: gravity loads horizontal branches most): `amount x 0.35 x smoothstep(strain) x (0.5 + 0.5 x horizontality)`.
 */
export function reactionWoodStrength(strain: number, horizontality: number, amount: number): number {
  if (amount <= 0) return 0;
  const x = Math.min(1, Math.max(0, strain / REACTION_WOOD_STRAIN));
  const h = Math.min(1, Math.max(0, horizontality));
  return amount * REACTION_WOOD_BULGE * x * x * (3 - 2 * x) * (0.5 + 0.5 * h);
}

/**
 * Reaction wood strength at ring `i` of `count` (the generators' mesher calls this once per ring, never per vertex): the turn of
 * the tangents between the neighbouring rings divided by their arc distance is the curvature, times the radius it is the strain.
 * `tangents` is the packed xyz tangent array, `arc` the arc length of every ring.
 */
export function ringReactionWood(tangents: ArrayLike<number>, arc: ArrayLike<number>, i: number, count: number, radius: number, amount: number): number {
  if (amount <= 0 || count < 3) return 0;
  const a = Math.max(0, i - 1);
  const c = Math.min(count - 1, i + 1);
  const span = (arc[c] as number) - (arc[a] as number);
  if (span <= 1e-9) return 0;
  const dot = (tangents[a * 3] as number) * (tangents[c * 3] as number) + (tangents[a * 3 + 1] as number) * (tangents[c * 3 + 1] as number) + (tangents[a * 3 + 2] as number) * (tangents[c * 3 + 2] as number);
  const tz = Math.abs(tangents[i * 3 + 2] as number);
  return reactionWoodStrength((Math.acos(Math.min(1, Math.max(-1, dot))) / span) * radius, Math.sqrt(Math.max(0, 1 - tz * tz)), amount);
}

/**
 * Radius factor of reaction wood at one ring vertex: `1 + strength x w`, where `w` rises from 0 on the upper half of the ring to 1
 * straight below the axis (`ringZ` = z component of the unit direction from the axis to the vertex). It never shrinks the branch.
 */
export function reactionWoodFactor(strength: number, ringZ: number): number {
  const d = Math.min(1, Math.max(0, -ringZ));
  return 1 + strength * d * d * (3 - 2 * d);
}
