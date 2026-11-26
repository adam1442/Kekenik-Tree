/**
 * Crotch twist and fold metrics (pure). The shared body of a split is a grid of rings (`rings` x `sides`, see
 * `generators/split/crotchMesh.ts`). A healthy crotch morphs ring k into ring k + 1 without rotating it about the axis and without
 * creasing the surface back on itself. Both are measured on the ring grid, not on a cross-section, so a round parent that "spins"
 * its vertex numbering is caught as well.
 */
import { crotchVertexIndex } from '@/generators/split/crotchMesh';
import { cross3, dot3, len3, sub3, unit3, type V3 } from './section';

/** The part of a `CrotchMesh` the metrics read. */
export interface CrotchGrid {
  sides: number;
  rings: number;
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
}

export interface CrotchTwist {
  /** Signed twist (degrees) of ring k + 1 against ring k about the local axis, `rings - 1` entries (right-hand about the axis). */
  ringTwistDeg: Float64Array;
  /** Largest |ring twist| in degrees. */
  maxRingTwistDeg: number;
  /** Sum of the ring twists in degrees: how far the last ring is rotated against ring 0. */
  totalTwistDeg: number;
  /** Largest angle (degrees) between the normals of two edge-neighbouring triangles, ignoring those at the merged crotch vertex. */
  maxFoldDeg: number;
  /** Edge-neighbouring triangle pairs whose normals differ by more than {@link CROTCH_FOLD_LIMIT_DEG}. */
  foldedEdges: number;
}

/** Two neighbouring triangles whose normals differ by more than this have folded back on each other. */
export const CROTCH_FOLD_LIMIT_DEG = 120;

const DEG = 180 / Math.PI;

function ringPoint(g: CrotchGrid, k: number, j: number): V3 {
  const v = crotchVertexIndex(g.sides, g.rings, k, j) * 3;
  return [g.positions[v] as number, g.positions[v + 1] as number, g.positions[v + 2] as number];
}

function ringCentroid(g: CrotchGrid, k: number): V3 {
  let x = 0, y = 0, z = 0;
  for (let j = 0; j < g.sides; j++) {
    const p = ringPoint(g, k, j);
    x += p[0]; y += p[1]; z += p[2];
  }
  return [x / g.sides, y / g.sides, z / g.sides];
}

/**
 * Best-fit rotation (Procrustes angle, degrees) about the unit `axis` that turns the centred, projected points of ring `k` into
 * those of ring `k + 1`. A mirror-symmetric morph (lobes moving apart, a circle becoming a figure-8) gives 0.
 */
export function ringPairTwistDeg(g: CrotchGrid, k: number, ca: V3, cb: V3, axis: V3): number {
  const e1 = unit3(cross3(axis, Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]), [1, 0, 0]);
  const e2 = cross3(axis, e1);
  let num = 0;
  let den = 0;
  for (let j = 0; j < g.sides; j++) {
    const a = sub3(ringPoint(g, k, j), ca);
    const b = sub3(ringPoint(g, k + 1, j), cb);
    const ax = dot3(a, e1), ay = dot3(a, e2), bx = dot3(b, e1), by = dot3(b, e2);
    num += ax * by - ay * bx;
    den += ax * bx + ay * by;
  }
  return Math.atan2(num, den) * DEG;
}

/** Fold statistics over all edge-neighbouring triangle pairs (the triangles at the merged crotch vertex are skipped). */
function foldStats(g: CrotchGrid): { max: number; folded: number } {
  const tris = Math.floor(g.indices.length / 3);
  const crotchVertex = crotchVertexIndex(g.sides, g.rings, g.rings - 1, g.sides / 2);
  const normals: (V3 | null)[] = [];
  const edgeOwner = new Map<number, number>();
  const vertexCount = g.positions.length / 3;
  let max = 0;
  let folded = 0;
  const at = (v: number): V3 => [g.positions[v * 3] as number, g.positions[v * 3 + 1] as number, g.positions[v * 3 + 2] as number];
  for (let t = 0; t < tris; t++) {
    const a = g.indices[t * 3] as number, b = g.indices[t * 3 + 1] as number, c = g.indices[t * 3 + 2] as number;
    const n = cross3(sub3(at(b), at(a)), sub3(at(c), at(a)));
    const l = len3(n);
    const skip = a === crotchVertex || b === crotchVertex || c === crotchVertex || l < 1e-18;
    normals.push(skip ? null : [n[0] / l, n[1] / l, n[2] / l]);
  }
  for (let t = 0; t < tris; t++) {
    const n = normals[t];
    for (let e = 0; e < 3; e++) {
      const a = g.indices[t * 3 + e] as number;
      const b = g.indices[t * 3 + ((e + 1) % 3)] as number;
      const key = a < b ? a * vertexCount + b : b * vertexCount + a;
      const other = edgeOwner.get(key);
      if (other === undefined) {
        edgeOwner.set(key, t);
        continue;
      }
      const m = normals[other];
      if (!n || !m) continue;
      const angle = Math.acos(Math.min(1, Math.max(-1, dot3(n, m)))) * DEG;
      if (angle > max) max = angle;
      if (angle > CROTCH_FOLD_LIMIT_DEG) folded++;
    }
  }
  return { max, folded };
}

/** Twist of every ring pair and the fold statistics of a crotch grid. */
export function crotchTwist(g: CrotchGrid): CrotchTwist {
  const centres: V3[] = [];
  for (let k = 0; k < g.rings; k++) centres.push(ringCentroid(g, k));
  const ringTwistDeg = new Float64Array(g.rings - 1);
  let maxRingTwistDeg = 0;
  let totalTwistDeg = 0;
  for (let k = 0; k + 1 < g.rings; k++) {
    const ca = centres[k] as V3;
    const cb = centres[k + 1] as V3;
    const twist = ringPairTwistDeg(g, k, ca, cb, unit3(sub3(cb, ca)));
    ringTwistDeg[k] = twist;
    maxRingTwistDeg = Math.max(maxRingTwistDeg, Math.abs(twist));
    totalTwistDeg += twist;
  }
  const fold = foldStats(g);
  return { ringTwistDeg, maxRingTwistDeg, totalTwistDeg, maxFoldDeg: fold.max, foldedEdges: fold.folded };
}
