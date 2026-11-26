import { beforeAll, describe, expect, it } from 'vitest';
import type { MeshData } from '@/contracts/mesh';
import { createBranchDisplacer, type BranchDisplacer } from '@/generators/displace';
import { planSplitRings, resampleLobePath } from '@/generators/split';
import { findSplitLobes, lobeEndRing } from '@/geometry/splitCrotch';
import { buildTubeMesh } from '@/geometry/tubeMesher';
import { registerDiscoveredNodes } from '@/graph/registry';
import { branchDisplaceSpec } from '@/nodes/generators/displacement';
import { boundaryRings, generatorOptions, nearestDistances, splitDensity, splitParentSides, splitSkeletons, syntheticHeightChain, type DisplaceKind } from './helpers/splitDisplace';

beforeAll(() => registerDiscoveredNodes());

/** Pattern period in metres of each source at the default settings (Bark: feature size; Noise / Material: Detail size x 3). */
const PERIOD: Record<'bark' | 'noise' | 'material', number> = { bark: 0.04, noise: 0.1, material: 0.1 };
const KINDS: DisplaceKind[] = ['bark', 'noise', 'material'];

describe('K05 ring plan (pure)', () => {
  const base = { tubeLength: 3, crotchLength: 0.5, spacing: 0.04, sides: 16, maxRings: 600, maxVertices: Infinity, plannedRings: 13 };

  it('follows ceil(length / spacing) for both parts and never gives the crotch fewer rings than the planner made', () => {
    const p = planSplitRings(base);
    expect(p).toEqual({ tubeRings: 76, crotchRings: 14, budgeted: false });
    expect(planSplitRings({ ...base, crotchLength: 0.1 }).crotchRings).toBe(13);
    expect(planSplitRings({ ...base, crotchLength: 2 }).crotchRings).toBe(51);
  });

  it('caps both parts at maxRings', () => {
    const p = planSplitRings({ ...base, maxRings: 20 });
    expect(p.tubeRings).toBe(21);
    expect(p.crotchRings).toBe(14);
  });

  it('shares the vertex cap proportionally and keeps the crotch share', () => {
    const long = { ...base, crotchLength: 2 };
    const wanted = planSplitRings(long);
    const p = planSplitRings({ ...long, maxVertices: 1200 });
    expect(p.budgeted).toBe(true);
    expect((p.tubeRings + p.crotchRings) * base.sides).toBeLessThanOrEqual(1200);
    const f = p.tubeRings / wanted.tubeRings;
    expect(Math.abs(p.crotchRings / wanted.crotchRings - f)).toBeLessThan(0.1);
    // A tiny cap squeezes the tube first: the crotch keeps the planner's rings.
    const tiny = planSplitRings({ ...base, maxVertices: 600 });
    expect(tiny.crotchRings).toBe(13);
    expect((tiny.tubeRings + tiny.crotchRings) * base.sides).toBeLessThanOrEqual(600);
  });

  it('resamples a lobe path with exact end points and the identity at the same count', () => {
    const pts = new Float32Array([0, 0, 0, 1, 0, 0.5, 2, 1, 1, 3, 3, 2, 4, 6, 3]);
    const same = resampleLobePath(pts, 0, 5, 5);
    expect(Array.from(same)).toEqual(Array.from(pts));
    const dense = resampleLobePath(pts, 0, 5, 17);
    expect(dense.length).toBe(17 * 3);
    expect(Array.from(dense.subarray(0, 3))).toEqual([0, 0, 0]);
    expect(Array.from(dense.subarray(48, 51))).toEqual([4, 6, 3]);
    expect(dense[8 * 3]).toBeCloseTo(2, 5);
  });
});

describe('K05 displaced split sections', () => {
  for (const kind of KINDS as ('bark' | 'noise' | 'material')[]) {
    it(`${kind}: crotch and halves are as dense as the tube (median edge ratio 0.8 .. 1.25)`, async () => {
      const sk = await splitSkeletons();
      const d = splitDensity(sk, generatorOptions(sk.trunk, kind), PERIOD[kind]);
      expect(d.tube.edges).toBeGreaterThan(1000);
      expect(d.crotch.edges).toBeGreaterThan(500);
      expect(d.ratio).toBeGreaterThan(0.8);
      expect(d.ratio).toBeLessThan(1.25);
      expect(d.half.medianEdge / d.tube.medianEdge).toBeGreaterThan(0.8);
      expect(d.half.medianEdge / d.tube.medianEdge).toBeLessThan(1.25);
    });

    it(`${kind}: no seam between the last tube ring and the crotch`, async () => {
      const sk = await splitSkeletons();
      const opts = generatorOptions(sk.trunk, kind);
      const mesh = buildTubeMesh(sk.trunk, { ...opts, capEnd: false, capStart: false });
      const b = boundaryRings(mesh, splitParentSides(sk.trunk, opts));
      // Neighbouring ring spacing: the largest ring-to-ring step of the tube and of the crotch right behind the boundary.
      const spacing = Math.max(...nearestDistances(mesh, b.tubeLast, b.tubeBefore), ...nearestDistances(mesh, b.crotch1, b.crotch2));
      // Crotch ring 0 is the last tube ring itself (shared vertices); the jump to crotch ring 1 is no bigger than between tube rings.
      const jump = Math.max(...nearestDistances(mesh, b.tubeLast, b.crotch1));
      expect(jump).toBeLessThan(1.5 * spacing);
    });
  }

  it('displacement is not faded in the crotch: its relief is as strong as the tube relief', async () => {
    const sk = await splitSkeletons();
    const opts = generatorOptions(sk.trunk, 'bark');
    const real = opts.displaceField as BranchDisplacer;
    const seen: { s: number; d: number }[] = [];
    buildTubeMesh(sk.trunk, {
      ...opts,
      displaceField: (v, out) => {
        real(v, out);
        seen.push({ s: v.sLineage ?? v.s, d: Math.abs(out.normal) });
      },
    });
    const [, lobes] = [...findSplitLobes(sk.trunk)][0] as [number, { keep: number }];
    expect(lobes.keep).toBeGreaterThan(2);
    const sCut = Math.max(...seen.map((x) => x.s)) - 0.4;
    const mean = (xs: { d: number }[]): number => xs.reduce((a, x) => a + x.d, 0) / Math.max(1, xs.length);
    const crotch = seen.filter((x) => x.s > sCut);
    const tube = seen.filter((x) => x.s < sCut && x.s > 1);
    expect(crotch.length).toBeGreaterThan(200);
    expect(mean(crotch)).toBeGreaterThan(0.6 * mean(tube));
  });

  it('shares the per-branch vertex cap between tube and crotch and keeps their density balanced', async () => {
    const sk = await splitSkeletons();
    const cap = 6000;
    const over = { displaceMaxVertices: cap };
    const opts = generatorOptions(sk.trunk, 'bark', over);
    const free = splitDensity(sk, generatorOptions(sk.trunk, 'bark', { displaceMaxVertices: 400000 }), PERIOD.bark);
    const d = splitDensity(sk, opts, PERIOD.bark);
    const verts = (m: MeshData): number => m.positions.length / 3;
    expect(verts(d.trunkMesh)).toBeLessThanOrEqual(cap * 1.12);
    expect(verts(d.trunkMesh)).toBeLessThan(verts(free.trunkMesh));
    expect(d.crotch.edges).toBeGreaterThan(100);
    expect(d.ratio).toBeGreaterThan(0.7);
    expect(d.ratio).toBeLessThan(1.4);
  });

  it('neutral displacement leaves the split mesh byte-identical', async () => {
    const sk = await splitSkeletons();
    const build = (kind: DisplaceKind, over: Record<string, string | number | boolean> = {}): MeshData => buildTubeMesh(sk.trunk, generatorOptions(sk.trunk, kind, over));
    const plain = build('neutral', { displaceSource: 'noise' });
    for (const other of [build('neutral'), build('noise', { displaceRadial: 0 }), build('bark', { barkDepth: 0, displaceFineAmount: 0 })]) {
      for (const key of ['positions', 'normals', 'uv0', 'indices', 'colors'] as const) expect(Array.from(other[key] ?? [])).toEqual(Array.from(plain[key] ?? []));
    }
  });

  it('keeps the planner rings when auto-subdivision is off', async () => {
    const sk = await splitSkeletons();
    const off = buildTubeMesh(sk.trunk, generatorOptions(sk.trunk, 'noise', { displaceAutoSubdivide: false }));
    const rings = (m: MeshData): number => m.positions.length / 3;
    const on = buildTubeMesh(sk.trunk, generatorOptions(sk.trunk, 'noise'));
    expect(rings(off)).toBeLessThan(rings(on));
  });
});

describe('K05 shared positions get identical displacement', () => {
  for (const kind of ['bark', 'noise'] as DisplaceKind[]) {
    it(`${kind}: valley vertex, open ends and the first ring of the extension match exactly`, async () => {
      const sk = await splitSkeletons();
      const opts = generatorOptions(sk.trunk, kind);
      const trunkMesh = buildTubeMesh(sk.trunk, { ...opts, capEnd: false });
      expect(trunkMesh.indices.length).toBeGreaterThan(0);
      const [, lobes] = [...findSplitLobes(sk.trunk)][0] as [number, { side1: number; side2: number }];
      const end1 = lobeEndRing(sk.trunk, sk.trunk.branches[lobes.side1]?.id ?? -1) as Float32Array;
      const end2 = lobeEndRing(sk.trunk, sk.trunk.branches[lobes.side2]?.id ?? -1) as Float32Array;
      // Valley vertex C: the one position both open ends share.
      const shared: number[] = [];
      for (let i = 0; i < end1.length / 3; i++) {
        for (let j = 0; j < end2.length / 3; j++) if (end1[i * 3] === end2[j * 3] && end1[i * 3 + 1] === end2[j * 3 + 1] && end1[i * 3 + 2] === end2[j * 3 + 2]) shared.push(i);
      }
      expect(shared.length).toBe(1);
      // Extension: its first ring IS the open end ring of the half (vertex-exact).
      const ext = buildTubeMesh(sk.ext, { ...opts, parent: sk.trunk });
      const p = ext.positions;
      const onEnd = (x: number, y: number, z: number, ring: Float32Array): boolean => {
        for (let i = 0; i < ring.length / 3; i++) if (Math.abs((ring[i * 3] as number) - x) < 1e-7 && Math.abs((ring[i * 3 + 1] as number) - y) < 1e-7 && Math.abs((ring[i * 3 + 2] as number) - z) < 1e-7) return true;
        return false;
      };
      let matched = 0;
      for (let i = 0; i < p.length / 3; i++) {
        const [x, y, z] = [p[i * 3] as number, p[i * 3 + 1] as number, p[i * 3 + 2] as number];
        if (onEnd(x, y, z, end1) || onEnd(x, y, z, end2)) matched++;
      }
      // One half is continued: all its N / 2 end vertices (plus the repeated seam vertex) are the extension's first ring.
      expect(matched).toBeGreaterThanOrEqual(end1.length / 3);
    });
  }

  it('the material height chain is a valid source for the Material displacer', () => {
    const chain = syntheticHeightChain();
    expect(chain[0]?.data.length).toBe(64 * 64);
    expect(branchDisplaceSpec({ displaceRadial: { value: 0.02 } }, 0, chain).radial).toBe(0.02);
    expect(createBranchDisplacer({ ...branchDisplaceSpec({ displaceRadial: { value: 0.02 } }, 0, chain), source: 'material', map: chain })).not.toBeNull();
  });
});
