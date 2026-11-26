import { createSimplex } from '@/core/noise';
import { buildDecalMesh } from '@/generators/decal';
import { buildFinMesh } from '@/generators/fin';
import { buildKnotMesh, type KnotFrame, type KnotShape, type KnotUv } from '@/generators/knot';
import type { SkinProbe } from '@/generators/weld';

const UV: KnotUv = { style: 'match-trunk', scale: 1, offsetU: 0, offsetV: 0, rect: null };
const NO_NOISE = { amount: 0, scale: 3 };

/** Placement frame on a straight vertical trunk of radius 0.25 with a slight taper (z = 2). */
export const SAMPLE_FRAME: KnotFrame = {
  axisPoint: [0, 0, 2],
  tangent: [0, 0, 1],
  normal: [0, -1, 0],
  binormal: [1, 0, 0],
  radius: 0.25,
  slope: -0.01,
  azimuth: 0.4,
};

const KNOT_SHAPE: KnotShape = {
  size: 0.06,
  offset: 0.02,
  rotation: 0.3,
  width: 1,
  lip: 0.01,
  outerShape: { amount: 0.2, scale: 4 },
  outerOffset: NO_NOISE,
  inner: { sizeFrac: 0.6, scale: 1, curvature: 0.5, overlap: 0, uv: UV, shape: NO_NOISE },
  core: { sizeFrac: 0.5, offset: -0.01, uv: UV, shape: NO_NOISE, offsetNoise: NO_NOISE },
};

/** One knot, one decal and one fin on `SAMPLE_FRAME`; `probe` null = the analytic parent. */
export function sampleDetails(probe: SkinProbe | null, frame: KnotFrame = SAMPLE_FRAME) {
  const knot = buildKnotMesh({
    frame,
    shape: KNOT_SHAPE,
    segments: { outer: 3, inner: 2, core: 2, slices: 12 },
    parentUv: { tiles: 3, uOffset: 0.2, twist: 0.1, v0: 1.5, vSlope: 2 },
    noise: createSimplex(7),
    noiseOffset: [1.5, -2.5],
    probe,
  });
  const decal = buildDecalMesh({ frame, width: 0.3, length: 0.4, rotation: 0.7, offset: 0.002, height: 0.05, heightAt: () => 0.5, cells: 12, fade: 0.25, probe });
  const fin = buildFinMesh({
    frame,
    width: 0.3,
    length: 0.3,
    style: 'perpendicular',
    startAngle: 1,
    roll: 0.2,
    flip: false,
    fold: 0.5,
    curl: 0.4,
    noise: { amount: 0.02, scale: 3, source: createSimplex(3), offset: [3, 4] },
    scale: [1, 1, 1],
    puffiness: 0.2,
    matchSurface: 0.3,
    segmentsWidth: 6,
    segmentsLength: 5,
    probe,
  });
  return { knot, decal, fin };
}

/** Every `step`-th value, rounded to 6 decimals (a compact fingerprint of a vertex array). */
export const fingerprint = (a: ArrayLike<number>, step: number): number[] => Array.from({ length: Math.ceil(a.length / step) }, (_, i) => Math.round((a[i * step] as number) * 1e6) / 1e6);
