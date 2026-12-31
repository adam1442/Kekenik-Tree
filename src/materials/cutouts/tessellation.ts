import type { CutoutMesh, CutoutTessellationSettings, TessellationMode } from '@/contracts/material';
import { triangulateCutout, type Point2 } from './triangulate';

/**
 * Non-destructive cutout tessellation (pure math).
 *
 * The authoritative geometry of a cutout is its outline plus `userPoints`. Tess. amount / Refine edges subdivide the
 * triangles of that base triangulation in place (SpeedTree: "intelligently subdivides the existing triangles") and the
 * result is fully reproducible from `userPoints` + `settings`, so lowering the amount returns to the previous mesh and
 * user points are never touched. Per style:
 *  - `Triangular`: every edge of the pass is split at its midpoint (1-to-4 subdivision of a triangle).
 *  - `Quad` (grid-aware): only the longest edge of each triangle is split, which turns right-triangle grids into finer
 *    grids instead of slivers.
 * Refine edges splits the outline (boundary) edges the same way, before the interior passes. A fractional pass splits
 * the longest share of the candidate edges, so the sliders are continuous and monotonic.
 */

/** Interior subdivision passes at Tess. amount = 1. */
export const MAX_TESS_PASSES = 3;
/** Boundary subdivision passes at Refine edges = 1. */
export const MAX_REFINE_PASSES = 3;
/** No further pass starts once the mesh has this many triangles. */
export const MAX_TESS_TRIANGLES = 20000;
/** Amounts at or below this value mean "off" (as before). */
const OFF = 0.01;

const EDGE_BASE = 4194304; // 2^22 vertices per mesh at most
const edgeKey = (a: number, b: number): number => (a < b ? a * EDGE_BASE + b : b * EDGE_BASE + a);
const edgeA = (k: number): number => Math.floor(k / EDGE_BASE);
const edgeB = (k: number): number => k - edgeA(k) * EDGE_BASE;

/** True when the style subdivides triangles (Convex Hull / None keep the base triangulation). */
export function styleTessellates(style: TessellationMode): boolean {
  return style === 'Triangular' || style === 'Quad';
}

/** Number of (fractional) interior and boundary passes requested by the settings. */
export function tessellationPasses(settings: Pick<CutoutTessellationSettings, 'tessAmount' | 'refineEdges'>): { interior: number; boundary: number } {
  const amount = Math.max(0, Math.min(1, settings.tessAmount));
  const refine = Math.max(0, Math.min(1, settings.refineEdges));
  return {
    interior: amount <= OFF ? 0 : amount * MAX_TESS_PASSES,
    boundary: refine <= OFF ? 0 : refine * MAX_REFINE_PASSES,
  };
}

interface MutableMesh {
  vertices: Point2[];
  indices: number[];
  /** Parents (mesh vertex indices) of every vertex added after the base triangulation. */
  parents: [number, number][];
}

function edgeCounts(indices: readonly number[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (let t = 0; t < indices.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const k = edgeKey(indices[t + e] as number, indices[t + ((e + 1) % 3)] as number);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  return counts;
}

function edgeLength(vertices: readonly Point2[], k: number): number {
  const a = vertices[edgeA(k)] as Point2;
  const b = vertices[edgeB(k)] as Point2;
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** Edges split by one pass: all / boundary / longest-of-triangle edges, the longest `fraction` of them. */
function chooseEdges(mesh: MutableMesh, style: TessellationMode, boundaryOnly: boolean, fraction: number): Set<number> {
  let candidates: number[];
  if (boundaryOnly) {
    candidates = [...edgeCounts(mesh.indices)].filter(([, n]) => n === 1).map(([k]) => k);
  } else if (style === 'Triangular') {
    candidates = [...edgeCounts(mesh.indices).keys()];
  } else {
    const longest = new Set<number>();
    for (let t = 0; t < mesh.indices.length; t += 3) {
      let best = -1;
      let bestLen = -1;
      for (let e = 0; e < 3; e++) {
        const k = edgeKey(mesh.indices[t + e] as number, mesh.indices[t + ((e + 1) % 3)] as number);
        const len = edgeLength(mesh.vertices, k);
        if (len > bestLen + 1e-12 || (Math.abs(len - bestLen) <= 1e-12 && k < best)) {
          best = k;
          bestLen = len;
        }
      }
      longest.add(best);
    }
    candidates = [...longest];
  }
  candidates.sort((x, y) => x - y);
  if (fraction < 1) {
    candidates.sort((x, y) => edgeLength(mesh.vertices, y) - edgeLength(mesh.vertices, x) || x - y);
    candidates = candidates.slice(0, Math.ceil(fraction * candidates.length));
  }
  return new Set(candidates);
}

/** Conforming edge-split: every triangle is cut by the number of its edges that are in `split` (0..3). */
function splitEdges(mesh: MutableMesh, split: ReadonlySet<number>): void {
  const mids = new Map<number, number>();
  for (const k of [...split].sort((x, y) => x - y)) {
    const a = edgeA(k);
    const b = edgeB(k);
    const pa = mesh.vertices[a] as Point2;
    const pb = mesh.vertices[b] as Point2;
    mids.set(k, mesh.vertices.length);
    mesh.vertices.push([(pa[0] + pb[0]) * 0.5, (pa[1] + pb[1]) * 0.5]);
    mesh.parents.push([a, b]);
  }
  const out: number[] = [];
  const dist = (i: number, j: number): number => {
    const p = mesh.vertices[i] as Point2;
    const q = mesh.vertices[j] as Point2;
    return Math.hypot(p[0] - q[0], p[1] - q[1]);
  };
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const v = [mesh.indices[t] as number, mesh.indices[t + 1] as number, mesh.indices[t + 2] as number];
    const m = [0, 1, 2].map((e) => mids.get(edgeKey(v[e] as number, v[(e + 1) % 3] as number)) ?? -1);
    const cuts = m.filter((x) => x >= 0).length;
    if (cuts === 0) {
      out.push(v[0] as number, v[1] as number, v[2] as number);
    } else if (cuts === 3) {
      const [a, b, c] = v as [number, number, number];
      const [m0, m1, m2] = m as [number, number, number];
      out.push(a, m0, m2, m0, b, m1, m2, m1, c, m0, m1, m2);
    } else if (cuts === 1) {
      const i = m.findIndex((x) => x >= 0);
      const p = v[i] as number;
      const q = v[(i + 1) % 3] as number;
      const r = v[(i + 2) % 3] as number;
      out.push(p, m[i] as number, r, m[i] as number, q, r);
    } else {
      const u = m.findIndex((x) => x < 0);
      const p = v[u] as number;
      const q = v[(u + 1) % 3] as number;
      const apex = v[(u + 2) % 3] as number;
      const mA = m[(u + 1) % 3] as number; // on q - apex
      const mB = m[(u + 2) % 3] as number; // on apex - p
      out.push(mA, apex, mB);
      if (dist(p, mA) <= dist(q, mB)) out.push(p, q, mA, p, mA, mB);
      else out.push(p, q, mB, q, mA, mB);
    }
  }
  mesh.indices = out;
}

function runPasses(mesh: MutableMesh, total: number, style: TessellationMode, boundaryOnly: boolean): void {
  for (let pass = 0; pass < Math.ceil(total - 1e-9); pass++) {
    if (mesh.indices.length / 3 >= MAX_TESS_TRIANGLES) return;
    const edges = chooseEdges(mesh, style, boundaryOnly, Math.min(1, total - pass));
    if (edges.size > 0) splitEdges(mesh, edges);
  }
}

/** Result of `deriveCutoutMesh`. */
export interface DerivedCutoutMesh {
  /** Triangulated vertices (outline, accepted user points, tessellation vertices). */
  vertices: Point2[];
  indices: number[];
  /** `[...userPoints, ...tessellation vertices]`: the new `interiorPoints`. */
  interior: Point2[];
  /** Number of tessellation vertices (the tail of `interior`). */
  tessCount: number;
  /** Per tessellation vertex: its two parents as indices into the paint layout `[outline, interior]`. */
  parents: [number, number][];
}

/**
 * Triangulate outline + user points and subdivide the triangles according to Tess. amount / Refine edges / style.
 * Pure and deterministic: the same inputs always give the same mesh.
 */
export function deriveCutoutMesh(cutout: Pick<CutoutMesh, 'outline' | 'userPoints' | 'settings'>): DerivedCutoutMesh {
  const style = cutout.settings.tessellation;
  const base = triangulateCutout(cutout.outline, cutout.userPoints, style);
  const user = cutout.userPoints.map((p): Point2 => [p[0], p[1]]);
  const passes = tessellationPasses(cutout.settings);
  const baseCount = base.vertices.length;
  const active = styleTessellates(style) && base.indices.length >= 3 && (passes.interior > 0 || passes.boundary > 0);
  if (!active) return { vertices: base.vertices, indices: base.indices, interior: user, tessCount: 0, parents: [] };

  // Mesh vertex -> paint layout index (rejected user points are not mesh vertices).
  const outlineCount = cutout.outline.length;
  const layout: number[] = [];
  for (let i = 0; i < outlineCount; i++) layout.push(i);
  let j = outlineCount;
  for (let k = 0; k < user.length && j < baseCount; k++) {
    const p = base.vertices[j] as Point2;
    const q = user[k] as Point2;
    if (p[0] === q[0] && p[1] === q[1]) layout[j++] = outlineCount + k;
  }
  const tessStart = outlineCount + user.length;
  const toLayout = (i: number): number => (i < baseCount ? (layout[i] as number) : tessStart + (i - baseCount));

  const mesh: MutableMesh = { vertices: base.vertices, indices: base.indices, parents: [] };
  runPasses(mesh, passes.boundary, style, true);
  runPasses(mesh, passes.interior, style, false);
  const tess = mesh.vertices.slice(baseCount).map((p): Point2 => [p[0], p[1]]);
  return {
    vertices: mesh.vertices,
    indices: mesh.indices,
    interior: [...user, ...tess],
    tessCount: tess.length,
    parents: mesh.parents.map(([a, b]): [number, number] => [toLayout(a), toLayout(b)]),
  };
}

/** Paint of the derived (tessellation) vertices of a cutout, captured before they are rebuilt. */
export interface TessPaintSnapshot {
  points: Point2[];
  mask: number[];
  color: number[];
  section: number[];
}

/** Capture position + paint of the current derived vertices (tail of `interiorPoints`). */
export function snapshotTessPaint(cutout: CutoutMesh): TessPaintSnapshot {
  const count = Math.min(cutout.tessellation?.derivedCount ?? 0, cutout.interiorPoints.length);
  const first = cutout.outline.length + cutout.userPoints.length;
  const snap: TessPaintSnapshot = { points: [], mask: [], color: [], section: [] };
  const p = cutout.paint;
  for (let t = 0; t < count; t++) {
    const pt = cutout.interiorPoints[cutout.interiorPoints.length - count + t] as Point2;
    const i = first + t;
    snap.points.push([pt[0], pt[1]]);
    snap.mask.push(p.vertexMask[i] ?? 1);
    snap.section.push(p.vertexSection[i] ?? 1);
    for (let c = 0; c < 4; c++) snap.color.push(p.vertexColor[i * 4 + c] ?? 1);
  }
  return snap;
}

const posKey = (p: Point2): string => `${Math.round(p[0] * 1e8)},${Math.round(p[1] * 1e8)}`;

/**
 * Rewrite the paint of the derived vertices: a vertex that existed before keeps its paint (matched by position), a new
 * vertex gets the average of its two parents (mask / colour interpolated, section taken from the first parent).
 * Paint of the outline and user points is untouched (padded with defaults when missing).
 */
export function applyTessPaint(cutout: CutoutMesh, derived: DerivedCutoutMesh, before: TessPaintSnapshot): void {
  const p = cutout.paint;
  const base = cutout.outline.length + cutout.userPoints.length;
  while (p.vertexMask.length < base) p.vertexMask.push(1);
  while (p.vertexSection.length < base) p.vertexSection.push(1);
  while (p.vertexColor.length < base * 4) p.vertexColor.push(1, 1, 1, 1);
  p.vertexMask.length = base;
  p.vertexSection.length = base;
  p.vertexColor.length = base * 4;
  if (derived.tessCount === 0) return;

  const known = new Map<string, number>();
  before.points.forEach((pt, i) => known.set(posKey(pt), i));
  for (let t = 0; t < derived.tessCount; t++) {
    const pt = derived.interior[cutout.userPoints.length + t] as Point2;
    const old = known.get(posKey(pt));
    if (old !== undefined) {
      p.vertexMask.push(before.mask[old] as number);
      p.vertexSection.push(before.section[old] as number);
      for (let c = 0; c < 4; c++) p.vertexColor.push(before.color[old * 4 + c] as number);
      continue;
    }
    const [a, b] = derived.parents[t] as [number, number];
    p.vertexMask.push(((p.vertexMask[a] ?? 1) + (p.vertexMask[b] ?? 1)) * 0.5);
    p.vertexSection.push(p.vertexSection[a] ?? 1);
    for (let c = 0; c < 4; c++) p.vertexColor.push(((p.vertexColor[a * 4 + c] ?? 1) + (p.vertexColor[b * 4 + c] ?? 1)) * 0.5);
  }
}

const finite2 = (p: unknown): p is Point2 => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);

/**
 * Migration of cutouts saved before `userPoints` existed: their stored `interiorPoints` become the user points (they
 * are exactly what the old generator baked in) and the tessellation settings are reset to 0, so the mesh is unchanged
 * and later tessellation subdivides it. Idempotent, never throws.
 */
export function migrateCutoutTessellation(cutout: CutoutMesh): void {
  if (Array.isArray(cutout.userPoints)) {
    cutout.tessellation ??= { amount: 0, refine: 0, style: cutout.settings?.tessellation ?? 'Triangular', derivedCount: 0 };
    return;
  }
  const interior = (Array.isArray(cutout.interiorPoints) ? cutout.interiorPoints : []).filter(finite2).map((p): Point2 => [p[0], p[1]]);
  cutout.userPoints = interior;
  cutout.interiorPoints = interior.map((p): Point2 => [p[0], p[1]]);
  if (cutout.settings) {
    cutout.settings.tessAmount = 0;
    cutout.settings.refineEdges = 0;
  }
  cutout.tessellation = { amount: 0, refine: 0, style: cutout.settings?.tessellation ?? 'Triangular', derivedCount: 0 };
}

/** True when the cutout holds points the user placed (what the Generate button would replace). */
export function hasUserEdits(cutout: Pick<CutoutMesh, 'userPoints'>): boolean {
  return cutout.userPoints.length > 0;
}
