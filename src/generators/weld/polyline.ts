/** Nearest point of a polyline (a parent spine with per-point radii) to a query point. */
export interface PolylineHit {
  /** Segment index (`k` = between points `k` and `k + 1`). */
  segment: number;
  /** Unclamped parameter along the segment (< 0 before its start, > 1 beyond its end). */
  raw: number;
  /** Nearest point on the polyline (the parameter clamped to 0..1). */
  x: number;
  y: number;
  z: number;
  /** Distance from the query point to that nearest point. */
  dist: number;
  /** Spine radius interpolated at the nearest point. */
  radius: number;
  /** Unit tangent of the segment. */
  tx: number;
  ty: number;
  tz: number;
}

/** A zeroed result object to hand to {@link nearestOnPolyline} (reusable, so hot loops do not allocate). */
export function createPolylineHit(): PolylineHit {
  return { segment: -1, raw: 0, x: 0, y: 0, z: 0, dist: Infinity, radius: 0, tx: 0, ty: 0, tz: 1 };
}

const EPS = 1e-12;

/**
 * Finds the polyline point nearest to (x, y, z) among the segments `lo .. hi - 1` and writes it to `out`.
 * Returns false (and leaves `out` untouched) when the range holds no usable segment.
 */
export function nearestOnPolyline(
  positions: ArrayLike<number>,
  radii: ArrayLike<number>,
  lo: number,
  hi: number,
  x: number,
  y: number,
  z: number,
  out: PolylineHit,
): boolean {
  let bestD = Infinity;
  let found = false;
  for (let k = lo; k < hi; k++) {
    const ax = positions[k * 3] as number;
    const ay = positions[k * 3 + 1] as number;
    const az = positions[k * 3 + 2] as number;
    const dx = (positions[(k + 1) * 3] as number) - ax;
    const dy = (positions[(k + 1) * 3 + 1] as number) - ay;
    const dz = (positions[(k + 1) * 3 + 2] as number) - az;
    const l2 = dx * dx + dy * dy + dz * dz;
    if (!(l2 > EPS)) continue;
    const raw = ((x - ax) * dx + (y - ay) * dy + (z - az) * dz) / l2;
    const t = raw < 0 ? 0 : raw > 1 ? 1 : raw;
    const px = ax + dx * t;
    const py = ay + dy * t;
    const pz = az + dz * t;
    const d = Math.hypot(x - px, y - py, z - pz);
    if (d >= bestD) continue;
    bestD = d;
    found = true;
    const l = Math.sqrt(l2);
    out.segment = k;
    out.raw = raw;
    out.x = px;
    out.y = py;
    out.z = pz;
    out.dist = d;
    out.radius = (radii[k] as number) * (1 - t) + (radii[k + 1] as number) * t;
    out.tx = dx / l;
    out.ty = dy / l;
    out.tz = dz / l;
  }
  return found;
}
