import type { NodeInputs } from '@/contracts/nodes';
import type { Branch, Skeleton } from '@/contracts/skeleton';
import type { KnotFrame } from '@/generators/knot';
import { sagScale, type SkinProbe } from '@/generators/weld';
import { extractParentSkin } from './common';
import type { Placement } from './foliageCommon';

/**
 * Mesh queries of the parent node's final skin for children that sit on it (Knot, Decal, Fin, Leaf with Weld).
 *
 * The parent's mesh (displacement included) is finished before any child node is evaluated: `emitStructureOutput` builds it and
 * publishes it as `StructureData.skin`. Null when the parent is not displaced (the analytic skin is exact and old projects stay
 * identical), has no mesh, or `parent` is not the skeleton that mesh was built from.
 */
export function attachProbeOf(inputs: NodeInputs, parent: Skeleton): SkinProbe | null {
  const skin = extractParentSkin(inputs);
  return skin && skin.skeleton === parent ? skin.attachProbe() : null;
}

/** Surface frame of the parent at a placement: axis point, ring frame, radius (sag corrected) and taper. */
export function attachFrameAt(parent: Skeleton, branch: Branch, pl: Placement): KnotFrame {
  const s = pl.sample;
  const last = branch.start + branch.count - 1;
  const point = Math.min(last, Math.max(branch.start, s.parentPoint));
  const i0 = Math.max(branch.start, point - 1);
  const i1 = Math.min(last, point + 1);
  const dist = Math.hypot(
    (parent.position[i1 * 3] as number) - (parent.position[i0 * 3] as number),
    (parent.position[i1 * 3 + 1] as number) - (parent.position[i0 * 3 + 1] as number),
    (parent.position[i1 * 3 + 2] as number) - (parent.position[i0 * 3 + 2] as number),
  );
  const slope = dist > 1e-9 ? ((parent.radius[i1] as number) - (parent.radius[i0] as number)) / dist : 0;
  const sides = parent.attributes.get('radialSides')?.[point] ?? 0;
  return {
    axisPoint: [s.position[0], s.position[1], s.position[2]],
    tangent: [s.tangent[0], s.tangent[1], s.tangent[2]],
    normal: [s.normal[0], s.normal[1], s.normal[2]],
    binormal: [s.binormal[0], s.binormal[1], s.binormal[2]],
    radius: Math.max(1e-4, s.radius * sagScale(sides)),
    slope,
    azimuth: pl.placement.azimuthRad,
  };
}
