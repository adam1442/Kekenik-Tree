import { describe, expect, it } from 'vitest';
import type { CutoutMesh, TessellationMode } from '@/contracts/material';
import {
  addUserPoint,
  applyTessellationSettings,
  buildCutoutGeometry,
  createDefaultCutoutMesh,
  createReferenceClusterCutout,
  hasUserEdits,
  lodCounts,
  migrateCutoutTessellation,
  rebuildCutoutLods,
  removeUserPoint,
  replaceUserPoints,
  resetAnchors,
  signedPolygonArea,
  type Point2,
} from '@/materials/cutouts';

const tessellate = (c: CutoutMesh, amount: number, refine = 0, style: TessellationMode = 'Triangular'): void => {
  c.settings.tessAmount = amount;
  c.settings.refineEdges = refine;
  c.settings.tessellation = style;
  applyTessellationSettings(c);
};

const triCount = (c: CutoutMesh): number => c.indices.length / 3;

/** Vertices of the high LOD as Point2[]. */
const highVerts = (c: CutoutMesh): Point2[] => {
  const v = c.lods.high.vertices;
  const out: Point2[] = [];
  for (let i = 0; i < v.length; i += 2) out.push([v[i] as number, v[i + 1] as number]);
  return out;
};

const meshArea = (c: CutoutMesh): number => {
  const v = highVerts(c);
  let a = 0;
  for (let t = 0; t < c.indices.length; t += 3) {
    const p = v[c.indices[t] as number] as Point2;
    const q = v[c.indices[t + 1] as number] as Point2;
    const r = v[c.indices[t + 2] as number] as Point2;
    a += 0.5 * ((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1]));
  }
  return a;
};

const colorAt = (c: CutoutMesh, uv: Point2): number[] => {
  const all: Point2[] = [...c.outline, ...c.interiorPoints];
  const i = all.findIndex((p) => Math.abs(p[0] - uv[0]) < 1e-9 && Math.abs(p[1] - uv[1]) < 1e-9);
  expect(i).toBeGreaterThanOrEqual(0);
  return c.paint.vertexColor.slice(i * 4, i * 4 + 4);
};

describe('K10 - no default anchors', () => {
  it('new cutouts start with an empty anchors list', () => {
    expect(createDefaultCutoutMesh('a', 'A').anchors).toEqual([]);
    expect(createReferenceClusterCutout('b', 'B').anchors).toEqual([]);
  });

  it('Reset anchors goes back to none', () => {
    const c = createReferenceClusterCutout('b', 'B');
    c.anchors.push({ id: 'x', uv: [0.4, 0.4], handleUv: [0.4, 0.5] });
    resetAnchors(c);
    expect(c.anchors).toEqual([]);
  });

  it('a cutout without anchors still builds geometry (children fall back to the pivot)', () => {
    const c = createReferenceClusterCutout('b', 'B');
    const mesh = buildCutoutGeometry(c, 'high', { width: 0.3, length: 0.5 });
    expect(mesh.indices.length).toBeGreaterThanOrEqual(3);
  });
});

describe('K10 - non-destructive tessellation', () => {
  it('moving a user point and then raising the amount keeps its exact position', () => {
    const c = createReferenceClusterCutout('c', 'C');
    c.userPoints[0] = [0.4231, 0.5127];
    rebuildCutoutLods(c);
    for (const amount of [0.2, 0.5, 1]) {
      tessellate(c, amount);
      expect(c.userPoints[0]).toEqual([0.4231, 0.5127]);
      expect(c.interiorPoints[0]).toEqual([0.4231, 0.5127]);
      expect(highVerts(c).some(([u, v]) => u === 0.4231 && v === 0.5127)).toBe(true);
    }
  });

  it('added points survive tessellation and removed points stay removed', () => {
    const c = createReferenceClusterCutout('c', 'C');
    const k = addUserPoint(c, [0.3, 0.3]);
    tessellate(c, 0.8);
    expect(c.userPoints[k]).toEqual([0.3, 0.3]);
    tessellate(c, 0);
    removeUserPoint(c, k);
    tessellate(c, 0.8);
    expect(c.userPoints).toEqual([[0.47, 0.44]]);
    expect(c.interiorPoints.slice(0, 1)).toEqual([[0.47, 0.44]]);
  });

  it('amount 0 returns the identical triangle list after raising and lowering', () => {
    const c = createReferenceClusterCutout('c', 'C');
    const before = { indices: [...c.indices], verts: [...c.lods.high.vertices], interior: c.interiorPoints.map((p) => [...p]) };
    tessellate(c, 0.9, 0.6);
    expect(triCount(c)).toBeGreaterThan(before.indices.length / 3);
    tessellate(c, 0, 0);
    expect(c.indices).toEqual(before.indices);
    expect(c.lods.high.vertices).toEqual(before.verts);
    expect(c.interiorPoints).toEqual(before.interior);
    expect(c.tessellation.derivedCount).toBe(0);
  });

  it('is reproducible: the same settings always give the same mesh', () => {
    const a = createReferenceClusterCutout('a', 'A');
    const b = createReferenceClusterCutout('b', 'B');
    tessellate(a, 0.37, 0.2);
    tessellate(b, 0.9);
    tessellate(b, 0.37, 0.2);
    expect(b.indices).toEqual(a.indices);
    expect(b.interiorPoints).toEqual(a.interiorPoints);
  });

  it.each<TessellationMode>(['Triangular', 'Quad'])('triangle count grows monotonically (%s) and the area is preserved', (style) => {
    const c = createReferenceClusterCutout('c', 'C');
    const area = Math.abs(signedPolygonArea(c.outline));
    let prev = 0;
    for (let i = 0; i <= 20; i++) {
      tessellate(c, i / 20, 0, style);
      expect(triCount(c)).toBeGreaterThanOrEqual(prev);
      prev = triCount(c);
      expect(Math.abs(meshArea(c))).toBeCloseTo(area, 9);
    }
    expect(prev).toBeGreaterThan(c.lods.low.indices.length / 3);
    const grown = createReferenceClusterCutout('g', 'G');
    const base = triCount(grown);
    tessellate(grown, 1, 0, style);
    expect(triCount(grown)).toBeGreaterThan(base * 2);
  });

  it('Refine edges adds vertices on the outline without moving it', () => {
    const c = createDefaultCutoutMesh('q', 'Q');
    tessellate(c, 0, 1);
    expect(triCount(c)).toBeGreaterThan(2);
    expect(c.outline).toEqual([[0, 0], [1, 0], [1, 1], [0, 1]]);
    expect(Math.abs(meshArea(c))).toBeCloseTo(1, 9);
    for (const [u, v] of c.interiorPoints) expect(u === 0 || u === 1 || v === 0 || v === 1 || (u > 0 && u < 1)).toBe(true);
  });

  it('interpolates vertex colours (and keeps the paint of existing vertices)', () => {
    const c = createDefaultCutoutMesh('q', 'Q');
    const colors: number[][] = [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]];
    colors.forEach((col, i) => c.paint.vertexColor.splice(i * 4, 4, ...col));
    c.paint.vertexMask[1] = 0.25;
    tessellate(c, 0.34);
    expect(colorAt(c, [0.5, 0])).toEqual([0.5, 0.5, 0, 1]);
    expect(colorAt(c, [1, 0.5])).toEqual([0, 0.5, 0.5, 1]);
    expect(c.paint.vertexMask[1]).toBe(0.25);
    expect(c.paint.vertexMask).toHaveLength(c.outline.length + c.interiorPoints.length);
    expect(c.paint.vertexColor).toHaveLength((c.outline.length + c.interiorPoints.length) * 4);
    expect(c.paint.vertexSection).toHaveLength(c.outline.length + c.interiorPoints.length);
    // Raising further keeps the colours of the vertices that already existed.
    const mid = colorAt(c, [0.5, 0]);
    tessellate(c, 0.8);
    expect(colorAt(c, [0.5, 0])).toEqual(mid);
    expect(c.paint.vertexMask).toHaveLength(c.outline.length + c.interiorPoints.length);
  });

  it('keeps pivot, anchors, outline and straighten data untouched', () => {
    const c = createReferenceClusterCutout('c', 'C');
    c.anchors.push({ id: 'a1', uv: [0.47, 0.3], handleUv: [0.47, 0.4] }, { id: 'a2', uv: [0.5, 0.6], handleUv: [0.5, 0.7] });
    const snapshot = structuredClone({ anchors: c.anchors, pivot: c.pivot, outline: c.outline, axis: c.straightenAxis, linear: c.straightenLinear });
    tessellate(c, 1, 1, 'Quad');
    expect({ anchors: c.anchors, pivot: c.pivot, outline: c.outline, axis: c.straightenAxis, linear: c.straightenLinear }).toEqual(snapshot);
  });

  it('Med / Low LODs drop the tessellation first and stay ordered', () => {
    const c = createReferenceClusterCutout('c', 'C');
    tessellate(c, 1);
    const high = lodCounts(c.lods.high);
    const med = lodCounts(c.lods.med);
    const low = lodCounts(c.lods.low);
    expect(high.vertices).toBeGreaterThan(med.vertices);
    expect(med.vertices).toBeGreaterThanOrEqual(low.vertices);
    expect(low.vertices).toBeGreaterThanOrEqual(3);
    const mesh = buildCutoutGeometry(c, 'high', { width: 0.3, length: 0.5 });
    expect(mesh.positions.length / 3).toBe(high.vertices);
  });

  it('Convex Hull and None keep the base triangulation', () => {
    for (const style of ['Convex Hull', 'None'] as const) {
      const c = createReferenceClusterCutout('c', 'C');
      const base = triCount(c);
      tessellate(c, 1, 1, style);
      expect(c.tessellation.derivedCount).toBe(0);
      expect(triCount(c)).toBeLessThanOrEqual(Math.max(base, 8));
    }
  });
});

describe('K10 - Generate / migration helpers', () => {
  it('replaceUserPoints replaces the points and resets the paint', () => {
    const c = createReferenceClusterCutout('c', 'C');
    expect(hasUserEdits(c)).toBe(true);
    c.paint.vertexMask.fill(0.2);
    tessellate(c, 0.5);
    replaceUserPoints(c, []);
    expect(hasUserEdits(c)).toBe(false);
    expect(c.paint.vertexMask.every((m) => m === 1)).toBe(true);
    expect(c.paint.vertexMask).toHaveLength(c.outline.length + c.interiorPoints.length);
  });

  it('old cutouts (interiorPoints only) load with their points as user points and the same mesh', () => {
    const fresh = createReferenceClusterCutout('c', 'C');
    fresh.userPoints = [[0.47, 0.44], [0.3, 0.5]];
    rebuildCutoutLods(fresh);
    const old = structuredClone(fresh) as Partial<CutoutMesh> & Record<string, unknown>;
    delete old.userPoints;
    delete old.tessellation;
    (old.settings as CutoutMesh['settings']).tessAmount = 0.6; // old: the points were already baked in
    const migrated = old as unknown as CutoutMesh;
    migrateCutoutTessellation(migrated);
    expect(migrated.userPoints).toEqual([[0.47, 0.44], [0.3, 0.5]]);
    expect(migrated.settings.tessAmount).toBe(0);
    rebuildCutoutLods(migrated);
    expect(migrated.indices).toEqual(fresh.indices);
    expect(migrated.lods).toEqual(fresh.lods);
    expect(migrated.interiorPoints).toEqual([[0.47, 0.44], [0.3, 0.5]]);
    const again = structuredClone(migrated);
    migrateCutoutTessellation(again);
    expect(again).toEqual(migrated);
  });
});
