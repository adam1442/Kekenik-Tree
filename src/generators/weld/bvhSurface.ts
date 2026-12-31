import type { ParentSurface } from './surface';
import { createPolylineHit, nearestOnPolyline } from './polyline';
import { createSkinProbe, type SkinBvh } from './skinProbe';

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

const AXIS_EPS = 1e-9;
/** Rays around the attachment that measure the parent radius, and how many of them must hit. */
const RADIUS_RAYS = 8;
const MIN_RADIUS_RAYS = 6;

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

  const probe = createSkinProbe(skin);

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
      const d = probe.cast(at.x, at.y, at.z, ux * c + vx * s, uy * c + vy * s, uz * c + vz * s, at.radius, 0);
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
    const t = probe.cast(near.x, near.y, near.z, dx / d, dy / d, dz / d, near.radius, 1.5 * d);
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
      probe.normalAt(x, y, z, out, offset, axis[0], axis[1], axis[2]);
    },
    nearEnd(x, y, z) {
      if (!nearestOnPolyline(P, R, lo, hi, x, y, z, near)) return true;
      // On an end cap when the nearest axis point is the very end of the spine and the point lies beyond it.
      return (near.segment === 0 && near.raw < 0) || (near.segment === segs - 1 && near.raw > 1);
    },
  };
}
