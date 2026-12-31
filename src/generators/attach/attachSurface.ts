import { clamp } from '@/core/math';
import type { KnotFrame } from '@/generators/knot/types';
import type { SkinProbe } from '@/generators/weld/skinProbe';
import { cross, norm, orthogonalize, type V3 } from '@/geometry/math3';

/**
 * Attach surface: the one place where Knot, Decal, Fin and Leaf find the skin of their parent.
 *
 * The parent's final mesh (displacement, bark, bumps and squash included) is queried through a `SkinProbe` (the K01 BVH, see
 * `generators/weld/skinProbe.ts`). Without a probe the parent is the analytic tube / cone of its spine, which is exact for an
 * undisplaced parent, so results do not change unless the parent really has a displaced mesh.
 */

/** Radius below which an analytic skin counts as missing (a hair-thin parent has nothing to attach to). */
export const ATTACH_MIN_RADIUS = 0.0015;
/** Largest angle (around the parent) a patch may span on either side of its centre. */
const MAX_WRAP = Math.PI * 0.95;
/** A hit normal turned away from the ray by more than this (cosine) is a degenerate mesh normal: the ray direction replaces it. */
const MIN_NORMAL_ALIGNMENT = 0.05;

/** A ray from the parent axis through the skin. */
export interface AttachRay {
  /** Point on the parent axis the ray starts from. */
  origin: V3;
  /** Outward direction (need not be unit or perpendicular to the axis; it is made so). */
  direction: V3;
  /** Parent axis direction at the origin (towards the tip). */
  axis: V3;
  /** Analytic radius of the parent at the origin: ray reach, internal-geometry guard and the fallback skin. */
  radius: number;
}

/** A point of the parent skin with its frame. */
export interface AttachSample {
  position: V3;
  /** Unit outward normal (interpolated vertex normals of the mesh, or the radial direction of the analytic skin). */
  normal: V3;
  /** Unit tangent along the parent axis, perpendicular to `normal`. */
  tangent: V3;
  /** `normal x tangent`: runs around the parent. */
  bitangent: V3;
  /** Distance from the axis to the skin along the ray (the local radius of the final surface). */
  localRadius: number;
  /** True when the point was measured on the mesh; false for the analytic fallback. */
  onMesh: boolean;
}

const scratch = new Float32Array(3);

/**
 * Projects the skin along a ray from the parent axis. With a probe the nearest outward-facing mesh hit is used; when the ray
 * misses (or there is no probe) the analytic skin at `ray.radius` is returned, or null when that radius is below `ATTACH_MIN_RADIUS`.
 *
 * @param probe the parent's mesh queries (`createSkinProbe(buildSkinBvh(mesh))`), or null for the analytic parent
 */
export function projectToSkin(probe: SkinProbe | null, ray: AttachRay): AttachSample | null {
  const axis = norm(ray.axis, [0, 0, 1]);
  const dir = orthogonalize(ray.direction, axis);
  const [ox, oy, oz] = ray.origin;
  const hit = probe ? probe.cast(ox, oy, oz, dir[0], dir[1], dir[2], ray.radius, 0) : -1;
  let radius = ray.radius;
  let normal = dir;
  if (hit >= 0) {
    radius = hit;
    const x = ox + dir[0] * hit;
    const y = oy + dir[1] * hit;
    const z = oz + dir[2] * hit;
    probe?.normalAt(x, y, z, scratch, 0, dir[0], dir[1], dir[2]);
    const n: V3 = [scratch[0] as number, scratch[1] as number, scratch[2] as number];
    if (n[0] * dir[0] + n[1] * dir[1] + n[2] * dir[2] > MIN_NORMAL_ALIGNMENT) normal = n;
  } else if (!(radius >= ATTACH_MIN_RADIUS)) return null;
  const tangent = orthogonalize(axis, normal);
  return {
    position: [ox + dir[0] * radius, oy + dir[1] * radius, oz + dir[2] * radius],
    normal,
    tangent,
    bitangent: cross(normal, tangent),
    localRadius: radius,
    onMesh: hit >= 0,
  };
}

/**
 * Point, normal, tangent frame and local radius of the parent skin at a placement: the ray leaves the parent axis at the frame's
 * axis point towards `azimuth` (radians from `frame.normal` to `frame.binormal`).
 */
export function sampleAttach(probe: SkinProbe | null, frame: KnotFrame, azimuth: number): AttachSample | null {
  const c = Math.cos(azimuth);
  const s = Math.sin(azimuth);
  const direction: V3 = [
    frame.normal[0] * c + frame.binormal[0] * s,
    frame.normal[1] * c + frame.binormal[1] * s,
    frame.normal[2] * c + frame.binormal[2] * s,
  ];
  return projectToSkin(probe, {
    origin: [frame.axisPoint[0], frame.axisPoint[1], frame.axisPoint[2]],
    direction: norm(direction),
    axis: [frame.tangent[0], frame.tangent[1], frame.tangent[2]],
    radius: frame.radius,
  });
}

/** The parent skin as a parametric map around a placement. */
export interface Surface {
  /**
   * Writes the skin point (x across, y along the parent, in metres from the placement) lifted by `h` along the skin normal:
   * `out = [px, py, pz, nx, ny, nz, angle around the parent]`.
   */
  at(x: number, y: number, h: number, out: Float64Array): void;
}

/**
 * Parametric skin around a placement frame. Plane point (x, y) maps to the analytic cone of the frame (radius and taper at the
 * placement); with a probe each point is then moved along its radial ray onto the parent's final mesh, so patches hug bumps and
 * bark displacement, `h = 0` lies on the mesh and `h` lifts along the interpolated mesh normal. A ray that misses the mesh falls
 * back to the cone for that point.
 */
export function attachSurface(f: KnotFrame, probe: SkinProbe | null): Surface {
  const [ax, ay, az] = f.axisPoint;
  const [tx, ty, tz] = f.tangent;
  const [nx, ny, nz] = f.normal;
  const [bx, by, bz] = f.binormal;
  // The two lifts of one decal vertex (h = 0 and h = offset) share a ray: the last hit is kept.
  let lastX = NaN;
  let lastY = NaN;
  let lastHit = -1;
  const lastNormal = new Float32Array(3);
  return {
    at(x, y, h, out) {
      const rad = Math.max(1e-5, f.radius + f.slope * y);
      const ang = f.azimuth + clamp(x / rad, -MAX_WRAP, MAX_WRAP);
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const dx = nx * c + bx * s;
      const dy = ny * c + by * s;
      const dz = nz * c + bz * s;
      const px = ax + tx * y;
      const py = ay + ty * y;
      const pz = az + tz * y;
      let sx = dx - f.slope * tx;
      let sy = dy - f.slope * ty;
      let sz = dz - f.slope * tz;
      let r = rad;
      if (probe) {
        if (x !== lastX || y !== lastY) {
          lastX = x;
          lastY = y;
          lastHit = probe.cast(px, py, pz, dx, dy, dz, rad, 0);
          if (lastHit >= 0) probe.normalAt(px + dx * lastHit, py + dy * lastHit, pz + dz * lastHit, lastNormal, 0, sx, sy, sz);
        }
        if (lastHit >= 0) {
          r = lastHit;
          const mx = lastNormal[0] as number;
          const my = lastNormal[1] as number;
          const mz = lastNormal[2] as number;
          if (mx * dx + my * dy + mz * dz > MIN_NORMAL_ALIGNMENT) {
            sx = mx;
            sy = my;
            sz = mz;
          }
        }
      }
      const l = Math.hypot(sx, sy, sz) || 1;
      sx /= l;
      sy /= l;
      sz /= l;
      out[0] = px + dx * r + sx * h;
      out[1] = py + dy * r + sy * h;
      out[2] = pz + dz * r + sz * h;
      out[3] = sx;
      out[4] = sy;
      out[5] = sz;
      out[6] = ang;
    },
  };
}
