import type { MeshData } from '@/contracts/mesh';
import type { Skeleton } from '@/contracts/skeleton';
import { buildSkinBvh, createSkinProbe, type SkinBvh, type SkinProbe } from './skinProbe';

/**
 * The final mesh of a tube generator together with its lazily built BVH. It travels with the generator's output structure, so
 * every child that welds to this parent shares one BVH; the evaluation cache disposes it together with the node result.
 */
export class ParentSkin {
  private cached: SkinBvh | null | undefined;
  private cachedProbe: SkinProbe | null | undefined;
  private builds = 0;

  /**
   * @param mesh     the node's final mesh (all deformation applied)
   * @param skeleton the skeleton the mesh was built from (a skin is only valid for children of exactly this skeleton)
   * @param displaced true when the mesh carries a Displacement (noise, bark, material): attached details then follow the mesh
   *                  instead of the analytic tube (see `attachProbe`)
   */
  constructor(
    readonly mesh: MeshData,
    readonly skeleton: Skeleton,
    readonly displaced = false,
  ) {}

  /** The BVH of the mesh, built on first use; null when the mesh has no triangles. */
  bvh(): SkinBvh | null {
    if (this.cached === undefined) {
      this.cached = buildSkinBvh(this.mesh);
      this.builds += 1;
    }
    return this.cached;
  }

  /**
   * Mesh queries for Knot / Decal / Fin / Leaf attachment, sharing the BVH. Null when the parent is not displaced (the analytic
   * skin is exact there and keeps old projects identical) or has no triangles.
   */
  attachProbe(): SkinProbe | null {
    if (!this.displaced) return null;
    if (this.cachedProbe === undefined) {
      const bvh = this.bvh();
      this.cachedProbe = bvh ? createSkinProbe(bvh) : null;
    }
    return this.cachedProbe;
  }

  /** How many times the BVH was built (1 once any child used it, 0 when no child welded with ray casts). */
  get buildCount(): number {
    return this.builds;
  }

  /** Frees the BVH; a later `bvh()` call rebuilds it. */
  dispose(): void {
    this.cached = undefined;
    this.cachedProbe = undefined;
  }
}
