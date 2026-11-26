import { BufferAttribute, BufferGeometry, DoubleSide, Ray, Vector3 } from 'three';
import { CENTER, MeshBVH, type HitPointInfo } from 'three-mesh-bvh';
import type { MeshData } from '@/contracts/mesh';
import { writeUnit } from './surface';

/** The part of a mesh the ray cast surface needs. */
export type SkinMesh = Pick<MeshData, 'positions' | 'normals' | 'indices'>;

/** Triangle BVH of a parent's final mesh, shared by every child that welds or attaches to it. */
export interface SkinBvh {
  readonly bvh: MeshBVH;
  readonly positions: Float32Array;
  /** Vertex normals (one per position), or null when the mesh has none. */
  readonly normals: Float32Array | null;
  readonly indices: Uint32Array;
  readonly triangleCount: number;
}

/**
 * Builds the indexed BVH of a parent mesh (positions + triangle indices, no DOM, no GPU). The mesh arrays are shared, not
 * copied (`indirect` keeps the index buffer in order), so the mesh must not be edited while the BVH lives.
 * Returns null for a mesh without triangles.
 */
export function buildSkinBvh(mesh: SkinMesh): SkinBvh | null {
  const triangleCount = Math.floor(mesh.indices.length / 3);
  if (triangleCount === 0 || mesh.positions.length < 9) return null;
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
  geometry.setIndex(new BufferAttribute(mesh.indices, 1));
  const bvh = new MeshBVH(geometry, { strategy: CENTER, indirect: true });
  const normals = mesh.normals.length === mesh.positions.length ? mesh.normals : null;
  return { bvh, positions: mesh.positions, normals, indices: mesh.indices, triangleCount };
}

/** Rays shorter than this fraction of the reference radius hit internal geometry (an unwelded child inside the parent), not skin. */
const GHOST_FRACTION = 0.2;
/** Rays are cast this many reference radii far (an inside point needs the hit beyond it; displacement and buttresses may flare). */
const REACH_FACTOR = 6;

/** Skin queries on one BVH. A probe owns scratch objects, so it is not re-entrant; create one per solve. */
export interface SkinProbe {
  /**
   * Distance from (ox, oy, oz) along the unit direction (ux, uy, uz) to the skin the ray leaves the mesh through (a front face
   * as seen from inside, not internal geometry); -1 when there is none. `reference` is the analytic radius (sets the reach and
   * the internal-geometry threshold), `reach` raises the reach when the query point is farther out.
   */
  cast(ox: number, oy: number, oz: number, ux: number, uy: number, uz: number, reference: number, reach: number): number;
  /**
   * Unit normal of the skin at the point of the mesh closest to (x, y, z): the interpolated vertex normals, or the face normal
   * when the mesh has none. Written to `out[offset..offset + 2]`; (fx, fy, fz) is used when the normal is degenerate or there is no hit.
   */
  normalAt(x: number, y: number, z: number, out: Float32Array, offset: number, fx: number, fy: number, fz: number): void;
}

/** Barycentric weights of `p` in the triangle of vertices `a, b, c` of `pos`, written to `w`. */
function barycentric(pos: Float32Array, a: number, b: number, c: number, p: Vector3, w: Float64Array): void {
  const ax = pos[a * 3] as number;
  const ay = pos[a * 3 + 1] as number;
  const az = pos[a * 3 + 2] as number;
  const v0x = (pos[b * 3] as number) - ax;
  const v0y = (pos[b * 3 + 1] as number) - ay;
  const v0z = (pos[b * 3 + 2] as number) - az;
  const v1x = (pos[c * 3] as number) - ax;
  const v1y = (pos[c * 3 + 1] as number) - ay;
  const v1z = (pos[c * 3 + 2] as number) - az;
  const v2x = p.x - ax;
  const v2y = p.y - ay;
  const v2z = p.z - az;
  const d00 = v0x * v0x + v0y * v0y + v0z * v0z;
  const d01 = v0x * v1x + v0y * v1y + v0z * v1z;
  const d11 = v1x * v1x + v1y * v1y + v1z * v1z;
  const d20 = v2x * v0x + v2y * v0y + v2z * v0z;
  const d21 = v2x * v1x + v2y * v1y + v2z * v1z;
  const den = d00 * d11 - d01 * d01;
  if (!(Math.abs(den) > 1e-30)) {
    w[0] = 1;
    w[1] = 0;
    w[2] = 0;
    return;
  }
  const v = (d11 * d20 - d01 * d21) / den;
  const u = (d00 * d21 - d01 * d20) / den;
  w[0] = 1 - v - u;
  w[1] = v;
  w[2] = u;
}

/** Creates the ray cast / closest normal queries of a skin BVH (shared by the weld surface and the attach surface). */
export function createSkinProbe(skin: SkinBvh): SkinProbe {
  const ray = new Ray();
  const closest: HitPointInfo = { point: new Vector3(), distance: 0, faceIndex: -1 };
  const probe = new Vector3();
  const weights = new Float64Array(3);
  return {
    cast(ox, oy, oz, ux, uy, uz, reference, reach) {
      ray.origin.set(ox, oy, oz);
      ray.direction.set(ux, uy, uz);
      const hit = skin.bvh.raycastFirst(ray, DoubleSide, 0, Math.max(REACH_FACTOR * reference, reach));
      if (!hit || !hit.face) return -1;
      const n = hit.face.normal;
      const leaving = n.x * ux + n.y * uy + n.z * uz > 0;
      return leaving && hit.distance >= GHOST_FRACTION * reference ? hit.distance : -1;
    },
    normalAt(x, y, z, out, offset, fx, fy, fz) {
      probe.set(x, y, z);
      const hit = skin.bvh.closestPointToPoint(probe, closest);
      if (!hit) {
        writeUnit(out, offset, fx, fy, fz, fx, fy, fz);
        return;
      }
      const f = hit.faceIndex * 3;
      const a = skin.indices[f] as number;
      const b = skin.indices[f + 1] as number;
      const c = skin.indices[f + 2] as number;
      const pos = skin.positions;
      let nx: number;
      let ny: number;
      let nz: number;
      if (skin.normals) {
        barycentric(pos, a, b, c, hit.point, weights);
        const nm = skin.normals;
        const w0 = weights[0] as number;
        const w1 = weights[1] as number;
        const w2 = weights[2] as number;
        nx = (nm[a * 3] as number) * w0 + (nm[b * 3] as number) * w1 + (nm[c * 3] as number) * w2;
        ny = (nm[a * 3 + 1] as number) * w0 + (nm[b * 3 + 1] as number) * w1 + (nm[c * 3 + 1] as number) * w2;
        nz = (nm[a * 3 + 2] as number) * w0 + (nm[b * 3 + 2] as number) * w1 + (nm[c * 3 + 2] as number) * w2;
      } else {
        const ux = (pos[b * 3] as number) - (pos[a * 3] as number);
        const uy = (pos[b * 3 + 1] as number) - (pos[a * 3 + 1] as number);
        const uz = (pos[b * 3 + 2] as number) - (pos[a * 3 + 2] as number);
        const vx = (pos[c * 3] as number) - (pos[a * 3] as number);
        const vy = (pos[c * 3 + 1] as number) - (pos[a * 3 + 1] as number);
        const vz = (pos[c * 3 + 2] as number) - (pos[a * 3 + 2] as number);
        nx = uy * vz - uz * vy;
        ny = uz * vx - ux * vz;
        nz = ux * vy - uy * vx;
      }
      writeUnit(out, offset, nx, ny, nz, fx, fy, fz);
    },
  };
}
