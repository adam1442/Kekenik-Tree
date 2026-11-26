import { BufferAttribute, BufferGeometry, DoubleSide, Ray, Vector3 } from 'three';
import { CENTER, MeshBVH, type HitPointInfo } from 'three-mesh-bvh';
import type { MeshData } from '@/contracts/mesh';
import { createPolylineHit, nearestOnPolyline } from './polyline';
import { writeUnit, type ParentSurface } from './surface';

/** The part of a mesh the ray cast surface needs. */
export type SkinMesh = Pick<MeshData, 'positions' | 'normals' | 'indices'>;

/** Triangle BVH of a parent's final mesh, shared by every child that welds to it. */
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

/** Counters of a ray cast surface: `fallbacks` is the number of queries that used the analytic tube (ray misses). */
export interface BvhSurfaceStats {
  queries: number;
  fallbacks: number;
}

/** A measured parent surface, with its query counters. */
export interface BvhParentSurface extends ParentSurface {
  readonly stats: BvhSurfaceStats;
}

export interface BvhSurfaceInput {
  skin: SkinBvh;
  /** Parent spine points (`count * 3`) and radii (`count`): the axis the rays start on, and the analytic fallback. */
  positions: ArrayLike<number>;
  radii: ArrayLike<number>;
  count: number;
  /** Point of the parent axis the child leaves from (the base of the child). */
  base: readonly [number, number, number];
  /** Local point index nearest to the attachment: only segments within `window` points of it are used (0 = all). */
  hint: number;
  window: number;
}

/** Rays shorter than this fraction of the spine radius hit internal geometry (an unwelded child inside the parent), not skin. */
const GHOST_FRACTION = 0.2;
/** Rays are cast this many spine radii far (an inside point needs the hit beyond it; displacement and buttresses may flare). */
const REACH_FACTOR = 6;
const AXIS_EPS = 1e-9;
/** Rays around the attachment that measure the parent radius, and how many of them must hit. */
const RADIUS_RAYS = 8;
const MIN_RADIUS_RAYS = 6;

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

/**
 * Parent surface measured on the parent's final mesh (after bumps, bark displacement, buttress and irregularity).
 *
 * `signedDistance` casts a ray from the parent axis (the nearest point of the spine) outward through the query point and takes
 * the nearest hit: the result is `|point - axis| - hit distance`, so its zero lies exactly on a triangle of the parent. The
 * hit must leave the mesh (a front face as seen from inside) and must not be internal geometry; otherwise, and when the ray
 * misses, that query falls back to the analytic tube of the spine (`stats.fallbacks`). `normal` interpolates the vertex
 * normals at the closest point of the mesh, `nearEnd` looks at the spine like `tubeSurface` does. The surface is
 * `measured`: squash and displacement are already part of the mesh.
 *
 * Returns null when the spine is degenerate.
 */
export function bvhSurface(input: BvhSurfaceInput): BvhParentSurface | null {
  const { skin, positions: P, radii: R, count } = input;
  if (count < 2) return null;
  const segs = count - 1;
  const lo = input.window > 0 ? Math.max(0, input.hint - input.window) : 0;
  const hi = input.window > 0 ? Math.min(segs, input.hint + input.window) : segs;
  const stats: BvhSurfaceStats = { queries: 0, fallbacks: 0 };
  const near = createPolylineHit();
  const at = createPolylineHit();
  if (!nearestOnPolyline(P, R, lo, hi, input.base[0], input.base[1], input.base[2], at)) return null;
  const axis: [number, number, number] = [at.tx, at.ty, at.tz];

  const ray = new Ray();
  const closest: HitPointInfo = { point: new Vector3(), distance: 0, faceIndex: -1 };
  const probe = new Vector3();
  const weights = new Float64Array(3);

  /** Distance from (ox, oy, oz) along the unit direction to the skin it leaves through; -1 when there is none. */
  const castSkin = (ox: number, oy: number, oz: number, ux: number, uy: number, uz: number, reference: number, reach: number): number => {
    ray.origin.set(ox, oy, oz);
    ray.direction.set(ux, uy, uz);
    const hit = skin.bvh.raycastFirst(ray, DoubleSide, 0, Math.max(REACH_FACTOR * reference, reach));
    if (!hit || !hit.face) return -1;
    const n = hit.face.normal;
    const leaving = n.x * ux + n.y * uy + n.z * uz > 0;
    return leaving && hit.distance >= GHOST_FRACTION * reference ? hit.distance : -1;
  };

  /** Mean distance to the skin of rays around the axis, perpendicular to it (the analytic radius when too few hit). */
  const measureRadius = (): number => {
    const hz = Math.abs(axis[2]) < 0.9;
    // First perpendicular: axis x (0, 0, 1) or axis x (1, 0, 0).
    let ux = hz ? axis[1] : 0;
    let uy = hz ? -axis[0] : axis[2];
    let uz = hz ? 0 : -axis[1];
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul;
    uy /= ul;
    uz /= ul;
    const vx = axis[1] * uz - axis[2] * uy;
    const vy = axis[2] * ux - axis[0] * uz;
    const vz = axis[0] * uy - axis[1] * ux;
    let sum = 0;
    let n = 0;
    for (let i = 0; i < RADIUS_RAYS; i++) {
      const a = (2 * Math.PI * i) / RADIUS_RAYS;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const d = castSkin(at.x, at.y, at.z, ux * c + vx * s, uy * c + vy * s, uz * c + vz * s, at.radius, 0);
      if (d > 0) {
        sum += d;
        n += 1;
      }
    }
    return n >= MIN_RADIUS_RAYS ? sum / n : at.radius;
  };

  const signedDistance = (x: number, y: number, z: number): number => {
    stats.queries += 1;
    if (!nearestOnPolyline(P, R, lo, hi, x, y, z, near)) return Infinity;
    const dx = x - near.x;
    const dy = y - near.y;
    const dz = z - near.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d < AXIS_EPS) return -near.radius;
    const t = castSkin(near.x, near.y, near.z, dx / d, dy / d, dz / d, near.radius, 1.5 * d);
    if (t < 0) {
      stats.fallbacks += 1;
      return d - near.radius;
    }
    return d - t;
  };

  return {
    radius: measureRadius(),
    axis,
    measured: true,
    stats,
    signedDistance,
    normal(x, y, z, out, offset) {
      probe.set(x, y, z);
      const hit = skin.bvh.closestPointToPoint(probe, closest);
      if (!hit) {
        writeUnit(out, offset, axis[0], axis[1], axis[2], axis[0], axis[1], axis[2]);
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
      writeUnit(out, offset, nx, ny, nz, axis[0], axis[1], axis[2]);
    },
    nearEnd(x, y, z) {
      if (!nearestOnPolyline(P, R, lo, hi, x, y, z, near)) return true;
      // On an end cap when the nearest axis point is the very end of the spine and the point lies beyond it.
      return (near.segment === 0 && near.raw < 0) || (near.segment === segs - 1 && near.raw > 1);
    },
  };
}
