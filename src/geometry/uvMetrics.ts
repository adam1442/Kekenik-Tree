/**
 * UV quality metrics (K13): texel density and stretch of any triangle mesh, per triangle and per vertex.
 *
 * Every triangle defines an affine map UV -> world with the Jacobian `[Su Sv]` (metres per unit of U / V). From it:
 *  - texel density (texels per metre) = `textureSize x sqrt(uvArea / worldArea)`, and separately in U and V as
 *    `textureSize / |Su|`, `textureSize / |Sv|`;
 *  - the singular values of the Jacobian give the anisotropy `sigmaMax / sigmaMin` (1 = conformal and uniform, large =
 *    stretched or pinched) and Sander's L2 stretch `sqrt((G1^2 + G2^2) / 2)` of the inverse map (G = 1 / sigma, texels per metre).
 *
 * With `wrapU` a triangle edge whose U jump is larger than half a tile is unwrapped by whole tiles (meshes whose U wraps
 * inside a triangle); without it the UV values are taken as they are, which is right for the seam-doubled tube meshes.
 */
import { summarize as summarizeValues, type Summary } from '@/qa/stats';

/** The three arrays every mesh of the project has (`MeshData` and three.js attributes both qualify). */
export interface UvMeshView {
  positions: ArrayLike<number>;
  uv0: ArrayLike<number>;
  indices: ArrayLike<number>;
}

export interface UvMetricOptions {
  /** Size of the texture in texels along one edge (default 1024). */
  textureSize?: number;
  /**
   * Unwrap U jumps of more than half a tile per triangle edge (default false). Only for meshes whose U wraps by whole
   * tiles inside a triangle; exact while no triangle spans more than half a tile. Tube meshes double the seam vertices
   * instead (and may use many tiles per ring), so they need it off.
   */
  wrapU?: boolean;
}

/** Anisotropy reported for a triangle that has area in the world but none in UV (a pinched pole). */
export const MAX_ANISOTROPY = 1000;

/** Per-triangle values; `NaN` marks a triangle without world area (skipped by the summaries). */
export interface TriangleMetrics {
  /** Texels per metre from the area ratio (0 for a pinched triangle). */
  density: Float32Array;
  densityU: Float32Array;
  densityV: Float32Array;
  /** `sigmaMax / sigmaMin`, 1..`MAX_ANISOTROPY`. */
  anisotropy: Float32Array;
  /** Sander's L2 stretch in texels per metre. */
  l2: Float32Array;
  /** Metres along the surface per unit of U / V (the lengths of the Jacobian columns). */
  metresU: Float32Array;
  metresV: Float32Array;
  /** World area in square metres (weight of the vertex averages). */
  area: Float32Array;
}

export interface VertexMetrics {
  density: Float32Array;
  anisotropy: Float32Array;
  l2: Float32Array;
  metresU: Float32Array;
  metresV: Float32Array;
}

export interface UvSummary {
  density: Summary;
  densityU: Summary;
  densityV: Summary;
  anisotropy: Summary;
  l2: Summary;
}

const DEGENERATE = 1e-14;

/** Unwraps a U difference to the nearest representative when it is larger than half a tile. */
const unwrap = (d: number, wrap: boolean): number => (wrap && Math.abs(d) > 0.5 ? d - Math.round(d) : d);

/** Texel density and stretch of every triangle. */
export function triangleUvMetrics(mesh: UvMeshView, options: UvMetricOptions = {}): TriangleMetrics {
  const size = options.textureSize ?? 1024;
  const wrap = options.wrapU ?? false;
  const { positions: p, uv0: uv, indices: ix } = mesh;
  const n = Math.floor(ix.length / 3);
  const out: TriangleMetrics = {
    density: new Float32Array(n),
    densityU: new Float32Array(n),
    densityV: new Float32Array(n),
    anisotropy: new Float32Array(n),
    l2: new Float32Array(n),
    metresU: new Float32Array(n),
    metresV: new Float32Array(n),
    area: new Float32Array(n),
  };
  for (let t = 0; t < n; t++) {
    const a = (ix[t * 3] as number) * 3;
    const b = (ix[t * 3 + 1] as number) * 3;
    const c = (ix[t * 3 + 2] as number) * 3;
    const e1x = (p[b] as number) - (p[a] as number);
    const e1y = (p[b + 1] as number) - (p[a + 1] as number);
    const e1z = (p[b + 2] as number) - (p[a + 2] as number);
    const e2x = (p[c] as number) - (p[a] as number);
    const e2y = (p[c + 1] as number) - (p[a + 1] as number);
    const e2z = (p[c + 2] as number) - (p[a + 2] as number);
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const worldArea = 0.5 * Math.hypot(nx, ny, nz);
    out.area[t] = worldArea;
    if (worldArea < 1e-12) {
      out.density[t] = out.densityU[t] = out.densityV[t] = out.anisotropy[t] = out.l2[t] = out.metresU[t] = out.metresV[t] = Number.NaN;
      continue;
    }
    const ua = (ix[t * 3] as number) * 2;
    const ub = (ix[t * 3 + 1] as number) * 2;
    const uc = (ix[t * 3 + 2] as number) * 2;
    const du1 = unwrap((uv[ub] as number) - (uv[ua] as number), wrap);
    const dv1 = (uv[ub + 1] as number) - (uv[ua + 1] as number);
    const du2 = unwrap((uv[uc] as number) - (uv[ua] as number), wrap);
    const dv2 = (uv[uc + 1] as number) - (uv[ua + 1] as number);
    const det = du1 * dv2 - du2 * dv1;
    const uvArea = 0.5 * Math.abs(det);
    out.density[t] = size * Math.sqrt(uvArea / worldArea);
    if (Math.abs(det) < DEGENERATE) {
      out.densityU[t] = out.densityV[t] = 0;
      out.anisotropy[t] = MAX_ANISOTROPY;
      out.l2[t] = Number.POSITIVE_INFINITY;
      out.metresU[t] = out.metresV[t] = Number.NaN;
      continue;
    }
    // Metres per unit U / V: the columns of the Jacobian.
    const sux = (e1x * dv2 - e2x * dv1) / det;
    const suy = (e1y * dv2 - e2y * dv1) / det;
    const suz = (e1z * dv2 - e2z * dv1) / det;
    const svx = (e2x * du1 - e1x * du2) / det;
    const svy = (e2y * du1 - e1y * du2) / det;
    const svz = (e2z * du1 - e1z * du2) / det;
    const g11 = sux * sux + suy * suy + suz * suz;
    const g22 = svx * svx + svy * svy + svz * svz;
    const g12 = sux * svx + suy * svy + suz * svz;
    const root = Math.sqrt((g11 - g22) * (g11 - g22) + 4 * g12 * g12);
    const lMax = 0.5 * (g11 + g22 + root);
    const lMin = Math.max(1e-30, 0.5 * (g11 + g22 - root));
    out.metresU[t] = Math.sqrt(g11);
    out.metresV[t] = Math.sqrt(g22);
    out.densityU[t] = size / Math.max(1e-9, Math.sqrt(g11));
    out.densityV[t] = size / Math.max(1e-9, Math.sqrt(g22));
    out.anisotropy[t] = Math.min(MAX_ANISOTROPY, Math.sqrt(lMax / lMin));
    out.l2[t] = size * Math.sqrt(0.5 * (1 / lMax + 1 / lMin));
  }
  return out;
}

/** Area-weighted average of the triangle values around every vertex (vertices without a valid triangle get 0 / 1 / 0). */
export function vertexUvMetrics(mesh: UvMeshView, tri: TriangleMetrics): VertexMetrics {
  const vertexCount = Math.floor(mesh.positions.length / 3);
  const out: VertexMetrics = { density: new Float32Array(vertexCount), anisotropy: new Float32Array(vertexCount), l2: new Float32Array(vertexCount), metresU: new Float32Array(vertexCount), metresV: new Float32Array(vertexCount) };
  const weight = new Float32Array(vertexCount);
  for (let t = 0; t < tri.area.length; t++) {
    const area = tri.area[t] as number;
    const l2 = tri.l2[t] as number;
    if (Number.isNaN(l2)) continue;
    const l2Capped = Number.isFinite(l2) ? l2 : 0;
    for (let k = 0; k < 3; k++) {
      const v = mesh.indices[t * 3 + k] as number;
      out.density[v] = (out.density[v] as number) + area * (tri.density[t] as number);
      out.anisotropy[v] = (out.anisotropy[v] as number) + area * (tri.anisotropy[t] as number);
      out.l2[v] = (out.l2[v] as number) + area * l2Capped;
      const mu = tri.metresU[t] as number;
      const mv = tri.metresV[t] as number;
      if (Number.isFinite(mu)) out.metresU[v] = (out.metresU[v] as number) + area * mu;
      if (Number.isFinite(mv)) out.metresV[v] = (out.metresV[v] as number) + area * mv;
      weight[v] = (weight[v] as number) + area;
    }
  }
  for (let v = 0; v < vertexCount; v++) {
    const w = weight[v] as number;
    if (w <= 0) {
      out.anisotropy[v] = 1;
      continue;
    }
    out.density[v] = (out.density[v] as number) / w;
    out.anisotropy[v] = (out.anisotropy[v] as number) / w;
    out.l2[v] = (out.l2[v] as number) / w;
    out.metresU[v] = (out.metresU[v] as number) / w;
    out.metresV[v] = (out.metresV[v] as number) / w;
  }
  return out;
}

/** Min / median / max / mean / p95 of the valid (finite) values of a metric. */
export function summarizeMetric(values: ArrayLike<number>): Summary {
  const kept: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as number;
    if (Number.isFinite(v)) kept.push(v);
  }
  return summarizeValues(kept);
}

/** Summary of every triangle metric of a mesh. */
export function summarizeUv(mesh: UvMeshView, options: UvMetricOptions = {}): UvSummary {
  const tri = triangleUvMetrics(mesh, options);
  return {
    density: summarizeMetric(tri.density),
    densityU: summarizeMetric(tri.densityU),
    densityV: summarizeMetric(tri.densityV),
    anisotropy: summarizeMetric(tri.anisotropy),
    l2: summarizeMetric(tri.l2),
  };
}
