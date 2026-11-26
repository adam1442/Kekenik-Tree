import { Vector3 } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { CancellationSource, type NodeDef } from '@/contracts/nodes';
import type { Skeleton } from '@/contracts/skeleton';
import { migrateWeldRays } from '@/app/project/weldRayMigration';
import { EvalCache, GraphEvaluator, snapshotGraph } from '@/graph/engine';
import { getNodeDef, registerDiscoveredNodes } from '@/graph/registry';
import { readWeldConfig } from '@/nodes/generators/weldApply';
import {
  bvhSurface,
  buildSkinBvh,
  coneSurface,
  parentSurfaceFor,
  ParentSkin,
  solveWeld,
  type BvhParentSurface,
  type SkinBvh,
  type SkinMesh,
  type WeldResult,
  type WeldSettings,
} from '@/generators/weld';
import { buildGraph, type NodeSpec } from './helpers/graphSpec';
import { straightChild } from './helpers/weldChild';

const SETTINGS: WeldSettings = { sides: 12, segments: 4, offset: 0.1, spread: 0.3, upper: 0.2, lower: 0.1 };

/** Open tube around the z axis (z = 0..height) whose radius at (angle, z) is `radiusAt`; triangles wound outward. */
function tubeMesh(sides: number, rings: number, height: number, radiusAt: (angle: number, z: number) => number): SkinMesh {
  const positions = new Float32Array(rings * sides * 3);
  for (let i = 0; i < rings; i++) {
    const z = (height * i) / (rings - 1);
    for (let j = 0; j < sides; j++) {
      const a = (2 * Math.PI * j) / sides;
      const r = radiusAt(a, z);
      positions.set([Math.cos(a) * r, Math.sin(a) * r, z], (i * sides + j) * 3);
    }
  }
  const indices = new Uint32Array((rings - 1) * sides * 6);
  let k = 0;
  for (let i = 0; i < rings - 1; i++) {
    for (let j = 0; j < sides; j++) {
      const a = i * sides + j;
      const b = i * sides + ((j + 1) % sides);
      const c = (i + 1) * sides + j;
      const d = (i + 1) * sides + ((j + 1) % sides);
      indices.set([a, b, c, b, d, c], k);
      k += 6;
    }
  }
  const normals = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t]!, indices[t + 1]!, indices[t + 2]!];
    const u = [0, 1, 2].map((m) => positions[b * 3 + m]! - positions[a * 3 + m]!);
    const v = [0, 1, 2].map((m) => positions[c * 3 + m]! - positions[a * 3 + m]!);
    const n = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
    for (const vertex of [a, b, c]) for (let m = 0; m < 3; m++) normals[vertex * 3 + m] = normals[vertex * 3 + m]! + n[m]!;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!) || 1;
    for (let m = 0; m < 3; m++) normals[i + m] = normals[i + m]! / l;
  }
  return { positions, normals, indices };
}

/** Straight parent spine on the z axis. */
function spine(points: number, height: number, radius: number): { positions: Float32Array; radii: Float32Array } {
  const positions = new Float32Array(points * 3);
  const radii = new Float32Array(points).fill(radius);
  for (let i = 0; i < points; i++) positions[i * 3 + 2] = (height * i) / (points - 1);
  return { positions, radii };
}

const BASE: [number, number, number] = [0, 0, 1];

function surfaceOn(mesh: SkinMesh, radius: number): { surface: BvhParentSurface; skin: SkinBvh } {
  const skin = buildSkinBvh(mesh)!;
  const s = spine(21, 2, radius);
  const surface = bvhSurface({ skin, positions: s.positions, radii: s.radii, count: 21, base: BASE, hint: 10, window: 8 })!;
  return { surface, skin };
}

/** Distance of a point to the mesh. */
function distanceToMesh(skin: SkinBvh, p: ArrayLike<number>, offset: number): number {
  return skin.bvh.closestPointToPoint(new Vector3(p[offset], p[offset + 1], p[offset + 2]))!.distance;
}

describe('ray cast weld: flat cylinder parent', () => {
  const R = 0.2;
  const mesh = tubeMesh(96, 41, 2, () => R);
  const analytic = coneSurface({ position: BASE, tangent: [0, 0, 1], radius: R, slope: 0 });

  it('equals the analytic weld within 1 %', () => {
    const { surface } = surfaceOn(mesh, R);
    for (const angle of [30, 60, 90, 120]) {
      const ray = solveWeld(straightChild(angle, 0.05), surface, SETTINGS);
      const ana = solveWeld(straightChild(angle, 0.05), analytic, SETTINGS);
      expect(ray.ok && ana.ok).toBe(true);
      let worst = 0;
      for (let i = 0; i < ray.positions.length; i++) worst = Math.max(worst, Math.abs(ray.positions[i]! - ana.positions[i]!));
      expect(worst / R).toBeLessThan(0.01);
    }
  });

  it('measures the radius, the axis and the end caps of the parent', () => {
    const { surface } = surfaceOn(mesh, R);
    expect(surface.radius).toBeCloseTo(R, 3);
    expect(surface.measured).toBe(true);
    expect(Array.from(surface.axis)).toEqual([0, 0, 1]);
    expect(surface.signedDistance(0, 0, 1)).toBeLessThan(0);
    expect(surface.signedDistance(R * 0.5, 0, 1)).toBeCloseTo(-R * 0.5, 2);
    expect(surface.signedDistance(R * 1.5, 0, 1)).toBeCloseTo(R * 0.5, 2);
    // Looking at the whole spine (window 0), the points beyond either end are on a cap.
    const s = spine(21, 2, R);
    const whole = bvhSurface({ skin: buildSkinBvh(mesh)!, positions: s.positions, radii: s.radii, count: 21, base: BASE, hint: 10, window: 0 })!;
    expect(whole.nearEnd(R, 0, 1)).toBe(false);
    expect(whole.nearEnd(0.1, 0, 2.3)).toBe(true);
    expect(whole.nearEnd(0.1, 0, -0.3)).toBe(true);
    const n = new Float32Array(3);
    surface.normal(R, 0, 1, n, 0);
    expect(n[0]).toBeCloseTo(1, 2);
    expect(Math.hypot(n[0]!, n[1]!, n[2]!)).toBeCloseTo(1, 5);
  });
});

describe('ray cast weld: displaced parent', () => {
  const R = 0.3;
  const AMP = 0.1 * R;
  const bumpy = (a: number, z: number): number => R + AMP * Math.sin(4 * a + 1) * Math.sin(8 * z + 0.7);
  const mesh = tubeMesh(128, 161, 2, bumpy);
  const childRadius = 0.05;

  it('puts every base vertex within 0.05 x child radius of the displaced skin', () => {
    const { surface, skin } = surfaceOn(mesh, R);
    for (const angle of [50, 75, 100]) {
      const w = solveWeld(straightChild(angle, childRadius), surface, SETTINGS);
      expect(w.ok, `angle ${angle}: ${w.failure}`).toBe(true);
      for (let j = 0; j < w.sides; j++) expect(distanceToMesh(skin, w.positions, j * 3)).toBeLessThan(0.05 * childRadius);
    }
    expect(surface.stats.fallbacks).toBe(0);
  });

  it('the analytic cone misses the same skin by far more (what the ray cast fixes)', () => {
    const cone = coneSurface({ position: BASE, tangent: [0, 0, 1], radius: R, slope: 0 });
    const { skin } = surfaceOn(mesh, R);
    const w = solveWeld(straightChild(75, childRadius), cone, SETTINGS);
    let worst = 0;
    for (let j = 0; j < w.sides; j++) worst = Math.max(worst, distanceToMesh(skin, w.positions, j * 3));
    expect(worst).toBeGreaterThan(0.05 * childRadius);
  });

  it('keeps ring 0 on the skin and the column order for every Relax scale; Relax smooths the rings above it', () => {
    const { surface } = surfaceOn(mesh, R);
    const solve = (relax: number): WeldResult => solveWeld(straightChild(75, childRadius), surface, { ...SETTINGS, relax });
    const raw = solve(0);
    const relaxed = solve(1);
    expect(Array.from(relaxed.positions.subarray(0, raw.sides * 3))).toEqual(Array.from(raw.positions.subarray(0, raw.sides * 3)));
    expect(Array.from(relaxed.dirs)).toEqual(Array.from(raw.dirs));
    // Roughness of ring 2: squared second difference of the arc length (`vs`) around the ring.
    const roughness = (w: WeldResult): number => {
      let sum = 0;
      for (let j = 0; j < w.sides; j++) {
        const d = w.vs[2 * w.sides + ((j + 1) % w.sides)]! - 2 * w.vs[2 * w.sides + j]! + w.vs[2 * w.sides + ((j + w.sides - 1) % w.sides)]!;
        sum += d * d;
      }
      return sum;
    };
    expect(roughness(relaxed)).toBeLessThan(roughness(raw));
    // The last ring is the plain child circle either way.
    const last = (raw.rings - 1) * raw.sides * 3;
    expect(Array.from(relaxed.positions.subarray(last))).toEqual(Array.from(raw.positions.subarray(last)));
  });

  it('is deterministic: the same input gives identical vertices', () => {
    const a = solveWeld(straightChild(75, childRadius), surfaceOn(mesh, R).surface, { ...SETTINGS, relax: 0.5 });
    const b = solveWeld(straightChild(75, childRadius), surfaceOn(mesh, R).surface, { ...SETTINGS, relax: 0.5 });
    expect(Array.from(a.positions)).toEqual(Array.from(b.positions));
    expect(Array.from(a.parentNormals)).toEqual(Array.from(b.parentNormals));
  });
});

describe('ray cast weld: BVH sharing, lazy build, disposal and failures', () => {
  const mesh = tubeMesh(48, 21, 2, () => 0.2);
  const skeleton = { count: 0 } as Skeleton;
  const s = spine(21, 2, 0.2);

  it('builds the BVH once for any number of children and only when one asks', () => {
    const skin = new ParentSkin({ ...mesh, uv0: new Float32Array(0), slots: [] }, skeleton);
    expect(skin.buildCount).toBe(0);
    const a = parentSurfaceFor(s.positions, s.radii, 21, BASE, 10, 48, true, skin.bvh());
    const b = parentSurfaceFor(s.positions, s.radii, 21, [0, 0, 0.5], 5, 48, true, skin.bvh());
    expect(a?.measured).toBe(true);
    expect(b?.measured).toBe(true);
    expect(skin.buildCount).toBe(1);
    expect(skin.bvh()).toBe(skin.bvh());
    skin.dispose();
    skin.bvh();
    expect(skin.buildCount).toBe(2);
  });

  it('falls back to the analytic surface without a mesh and when forceRays is off', () => {
    expect(parentSurfaceFor(s.positions, s.radii, 21, BASE, 10, 48, true, null)?.measured).toBeUndefined();
    expect(parentSurfaceFor(s.positions, s.radii, 21, BASE, 10, 48, false, buildSkinBvh(mesh))?.measured).toBeUndefined();
    expect(buildSkinBvh({ positions: new Float32Array(9), normals: new Float32Array(9), indices: new Uint32Array(0) })).toBeNull();
  });

  it('counts the queries that fall back to the analytic tube when the spine is not inside the mesh', () => {
    const skin = buildSkinBvh(mesh)!;
    // Spine shifted out of the tube: the ray origin is outside the mesh, hits enter instead of leave.
    const far = spine(21, 2, 0.2);
    for (let i = 0; i < 21; i++) far.positions[i * 3] = 1;
    const surface = bvhSurface({ skin, positions: far.positions, radii: far.radii, count: 21, base: [1, 0, 1], hint: 10, window: 8 })!;
    expect(surface.signedDistance(1.1, 0, 1)).toBeCloseTo(-0.1, 6);
    expect(surface.stats.fallbacks).toBe(1);
    expect(surface.stats.queries).toBe(1);
    expect(bvhSurface({ skin, positions: s.positions, radii: s.radii, count: 1, base: BASE, hint: 0, window: 8 })).toBeNull();
  });

  it('EvalCache disposes the skins of the results it drops', () => {
    const skin = new ParentSkin({ ...mesh, uv0: new Float32Array(0), slots: [] }, skeleton);
    skin.bvh();
    const cache = new EvalCache();
    cache.set({
      key: 'n:1',
      nodeId: 'n',
      outputs: { children: { kind: 'Structure', value: { skeleton, skin } } },
      messages: [],
      ms: 0,
      triangles: 0,
      instances: 0,
      bytes: 1,
    });
    cache.retainNodes(new Set(['other']));
    skin.bvh();
    expect(skin.buildCount).toBe(2);
  });
});

describe('project migration and defaults', () => {
  it('keeps old projects off: values missing from an old file are written as off / 0', () => {
    const old = { weldEnabled: { value: true }, weldOffset: { value: 1 } };
    expect(migrateWeldRays(old)).toMatchObject({ weldForceRays: { value: false }, weldRelax: { value: 0 } });
    const stored = { weldEnabled: { value: true }, weldForceRays: { value: true } };
    expect(migrateWeldRays(stored)).toBe(stored);
    expect(migrateWeldRays({ length: { value: 1 } })).toEqual({ length: { value: 1 } });
    expect(readWeldConfig({ weldEnabled: { value: true } }).forceRays).toBe(false);
  });

  it('new Branch and Root nodes default to Force ray casts on', () => {
    registerDiscoveredNodes();
    for (const type of ['generator.branch', 'generator.root']) {
      const def = getNodeDef(type)!;
      expect(def.params.find((p) => p.id === 'weldForceRays')).toMatchObject({ default: true });
      expect(def.params.find((p) => p.id === 'weldRelax')).toMatchObject({ default: 0.5 });
    }
  });
});

describe('Branch generator: ray cast welds on a displaced trunk', () => {
  beforeAll(() => registerDiscoveredNodes());

  const TRUNK = { number: 1, spread: 0, gravity: 0, curvature: 0, upDown: 0, noiseAmount: 0, earlyNoiseAmount: 0, straightness: 1, length: { value: 6, variance: 0 }, radius: { value: 0.3, variance: 0 }, sides: 48, accuracy: 24, segments: 24 };
  const BUMPS = { displaceSource: 'noise', displaceRadial: 0.06, displaceFineAmount: 0.03 };
  const BRANCH = { number: 8, first: 0.3, last: 0.9, mode: 'absolute', spread: { value: 70, variance: 0 }, length: { value: 2, variance: 0 }, radius: { value: 0.06, variance: 0 }, noiseAmount: 0, gravity: 0, sides: 12, weldEnabled: true };
  const specs = (branch: Record<string, unknown> = {}, trunk: Record<string, unknown> = BUMPS, extra: NodeSpec[] = []): NodeSpec[] => [
    { id: 'tree', type: 'output.tree', parent: null },
    { id: 'tr', type: 'generator.trunk', parent: 'tree', params: { ...TRUNK, ...trunk } as NodeSpec['params'] },
    { id: 'br', type: 'generator.branch', parent: 'tr', params: { ...BRANCH, ...branch } as NodeSpec['params'] },
    ...extra,
  ];
  type Run = Awaited<ReturnType<typeof run>>;
  /** Evaluates the graph and captures the skin the trunk hands to its children. */
  async function run(model: ReturnType<typeof buildGraph>): Promise<{ result: Awaited<ReturnType<GraphEvaluator['evaluate']>>; skin: ParentSkin | undefined }> {
    let skin: ParentSkin | undefined;
    const lookup = (type: string): NodeDef | undefined => {
      const def = getNodeDef(type);
      if (!def || type !== 'generator.trunk') return def;
      return {
        ...def,
        evaluate: async (ctx, inputs, params) => {
          const out = await def.evaluate(ctx, inputs, params);
          const c = out.children;
          if (c?.kind === 'Structure') skin = c.value.skin;
          return out;
        },
      };
    };
    const result = await new GraphEvaluator().evaluate(snapshotGraph(model), { seed: 3, lod: 0, token: new CancellationSource().token, lookup });
    return { result, skin };
  }
  const skeletonOf = (r: Run, id: string) => r.result.scene.skeletons.find((x) => x.nodeId === id)!.skeleton;
  const meshOf = (r: Run, id: string) => r.result.scene.entries.find((e) => e.nodeId === id)!.mesh;

  /** Child vertices near a branch base that lie on the trunk mesh (within 0.05 x child radius). */
  function onSkinCounts(r: Run): number[] {
    const trunk = buildSkinBvh(meshOf(r, 'tr'))!;
    const sk = skeletonOf(r, 'br');
    const mesh = meshOf(r, 'br');
    return sk.branches.map((b) => {
      const base = [sk.position[b.start * 3]!, sk.position[b.start * 3 + 1]!, sk.position[b.start * 3 + 2]!];
      let n = 0;
      for (let v = 0; v < mesh.positions.length / 3; v++) {
        if (Math.hypot(mesh.positions[v * 3]! - base[0]!, mesh.positions[v * 3 + 1]! - base[1]!, mesh.positions[v * 3 + 2]! - base[2]!) > 0.5) continue;
        if (distanceToMesh(trunk, mesh.positions, v * 3) < 0.05 * 0.06) n++;
      }
      return n;
    });
  }

  it('welds every child base ring onto the displaced trunk skin; the trunk BVH is built once and shared', async () => {
    const two = specs({}, BUMPS, [{ id: 'br2', type: 'generator.branch', parent: 'tr', params: { ...BRANCH, number: 3 } as NodeSpec['params'] }]);
    const r = await run(buildGraph(two));
    expect(skeletonOf(r, 'br').branches.length).toBe(8);
    expect(skeletonOf(r, 'br').attributes.get('weld')!.every((v) => v === 1)).toBe(true);
    expect(r.skin?.buildCount).toBe(1);
    for (const n of onSkinCounts(r)) expect(n).toBeGreaterThanOrEqual(12);
  });

  it('the procedural cone leaves the rings off a displaced skin; no BVH is built when no child asks for ray casts', async () => {
    const r = await run(buildGraph(specs({ weldForceRays: false })));
    expect(r.skin?.buildCount).toBe(0);
    expect(Math.min(...onSkinCounts(r))).toBeLessThan(12);
  });

  it('is deterministic (same seed => identical vertices) and unchanged by a second evaluation', async () => {
    const a = await run(buildGraph(specs()));
    const b = await run(buildGraph(specs()));
    expect(Array.from(meshOf(a, 'br').positions)).toEqual(Array.from(meshOf(b, 'br').positions));
    expect(Array.from(meshOf(a, 'br').normals)).toEqual(Array.from(meshOf(b, 'br').normals));
  });

  it('reports the failed welds in the node messages (and not when all work)', async () => {
    const fat = { length: { value: 0.04, variance: 0 }, lengthPercent: 0 };
    const failing = await run(buildGraph(specs(fat)));
    const text = failing.result.diagnostics.get('br')!.messages.map((m) => m.text).join('\n');
    expect(text).toMatch(/8 of 8 welds failed/);
    expect(text).toMatch(/removed/);
    const kept = await run(buildGraph(specs({ ...fat, weldKeepFailed: true })));
    expect(kept.result.diagnostics.get('br')!.messages.map((m) => m.text).join('\n')).toMatch(/kept without fusing/);
    const fine = await run(buildGraph(specs()));
    expect(fine.result.diagnostics.get('br')!.messages.some((m) => /welds failed/.test(m.text))).toBe(false);
  });
});

describe('ray cast weld: build speed', () => {
  it('builds the BVH of a 100k-triangle parent well under 400 ms (about 30-65 ms measured)', () => {
    const mesh = tubeMesh(100, 501, 5, (a, z) => 0.3 + 0.01 * Math.sin(5 * a + z));
    expect(mesh.indices.length / 3).toBeGreaterThan(99_000);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      expect(buildSkinBvh(mesh)).not.toBeNull();
      best = Math.min(best, performance.now() - t0);
    }
    expect(best).toBeLessThan(400);
  });
});
