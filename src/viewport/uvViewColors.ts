/** Colour mapping of the Texel density and UV stretching view modes (K13). Pure: no three.js, no DOM. */
import { summarizeMetric, triangleUvMetrics, vertexUvMetrics, type UvMeshView, type VertexMetrics } from '@/geometry/uvMetrics';
import type { UvViewSettings } from '@/contracts/app';
import type { Summary } from '@/qa/stats';

export type { UvViewSettings };

export const DEFAULT_UV_VIEW: UvViewSettings = { targetDensity: 1024, textureSize: 1024, metricChecker: false };

/** Octaves around the target that map to the ends of the ramp (blue = 1/4 of the target, red = 4x). */
const DENSITY_OCTAVES = 2;
/** Anisotropy at which the stretch ramp is fully red. */
const STRETCH_RED = 4;

/** HSV with S = 0.85, V = 0.95 as linear-ish RGB 0..1 (the ramps only need to read well, not to be colour-managed). */
export function hueToRgb(hueDegrees: number): [number, number, number] {
  const h = (((hueDegrees % 360) + 360) % 360) / 60;
  const s = 0.85;
  const v = 0.95;
  const c = v * s;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = v - c;
  const sector: [number, number, number][] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]];
  const [r, g, b] = sector[Math.min(5, Math.floor(h))] as [number, number, number];
  return [r + m, g + m, b + m];
}

/** Heat map of a texel density against the target: blue (a quarter of it or less) - green (on target) - red (four times or more). */
export function densityColor(density: number, target: number): [number, number, number] {
  if (!(density > 0) || !(target > 0)) return hueToRgb(240);
  const t = Math.max(-1, Math.min(1, Math.log2(density / target) / DENSITY_OCTAVES));
  return hueToRgb(120 - 120 * t);
}

/** Green = isotropic (anisotropy 1) towards red = stretched or pinched (4 and more). */
export function stretchColor(anisotropy: number): [number, number, number] {
  const x = Number.isFinite(anisotropy) ? Math.max(0, Math.min(1, Math.log2(Math.max(1, anisotropy)) / Math.log2(STRETCH_RED))) : 1;
  return hueToRgb(120 - 120 * x);
}

export type UvColorMode = 'texelDensity' | 'uvStretch';

export interface UvColoring {
  /** RGB per vertex. */
  colors: Float32Array;
  /** Distribution of the plotted metric over the triangles (legend). */
  summary: Summary;
  vertex: VertexMetrics;
}

/** Per-vertex colours and the legend summary of a mesh in one of the two modes. */
export function uvViewColoring(mesh: UvMeshView, mode: UvColorMode, settings: UvViewSettings): UvColoring {
  const tri = triangleUvMetrics(mesh, { textureSize: settings.textureSize });
  const vertex = vertexUvMetrics(mesh, tri);
  const values = mode === 'texelDensity' ? vertex.density : vertex.anisotropy;
  const colors = new Float32Array(values.length * 3);
  for (let i = 0; i < values.length; i++) {
    const [r, g, b] = mode === 'texelDensity' ? densityColor(values[i] as number, settings.targetDensity) : stretchColor(values[i] as number);
    colors[i * 3] = r;
    colors[i * 3 + 1] = g;
    colors[i * 3 + 2] = b;
  }
  return { colors, summary: summarizeMetric(mode === 'texelDensity' ? tri.density : tri.anisotropy), vertex };
}

/** Checker UV in metres (one unit = 1 m of surface) from the per-vertex metres-per-UV-unit of the mesh. */
export function metricCheckerUv(mesh: UvMeshView, vertex: VertexMetrics): Float32Array {
  const n = vertex.metresU.length;
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    out[i * 2] = (mesh.uv0[i * 2] as number) * (vertex.metresU[i] as number);
    out[i * 2 + 1] = (mesh.uv0[i * 2 + 1] as number) * (vertex.metresV[i] as number);
  }
  return out;
}

/** Legend text of a mode: `min / median / max` with a unit. */
export function legendText(mode: UvColorMode, s: Summary, settings: UvViewSettings): string {
  if (s.count === 0) return 'no UV data';
  const f = (x: number): string => (mode === 'texelDensity' ? `${Math.round(x)}` : x.toFixed(2));
  const unit = mode === 'texelDensity' ? ' texels/m' : ' x anisotropy';
  const target = mode === 'texelDensity' ? ` · target ${Math.round(settings.targetDensity)}` : '';
  return `min ${f(s.min)} · median ${f(s.p50)} · max ${f(s.max)}${unit}${target}`;
}
