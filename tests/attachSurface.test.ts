import { readFileSync } from 'node:fs';
import { Vector3 } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { CancellationSource, type NodeDef } from '@/contracts/nodes';
import type { MeshData } from '@/contracts/mesh';
import type { Skeleton } from '@/contracts/skeleton';
import { attachSurface, projectToSkin, sampleAttach, type AttachSample } from '@/generators/attach';
import type { KnotFrame } from '@/generators/knot';
import { buildSkinBvh, createSkinProbe, ParentSkin, type SkinBvh, type SkinMesh, type SkinProbe } from '@/generators/weld';
import { GraphEvaluator, snapshotGraph } from '@/graph/engine';
import { getNodeDef, registerDiscoveredNodes } from '@/graph/registry';
import { fingerprint, SAMPLE_FRAME, sampleDetails } from './helpers/attachSamples';
import { buildGraph, type NodeSpec } from './helpers/graphSpec';

beforeAll(() => registerDiscoveredNodes());

const distanceToMesh = (skin: SkinBvh, p: ArrayLike<number>, offset: number): number =>
  skin.bvh.closestPointToPoint(new Vector3(p[offset], p[offset + 1], p[offset + 2]))!.distance;

describe('projectToSkin / sampleAttach on an analytic parent', () => {
  const frame: KnotFrame = { axisPoint: [0, 0, 1], tangent: [0, 0, 1], normal: [1, 0, 0], binormal: [0, 1, 0], radius: 0.2, slope: 0, azimuth: 0 };

  it('returns the point, outward normal and an orthonormal tangent frame on the tube', () => {
    const s = sampleAttach(null, frame, Math.PI / 2) as AttachSample;
    expect(s.onMesh).toBe(false);
    expect(s.position[1]).toBeCloseTo(0.2, 9);
    expect(s.position[2]).toBeCloseTo(1, 9);
    expect(s.localRadius).toBeCloseTo(0.2, 9);
    expect(s.normal).toEqual([expect.closeTo(0, 9), expect.closeTo(1, 9), expect.closeTo(0, 9)]);
    expect(s.tangent[2]).toBeCloseTo(1, 9);
    const dot = (a: readonly number[], b: readonly number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
    expect(dot(s.normal, s.tangent)).toBeCloseTo(0, 9);
    expect(dot(s.bitangent, s.tangent)).toBeCloseTo(0, 9);
    expect(s.bitangent[0]).toBeCloseTo(1, 9);
  });

  it('has no skin on a hair-thin parent', () => {
    expect(sampleAttach(null, { ...frame, radius: 0.0005 }, 0)).toBeNull();
  });
});

/** Open tube around the z axis whose radius is `radiusAt(angle, z)`, triangles wound outward, with smooth vertex normals. */
function tube(sides: number, rings: number, height: number, radiusAt: (a: number, z: number) => number): SkinMesh {
  const positions = new Float32Array(rings * sides * 3);
  const normals = new Float32Array(rings * sides * 3);
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < sides; j++) {
      const a = (2 * Math.PI * j) / sides;
      const r = radiusAt(a, (height * i) / (rings - 1));
      positions.set([Math.cos(a) * r, Math.sin(a) * r, (height * i) / (rings - 1)], (i * sides + j) * 3);
      normals.set([Math.cos(a), Math.sin(a), 0], (i * sides + j) * 3);
    }
  }
  const indices: number[] = [];
  for (let i = 0; i < rings - 1; i++) {
    for (let j = 0; j < sides; j++) {
      const a = i * sides + j;
      const b = i * sides + ((j + 1) % sides);
      indices.push(a, b, a + sides, b, b + sides, a + sides);
    }
  }
  return { positions, normals, indices: new Uint32Array(indices) };
}

describe('attach surface on a bumpy tube mesh', () => {
  const BUMP = (a: number, z: number): number => 0.2 * (1 + 0.1 * Math.sin(5 * a) * Math.cos(9 * z));
  const probe = createSkinProbe(buildSkinBvh(tube(96, 81, 4, BUMP))!);
  const frame: KnotFrame = { axisPoint: [0, 0, 2], tangent: [0, 0, 1], normal: [1, 0, 0], binormal: [0, 1, 0], radius: 0.2, slope: 0, azimuth: 0 };

  it('projectToSkin measures the local radius of the final surface and a normal facing outwards', () => {
    for (const az of [0.3, 1.1, 2.5, 4]) {
      const s = sampleAttach(probe, frame, az) as AttachSample;
      expect(s.onMesh).toBe(true);
      expect(Math.abs(s.localRadius - BUMP(az, 2))).toBeLessThan(0.002);
      const r = Math.hypot(s.position[0], s.position[1]);
      expect(r).toBeCloseTo(s.localRadius, 5);
      expect(s.normal[0] * Math.cos(az) + s.normal[1] * Math.sin(az)).toBeGreaterThan(0.8);
      expect(Math.hypot(...s.tangent)).toBeCloseTo(1, 6);
    }
    const direct = projectToSkin(probe, { origin: [0, 0, 2], direction: [1, 0, 0.3], axis: [0, 0, 1], radius: 0.2 }) as AttachSample;
    expect(direct.position[2]).toBeCloseTo(2, 9);
  });

  it('falls back to the analytic skin where the ray misses (origin outside the mesh)', () => {
    const miss = projectToSkin(probe, { origin: [0, 0, 9], direction: [1, 0, 0], axis: [0, 0, 1], radius: 0.2 }) as AttachSample;
    expect(miss.onMesh).toBe(false);
    expect(miss.localRadius).toBeCloseTo(0.2, 9);
  });

  it('the parametric surface lifts along the mesh normal and shares one ray between h = 0 and h > 0', () => {
    const surface = attachSurface(frame, probe);
    const a = new Float64Array(7);
    const b = new Float64Array(7);
    surface.at(0.05, 0.1, 0, a);
    surface.at(0.05, 0.1, 0.02, b);
    expect(Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!)).toBeCloseTo(0.02, 6);
    expect(Math.hypot(a[3]!, a[4]!, a[5]!)).toBeCloseTo(1, 6);
  });
});

describe('analytic parent: unchanged from the previous implementation', () => {
  const snapshot = JSON.parse(readFileSync(new URL('./fixtures/attachAnalytic.json', import.meta.url), 'utf8')) as Record<string, number[]>;
  const close = (actual: number[], expected: number[] | undefined): void => {
    expect(actual).toHaveLength(expected!.length);
    for (let i = 0; i < actual.length; i++) expect(Math.abs(actual[i]! - expected![i]!)).toBeLessThan(1e-4);
  };

  it('knot, decal and fin meshes equal the stored snapshot within 1e-4', () => {
    const { knot, decal, fin } = sampleDetails(null);
    close(fingerprint(knot.positions, 17), snapshot.knotPositions);
    close(fingerprint(knot.normals, 23), snapshot.knotNormals);
    close(fingerprint(knot.rim, 1), snapshot.knotRim);
    close(fingerprint(decal.positions, 11), snapshot.decalPositions);
    close(fingerprint(decal.normals, 13), snapshot.decalNormals);
    close(fingerprint(fin.positions, 5), snapshot.finPositions);
    close(fingerprint(fin.baseSkin, 3), snapshot.finBase);
  });

  it('the leaf weld point equals the previous weldToSkin result', () => {
    const frame: KnotFrame = { ...SAMPLE_FRAME, axisPoint: [0.01, 0.02, 2], tangent: [0.1, 0, 1], slope: 0 };
    const out: number[] = [];
    for (const az of [0, 0.7, 2.1, 4]) out.push(...(sampleAttach(null, frame, az) as AttachSample).position);
    close(fingerprint(out, 1), snapshot.leaf);
  });
});

describe('Knot, Decal, Fin and Leaf on a displaced trunk (bark + noise displacement)', () => {
  const TRUNK = { number: 1, spread: 0, gravity: 0, curvature: 0, upDown: 0, noiseAmount: 0, earlyNoiseAmount: 0, straightness: 1, length: { value: 6, variance: 0 }, radius: { value: 0.3, variance: 0 }, sides: 48, accuracy: 24, segments: 24 };
  const BARK = { displaceSource: 'bark', barkDepth: 0.04, barkScale: 0.12, displaceFineAmount: 0.03 };
  const GENERATION = { number: 10, first: 0.2, last: 0.8 };
  const specs = (trunk: Record<string, unknown>): NodeSpec[] => [
    { id: 'tree', type: 'output.tree', parent: null },
    { id: 'tr', type: 'generator.trunk', parent: 'tree', params: { ...TRUNK, ...trunk } as NodeSpec['params'] },
    { id: 'knot', type: 'generator.knot', parent: 'tr', params: { ...GENERATION, outerOffset: 0, outerLip: 0 } as NodeSpec['params'] },
    { id: 'decal', type: 'generator.decal', parent: 'tr', params: { ...GENERATION, decalOffset: 0, decalHeight: 0 } as NodeSpec['params'] },
    { id: 'fin', type: 'generator.fin', parent: 'tr', params: { ...GENERATION } as NodeSpec['params'] },
    { id: 'leaf', type: 'generator.leaf', parent: 'tr', params: { ...GENERATION, leafWeld: true } as NodeSpec['params'] },
  ];
  type Run = { result: Awaited<ReturnType<GraphEvaluator['evaluate']>>; skin: ParentSkin | undefined };

  /** Evaluates the graph and captures the skin the trunk hands to its children. */
  async function run(trunk: Record<string, unknown>): Promise<Run> {
    let skin: ParentSkin | undefined;
    const lookup = (type: string): NodeDef | undefined => {
      const def = getNodeDef(type);
      if (!def || type !== 'generator.trunk') return def;
      return {
        ...def,
        evaluate: async (ctx, inputs, params) => {
          const out = await def.evaluate(ctx, inputs, params);
          if (out.children?.kind === 'Structure') skin = out.children.value.skin;
          return out;
        },
      };
    };
    const result = await new GraphEvaluator().evaluate(snapshotGraph(buildGraph(specs(trunk))), { seed: 3, lod: 0, token: new CancellationSource().token, lookup });
    return { result, skin };
  }
  const meshOf = (r: Run, id: string): MeshData => r.result.scene.entries.find((e) => e.nodeId === id)!.mesh;
  const skeletonOf = (r: Run, id: string): Skeleton => r.result.scene.skeletons.find((x) => x.nodeId === id)!.skeleton;

  let displaced: Run;
  let smooth: Run;
  let trunkBvh: SkinBvh;
  let probe: SkinProbe;
  let frame: KnotFrame;
  beforeAll(async () => {
    displaced = await run(BARK);
    smooth = await run({});
    trunkBvh = buildSkinBvh(meshOf(displaced, 'tr'))!;
    probe = createSkinProbe(trunkBvh);
    const sk = skeletonOf(displaced, 'tr');
    const m = Math.floor(sk.count / 2);
    const [i0, i1] = [m - 1, m + 1];
    const dz = (sk.position[i1 * 3 + 2] as number) - (sk.position[i0 * 3 + 2] as number);
    frame = {
      axisPoint: [sk.position[m * 3] as number, sk.position[m * 3 + 1] as number, sk.position[m * 3 + 2] as number],
      tangent: [0, 0, 1],
      normal: [1, 0, 0],
      binormal: [0, 1, 0],
      radius: sk.radius[m] as number,
      slope: ((sk.radius[i1] as number) - (sk.radius[i0] as number)) / dz,
      azimuth: 0.5,
    };
  }, 120_000);

  const tolerance = (): number => 0.05 * frame.radius;
  /** Largest distance of the points to the displaced trunk. */
  const worst = (points: ArrayLike<number>, count = points.length / 3): number => {
    let w = 0;
    for (let i = 0; i < count; i++) w = Math.max(w, distanceToMesh(trunkBvh, points, i * 3));
    return w;
  };

  it('the trunk really is displaced beyond the tolerance, and flagged so its children follow the mesh', () => {
    expect(displaced.skin?.displaced).toBe(true);
    expect(smooth.skin?.displaced).toBe(false);
    expect(smooth.skin?.attachProbe()).toBeNull();
    const analytic = sampleDetails(null, frame);
    expect(worst(analytic.decal.skin)).toBeGreaterThan(tolerance());
  });

  it('every base vertex of a knot, decal, fin and leaf lies within 0.05 x local radius of the displaced surface', () => {
    const { knot, decal, fin } = sampleDetails(probe, frame);
    expect(worst(knot.rim, 12)).toBeLessThan(tolerance());
    expect(worst(decal.skin)).toBeLessThan(tolerance());
    expect(worst(fin.baseSkin)).toBeLessThan(tolerance());
    const leaves: number[] = [];
    for (const az of [0.2, 1.4, 2.6, 3.8, 5]) {
      const s = sampleAttach(probe, { ...frame, tangent: [0, 0, 1] }, az) as AttachSample;
      expect(s.onMesh).toBe(true);
      leaves.push(...s.position);
    }
    expect(worst(leaves)).toBeLessThan(tolerance());
  });

  it('Knot, Decal, Fin and Leaf nodes weld onto the displaced skin; the trunk BVH is built once for all of them', async () => {
    const r = displaced;
    expect(r.skin?.buildCount).toBe(1);
    // Decal at Offset 0 / Height 0: every vertex is a skin point.
    const decal = meshOf(r, 'decal');
    expect(decal.positions.length).toBeGreaterThan(0);
    expect(worst(decal.positions)).toBeLessThan(tolerance());
    // Leaf stems start on the skin.
    const leaf = skeletonOf(r, 'leaf');
    expect(leaf.branches.length).toBe(10);
    const starts = new Float32Array(leaf.branches.length * 3);
    leaf.branches.forEach((b, i) => starts.set([leaf.position[b.start * 3] as number, leaf.position[b.start * 3 + 1] as number, leaf.position[b.start * 3 + 2] as number], i * 3));
    expect(worst(starts)).toBeLessThan(tolerance());
    // Knot rim rings (12+ slices per knot) and fin base rings sit on the skin.
    const onSkin = (m: MeshData): number => {
      let n = 0;
      for (let i = 0; i < m.positions.length / 3; i++) if (distanceToMesh(trunkBvh, m.positions, i * 3) < tolerance() * 0.2) n++;
      return n;
    };
    expect(onSkin(meshOf(r, 'knot'))).toBeGreaterThanOrEqual(10 * 12);
    expect(onSkin(meshOf(r, 'fin'))).toBeGreaterThanOrEqual(10 * 5);
  });

  it('is deterministic and an undisplaced trunk builds no BVH for attachments', async () => {
    const again = await run(BARK);
    expect(Array.from(meshOf(again, 'decal').positions)).toEqual(Array.from(meshOf(displaced, 'decal').positions));
    expect(smooth.skin?.buildCount).toBe(0);
  });
});
