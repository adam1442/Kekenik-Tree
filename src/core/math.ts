/** Small math helpers shared by all layers. */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const EPS = 1e-6;

export const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const invLerp = (a: number, b: number, v: number): number => (a === b ? 0 : (v - a) / (b - a));
export const remap = (v: number, a0: number, a1: number, b0: number, b1: number): number =>
  lerp(b0, b1, invLerp(a0, a1, v));
export const smoothstep = (a: number, b: number, v: number): number => {
  const t = clamp(invLerp(a, b, v), 0, 1);
  return t * t * (3 - 2 * t);
};
export const deg2rad = (d: number): number => (d * Math.PI) / 180;

/** Uniform Catmull-Rom spline value between `p1` and `p2` at fraction `f` (`p0` / `p3` are the neighbours). */
export const catmullRom = (p0: number, p1: number, p2: number, p3: number, f: number): number =>
  0.5 * (2 * p1 + (-p0 + p2) * f + (2 * p0 - 5 * p1 + 4 * p2 - p3) * f * f + (-p0 + 3 * p1 - 3 * p2 + p3) * f * f * f);
