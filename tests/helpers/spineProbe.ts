import { CancellationSource } from '@/contracts/nodes';
import type { Skeleton } from '@/contracts/skeleton';
import { GraphEvaluator, snapshotGraph } from '@/graph/engine';
import type { GraphModel } from '@/graph/model/graphModel';

/** Evaluates a graph (LOD 0) and returns the skeleton of every node that produced one, keyed by node id. */
export async function evaluateSkeletons(model: GraphModel, seed: number): Promise<Map<string, Skeleton>> {
  const r = await new GraphEvaluator().evaluate(snapshotGraph(model), { seed, lod: 0, token: new CancellationSource().token });
  return new Map(r.scene.skeletons.map((s) => [s.nodeId, s.skeleton]));
}

/** FNV-1a hash of the skeleton positions rounded to 0.01 mm: equal hashes mean identical spines. */
export function positionHash(sk: Skeleton): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < sk.position.length; i++) {
    h = Math.imul(h ^ (Math.round((sk.position[i] as number) * 1e5) | 0), 0x01000193) >>> 0;
  }
  return `${sk.position.length / 3}:${h.toString(16)}`;
}

export interface SpinePolyline {
  /** Packed xyz of the branch centre line. */
  points: Float32Array;
  radius: Float32Array;
  count: number;
}

/** The centre line and radii of every branch of a skeleton that has at least `minPoints` points. */
export function spinePolylines(sk: Skeleton, minPoints = 4): SpinePolyline[] {
  const out: SpinePolyline[] = [];
  for (const b of sk.branches) {
    if (b.count < minPoints) continue;
    out.push({
      points: sk.position.slice(b.start * 3, (b.start + b.count) * 3),
      radius: sk.radius.slice(b.start, b.start + b.count),
      count: b.count,
    });
  }
  return out;
}
