import { describe, expect, it } from 'vitest';
import { Rng } from '@/core/rng';
import { CROTCH_FOLD_LIMIT_DEG, crotchTwist, type CrotchTwist } from '@/qa/crotchTwist';
import {
  SWEEP_PARAMS,
  SWEEP_RADIUS,
  buildSweepCrotch,
  nanCount,
  neutralConfig,
  randomConfig,
  selfIntersections,
  surfaceDistance,
  sweepValues,
  type SweepCrotch,
  type SweepParam,
} from './helpers/splitSweep';

/** Per ring pair and in total against the neutral setting (degrees). */
const MAX_RING_TWIST_DEG = 25;
const MAX_TOTAL_TWIST_CHANGE_DEG = 45;
/** Two adjacent sweep steps (10 % of the range) may move the surface by at most this fraction of the parent radius. */
const MAX_STEP_DISTANCE = 0.5;
const STEPS = 11;
const RANDOM_CONFIGS = 40;
const RANDOM_REACH = 0.5;
const MIN_RANDOM_SIDES = 12;
/** Parameters that must not change the geometry at all. */
const GEOMETRY_INVARIANT = new Set(['tiles', 'roll']);
/** Radial segments and Fork type jump between discrete designs, so only the quality checks apply between their steps. */
const DISCRETE_PARAMS = new Set(['sides', 'mode']);

const neutral = (() => {
  const c = buildSweepCrotch(neutralConfig());
  if (!c) throw new Error('neutral crotch expected');
  return { crotch: c, twist: crotchTwist(c.mesh) };
})();

function check(label: string, c: SweepCrotch, strict: boolean): CrotchTwist {
  const t = crotchTwist(c.mesh);
  expect(nanCount(c.mesh), `${label}: NaN`).toBe(0);
  expect(t.maxRingTwistDeg, `${label}: ring twist`).toBeLessThan(MAX_RING_TWIST_DEG);
  expect(Math.abs(t.totalTwistDeg - neutral.twist.totalTwistDeg), `${label}: total twist change`).toBeLessThan(MAX_TOTAL_TWIST_CHANGE_DEG);
  if (strict) {
    expect(t.maxFoldDeg, `${label}: fold`).toBeLessThan(CROTCH_FOLD_LIMIT_DEG);
    expect(t.foldedEdges, `${label}: folded edges`).toBe(0);
    expect(selfIntersections(c.mesh), `${label}: self-intersections`).toBe(0);
  }
  return t;
}

function sweep(p: SweepParam, safeOnly: boolean): void {
  let prev: SweepCrotch | null = null;
  for (const v of sweepValues(p, STEPS, safeOnly)) {
    const c = buildSweepCrotch(p.apply(neutralConfig(), v));
    if (!c) {
      prev = null;
      continue;
    }
    const label = `${p.label} = ${v.toFixed(3)}`;
    check(label, c, safeOnly);
    if (prev && !DISCRETE_PARAMS.has(p.key)) {
      expect(surfaceDistance(prev.mesh, c.mesh, SWEEP_RADIUS), `${label}: step distance`).toBeLessThan(MAX_STEP_DISTANCE);
    }
    if (GEOMETRY_INVARIANT.has(p.key)) expect(surfaceDistance(neutral.crotch.mesh, c.mesh, SWEEP_RADIUS), `${label}: must not change the shape`).toBeLessThan(1e-4);
    prev = c;
  }
}

describe('split crotch parameter sweep (K04)', () => {
  describe.each(SWEEP_PARAMS.map((p) => [p.label, p] as const))('%s', (_label, p) => {
    it('is valid, twist-free and continuous over its clean range', () => sweep(p, true));
    it('has no NaN and bounded twist over its full range', () => sweep(p, false));
  });

  it('random combinations of every parameter (fixed seed) stay valid', () => {
    const rng = new Rng(20240611);
    let built = 0;
    for (let i = 0; i < RANDOM_CONFIGS; i++) {
      // Lower half of every range; rings of 6 / 8 vertices are polygons whose creases are covered by the Radial segments sweep.
      const cfg = randomConfig(rng, RANDOM_REACH);
      const c = buildSweepCrotch({ ...cfg, sides: Math.max(MIN_RANDOM_SIDES, cfg.sides) });
      if (!c) continue;
      built++;
      check(`random #${i}`, c, true);
    }
    expect(built).toBeGreaterThan(RANDOM_CONFIGS / 2);
  });

  it('the neutral crotch is clean and twist-free', () => {
    expect(neutral.twist.maxRingTwistDeg).toBeLessThan(1);
    expect(selfIntersections(neutral.crotch.mesh)).toBe(0);
  });

  it('is deterministic', () => {
    const a = buildSweepCrotch(neutralConfig());
    const b = buildSweepCrotch(neutralConfig());
    expect(Array.from(a?.mesh.positions ?? [])).toEqual(Array.from(b?.mesh.positions ?? []));
  });
});
