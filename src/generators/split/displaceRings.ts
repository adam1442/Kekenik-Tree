/**
 * Displacement-aware ring plan of a split (K05). The crotch (shared body + both halves) is meshed with the SAME spacing rule as the
 * plain tube below it (`maxSegmentLength`, `displaceMaxRings`, `displaceMaxVertices` of the generator), not with the few rings the
 * spine planner chose for the undisplaced shape. Pure functions: the mesher feeds them lengths and counts.
 */
import { catmullRom } from '@/core/math';

export interface SplitRingInput {
  /** Length of the plain tube below the crotch (metres). */
  tubeLength: number;
  /** Length of the longer lobe path from the shared axis to its open end (metres). */
  crotchLength: number;
  /** Ring spacing the displacement rule asks for (metres, > 0). */
  spacing: number;
  /** Radial segments of the splitting parent (the crotch outline has the same count of columns). */
  sides: number;
  /** Most rings of either part (the plain tube's `displaceMaxRings`). */
  maxRings: number;
  /** Per-branch vertex cap over tube + crotch (`Infinity` = none). */
  maxVertices: number;
  /** Rings the spine planner made for the crotch: it never gets fewer. */
  plannedRings: number;
}

export interface SplitRingPlan {
  /** Rings of the plain tube (including the last one at the crotch start). */
  tubeRings: number;
  /** Rings of the crotch, ring 0 (parent end) .. last (open ends). */
  crotchRings: number;
  /** true when the vertex cap forced both parts below the spacing rule. */
  budgeted: boolean;
}

/**
 * Number of rings of the tube and of the crotch. Each follows `ceil(length / spacing)` capped at `maxRings`; when both together
 * exceed `maxVertices` they shrink by the same factor, so the crotch keeps its share (never fewer than `plannedRings`).
 */
export function planSplitRings(i: SplitRingInput): SplitRingPlan {
  const spacing = Math.max(1e-6, i.spacing);
  const cap = Math.max(2, Math.round(i.maxRings));
  const planned = Math.max(3, Math.round(i.plannedRings));
  const wantTube = Math.min(cap, Math.max(2, Math.ceil(i.tubeLength / spacing))) + 1;
  const wantCrotch = Math.max(planned, Math.min(cap, Math.ceil(i.crotchLength / spacing)) + 1);
  const columns = Math.max(3, i.sides);
  const total = (wantTube + wantCrotch) * columns;
  if (!(total > i.maxVertices)) return { tubeRings: wantTube, crotchRings: wantCrotch, budgeted: false };
  const f = i.maxVertices / total;
  const crotchRings = Math.max(planned, Math.min(wantCrotch, Math.floor(wantCrotch * f)));
  // The crotch cannot go below the planner's rings: the tube pays for what is left over.
  const tubeRings = Math.max(2, Math.min(wantTube, Math.floor(wantTube * f), Math.floor(i.maxVertices / columns) - crotchRings));
  return { tubeRings, crotchRings, budgeted: true };
}

/**
 * Resamples a polyline of `count` points (xyz, starting at float `offset`) into `target` points that are equally spaced in the point
 * index (Catmull-Rom). The first and last point are exact, so the spine planner's ring spacing law (`splitRingParam`) is kept.
 */
export function resampleLobePath(positions: ArrayLike<number>, offset: number, count: number, target: number): Float32Array {
  const m = Math.max(2, Math.round(target));
  const out = new Float32Array(m * 3);
  const P = (k: number, c: number): number => positions[offset + Math.min(count - 1, Math.max(0, k)) * 3 + c] as number;
  for (let q = 0; q < m; q++) {
    const x = (q * (count - 1)) / (m - 1);
    const i = Math.min(count - 2, Math.floor(x));
    const f = x - i;
    for (let c = 0; c < 3; c++) out[q * 3 + c] = q === m - 1 ? P(count - 1, c) : catmullRom(P(i - 1, c), P(i, c), P(i + 1, c), P(i + 2, c), f);
  }
  return out;
}
