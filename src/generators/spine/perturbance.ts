import type { Rng } from '@/core/rng';

/**
 * Perturbance (pure): random heading kicks at a given frequency, plus Return, a spring that pulls the accumulated deviation
 * back towards the unperturbed direction. The kicks are heading *rates* like the curl noise, so they never change the arc length.
 */
export interface PerturbanceSettings {
  /** Strength of the kicks (0 = off). */
  disturbance: number;
  /** Kicks per metre of branch ("Jink frequency"). */
  frequency: number;
  /** 0 = smooth transitions between the kicks, 1 = abrupt ones (nearly straight arcs, "Jink amount"). */
  jink: number;
  /** 0..1: how quickly the deviation is pulled back (0 = the branch keeps its new direction). */
  returnStrength: number;
}

/** Heading change (radians) of one kick at Disturbance 1. */
export const KICK_RADIANS = 0.8;
/** Smallest number of kicks along a branch, so a very short branch still gets one. */
const MIN_KNOTS = 2;
/** Largest number of kicks along a branch (bounds memory for huge branches). */
const MAX_KNOTS = 512;

export interface Perturbance {
  /** Heading rate (rad / m) at arc length `s`, written to `out[0]` (normal) and `out[1]` (binormal), before Return. */
  rate(s: number, out: Float64Array): void;
  /** Return spring constant (1 / m): the deviation decays with this rate. */
  readonly springPerMetre: number;
}

/**
 * Random kick rates on a jittered grid with spacing `1 / frequency`. Between two grid points the rate blends with a smoothstep
 * whose width shrinks with `jink`. Draws from `rng` only when the Perturbance is active.
 */
export function createPerturbance(settings: PerturbanceSettings, length: number, rng: Rng): Perturbance {
  const freq = Math.max(0.01, settings.frequency);
  const spacing = 1 / freq;
  const knots = Math.min(MAX_KNOTS, Math.max(MIN_KNOTS, Math.ceil(length / spacing) + 2));
  const values = new Float64Array(knots * 2);
  const jitter = new Float64Array(knots);
  for (let i = 0; i < knots; i++) {
    values[i * 2] = rng.next() * 2 - 1;
    values[i * 2 + 1] = rng.next() * 2 - 1;
    jitter[i] = (rng.next() - 0.5) * 0.5;
  }
  const scale = Math.max(0, settings.disturbance) * KICK_RADIANS * freq;
  const j = Math.min(0.98, Math.max(0, settings.jink));
  const at = (i: number): number => (i + (jitter[i] as number)) * spacing;
  return {
    springPerMetre: Math.min(1, Math.max(0, settings.returnStrength)) * freq * 2,
    rate(s, out) {
      let i = Math.min(knots - 2, Math.max(0, Math.floor(s / spacing)));
      while (i > 0 && s < at(i)) i--;
      while (i < knots - 2 && s >= at(i + 1)) i++;
      const span = Math.max(1e-9, at(i + 1) - at(i));
      const t = Math.min(1, Math.max(0, (s - at(i)) / span));
      const x = Math.min(1, Math.max(0, (t - j / 2) / (1 - j)));
      const w = x * x * (3 - 2 * x);
      out[0] = scale * ((values[i * 2] as number) * (1 - w) + (values[(i + 1) * 2] as number) * w);
      out[1] = scale * ((values[i * 2 + 1] as number) * (1 - w) + (values[(i + 1) * 2 + 1] as number) * w);
    },
  };
}
