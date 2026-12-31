import { CancellationSource } from '@/contracts/nodes';
import { emptySkeleton, type Branch, type Skeleton } from '@/contracts/skeleton';
import { GraphEvaluator, snapshotGraph } from '@/graph/engine';
import { effectiveSplitSides } from '@/generators/split';
import { findSplitLobes, transitionStart } from '@/geometry/splitCrotch';
import type { MeshData } from '@/contracts/mesh';
import { buildTubeMesh, type TubeOptions } from '@/geometry/tubeMesher';
import type { NodeParams } from '@/contracts/params';
import { createBranchDisplacer } from '@/generators/displace';
import type { HeightField } from '@/materials/displacement';
import { tubeOptionsFromParams } from '@/nodes/generators/common';
import { branchDisplaceSpec } from '@/nodes/generators/displacement';
import { buildGraph, type NodeSpec } from './graphSpec';

const STRAIGHT = { spineOnly: true, spread: 0, gravity: 0, curvature: 0, upDown: 0, noiseAmount: 0, earlyNoiseAmount: 0, straightness: 1, noiseTwist: 0, lean: 0 };
const EXT_STRAIGHT = { spineOnly: true, spread: 0, gravity: 0, curvature: 0, upDown: 0, noiseAmount: 0, earlyNoiseAmount: 0, straightness: 0, noiseTwist: 0 };

/** A straight 4 m trunk that always splits (Skin > Splits > Chance 1) plus one Extend-parent branch on each open end. */
export interface SplitSkeletons {
  trunk: Skeleton;
  ext: Skeleton;
}

/** Evaluates the split trunk graph (radius 0.25 m, 24 spine points) and returns the skeletons of the trunk and the extension. */
export async function splitSkeletons(trunkExtra: Record<string, unknown> = {}): Promise<SplitSkeletons> {
  const specs: NodeSpec[] = [
    { id: 'tree', type: 'output.tree', parent: null },
    {
      id: 'trunk',
      type: 'generator.trunk',
      parent: 'tree',
      params: { ...STRAIGHT, length: { value: 4, variance: 0 }, radius: { value: 0.25, variance: 0 }, splitsChance: 1, segments: 24, accuracy: 24, ...trunkExtra } as NodeSpec['params'],
    },
    { id: 'ext', type: 'generator.branch', parent: 'trunk', params: { ...EXT_STRAIGHT, number: 1, extendParent: 'any', extendCount: 1, knockout: 1 } as NodeSpec['params'] },
  ];
  const r = await new GraphEvaluator().evaluate(snapshotGraph(buildGraph(specs)), { seed: 1, lod: 0, token: new CancellationSource().token });
  const skeletonOf = (id: string): Skeleton => r.scene.skeletons.find((s) => s.nodeId === id)?.skeleton ?? emptySkeleton();
  return { trunk: skeletonOf('trunk'), ext: skeletonOf('ext') };
}

/** Height (z) of ring 0 of the crotch: the plain tube lies below it, the crotch and the halves above it. */
export function crotchStartZ(trunk: Skeleton): number {
  const [parentIdx, lobes] = [...findSplitLobes(trunk)][0] as [number, { side1: number; keep: number }];
  const t = transitionStart(trunk, trunk.branches[parentIdx] as Branch, trunk.branches[lobes.side1] as Branch, lobes.keep);
  return t.pos[2];
}

export interface EdgeStats {
  /** Distinct edges with both end points inside the zone. */
  edges: number;
  /** Median edge length in metres. */
  medianEdge: number;
  /** Median edge length in pattern periods. */
  medianPeriods: number;
}

/** Median length of the triangle edges whose two end points satisfy `inZone` (a test on the vertex height z). */
export function medianEdgeLength(mesh: MeshData, inZone: (z: number) => boolean, period: number): EdgeStats {
  const p = mesh.positions;
  const seen = new Set<number>();
  const lengths: number[] = [];
  const n = p.length / 3;
  const edge = (a: number, b: number): void => {
    if (!inZone(p[a * 3 + 2] as number) || !inZone(p[b * 3 + 2] as number)) return;
    const key = Math.min(a, b) * n + Math.max(a, b);
    if (seen.has(key)) return;
    seen.add(key);
    const l = Math.hypot((p[a * 3] as number) - (p[b * 3] as number), (p[a * 3 + 1] as number) - (p[b * 3 + 1] as number), (p[a * 3 + 2] as number) - (p[b * 3 + 2] as number));
    if (l > 1e-7) lengths.push(l);
  };
  for (let t = 0; t + 2 < mesh.indices.length; t += 3) {
    const a = mesh.indices[t] as number;
    const b = mesh.indices[t + 1] as number;
    const c = mesh.indices[t + 2] as number;
    edge(a, b);
    edge(b, c);
    edge(c, a);
  }
  lengths.sort((x, y) => x - y);
  const medianEdge = lengths.length > 0 ? (lengths[Math.floor(lengths.length / 2)] as number) : 0;
  return { edges: lengths.length, medianEdge, medianPeriods: medianEdge / period };
}

export interface SplitDensity {
  tube: EdgeStats;
  crotch: EdgeStats;
  half: EdgeStats;
  trunkMesh: MeshData;
  extMesh: MeshData;
  /** Median crotch edge / median tube edge. */
  ratio: number;
}

/** Meshes the split trunk and its extension and reports the median edge of the tube, the crotch and the half (extension) rings. */
export function splitDensity(sk: SplitSkeletons, opts: TubeOptions, period: number): SplitDensity {
  const base: TubeOptions = { ...opts, capEnd: false, capStart: false };
  const trunkMesh = buildTubeMesh(sk.trunk, base);
  const extMesh = buildTubeMesh(sk.ext, { ...base, parent: sk.trunk });
  const z0 = crotchStartZ(sk.trunk);
  const tube = medianEdgeLength(trunkMesh, (z) => z < z0 - 1e-4 && z > 0.05, period);
  const crotch = medianEdgeLength(trunkMesh, (z) => z > z0 + 1e-4, period);
  const half = medianEdgeLength(extMesh, () => true, period);
  return { tube, crotch, half, trunkMesh, extMesh, ratio: crotch.medianEdge / Math.max(1e-9, tube.medianEdge) };
}

export type DisplaceKind = 'bark' | 'noise' | 'material' | 'neutral';

/** A small tileable height image (the Height map of a material) for the Material source. */
export function syntheticHeightChain(): HeightField[] {
  const size = 64;
  const data = new Float32Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data[y * size + x] = 0.5 + 0.25 * Math.sin((x / size) * 12.566) + 0.25 * Math.cos((y / size) * 18.85);
  return [{ width: size, height: size, data }];
}

const paramsOf = (o: Record<string, string | number | boolean>): NodeParams => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));

/**
 * Mesher options exactly as the Trunk / Branch generator builds them for a displaced node: Bark (depth 0.2, Scale 0.08), Noise,
 * Material (the Noise subdivision rule, a synthetic height image) or Neutral (every amount 0). `over` overrides node parameters.
 */
export function generatorOptions(skeleton: Skeleton, kind: DisplaceKind, over: Record<string, string | number | boolean> = {}): TubeOptions {
  const source: Record<string, string | number | boolean> =
    kind === 'bark'
      ? { displaceSource: 'bark', barkDepth: 0.2, barkScale: 0.08 }
      : kind === 'neutral'
        ? { displaceSource: 'bark', barkDepth: 0 }
        : { displaceSource: 'noise', displaceRadial: 0.02, displaceDetail: 0.03 };
  const params = paramsOf({ ...source, ...over });
  const opts = tubeOptionsFromParams(params, 0, null, 'bark', 1, skeleton);
  if (kind !== 'material') return opts;
  const chain = syntheticHeightChain();
  const field = createBranchDisplacer({ ...branchDisplaceSpec(params, 0, chain), source: 'material', map: chain });
  return field ? { ...opts, displaceField: field } : opts;
}

/** Radial segments the mesher gives the splitting parent of `trunk` (its thickest radius sizes them, then they are made even). */
export function splitParentSides(trunk: Skeleton, opts: TubeOptions): number {
  const [parentIdx, lobes] = [...findSplitLobes(trunk)][0] as [number, { keep: number }];
  const b = trunk.branches[parentIdx] as Branch;
  let maxR = 0;
  for (let k = 0; k < lobes.keep; k++) maxR = Math.max(maxR, trunk.radius[b.start + k] as number);
  return effectiveSplitSides(Math.max(3, Math.round(opts.radialSegments(b.generation, maxR, parentIdx))));
}

const same = (p: Float32Array, a: number, b: number): boolean => p[a * 3] === p[b * 3] && p[a * 3 + 1] === p[b * 3 + 1] && p[a * 3 + 2] === p[b * 3 + 2];

/** `count` consecutive vertex ids starting at `first`. */
const block = (first: number, count: number): number[] => Array.from({ length: count }, (_, j) => first + j);

export interface BoundaryRings {
  /** Vertex ids of the last two plain-tube rings and of crotch rings 1 and 2 (crotch ring 0 IS the last tube ring: the vertices are shared). */
  tubeBefore: number[];
  tubeLast: number[];
  crotch1: number[];
  crotch2: number[];
}

/**
 * Finds the tube -> crotch boundary in the vertex list of a split trunk mesh built without caps: the tube writes `sides + 1` vertices
 * per ring (the last one repeats the first), the crotch then adds `sides` per ring from ring 1 on.
 */
export function boundaryRings(mesh: MeshData, sides: number): BoundaryRings {
  const V = sides + 1;
  const p = mesh.positions;
  const n = p.length / 3;
  let r = 1;
  while ((r + 1) * V <= n && same(p, r * V, r * V + sides)) r++;
  return { tubeBefore: block((r - 2) * V, sides), tubeLast: block((r - 1) * V, sides), crotch1: block(r * V, sides), crotch2: block(r * V + sides, sides) };
}

/** For every vertex of `a` the distance to the nearest vertex of `b` (metres). */
export function nearestDistances(mesh: MeshData, a: readonly number[], b: readonly number[]): number[] {
  const p = mesh.positions;
  return a.map((i) => Math.min(...b.map((k) => Math.hypot((p[i * 3] as number) - (p[k * 3] as number), (p[i * 3 + 1] as number) - (p[k * 3 + 1] as number), (p[i * 3 + 2] as number) - (p[k * 3 + 2] as number)))));
}
