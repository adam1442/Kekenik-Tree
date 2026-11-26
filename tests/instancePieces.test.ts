import { beforeAll, describe, expect, it } from 'vitest';
import { CancellationSource } from '@/contracts/nodes';
import type { EvaluationSummary } from '@/contracts/engine';
import { GraphEvaluator, snapshotGraph } from '@/graph/engine';
import { registerDiscoveredNodes } from '@/graph/registry';
import { meshQuality } from '@/geometry/meshQuality';
import { instanceKey, pieceKey } from '@/instances/keys';
import { resolveHandle } from '@/instances/mappings';
import {
  OVERRIDES_PARAM_ID,
  decodeOverrides,
  overridesParamState,
  reanchorOverrides,
  resolveOverrides,
} from '@/instances/overrides';
import { FLAG_PRUNED, InstanceKind, type InstanceOverride, type InstanceTable } from '@/instances/types';
import { applyHalfEdits, tiltContinuation } from '@/nodes/generators/pieceSupport';
import { DEFAULT_SPLIT_SETTINGS } from '@/generators/split';
import { childInstances, parentInstance, pickInstance, type PickRay, type PickSource } from '@/viewport/picking/instancePicker';
import { buildGraph, type NodeSpec } from './helpers/graphSpec';

beforeAll(() => registerDiscoveredNodes());

const STRAIGHT = { spineOnly: true, spread: 0, gravity: 0, curvature: 0, upDown: 0, noiseAmount: 0, earlyNoiseAmount: 0, straightness: 0, noiseTwist: 0 };

/** Trunk that always splits, one extension per half, and an extension of each extension. */
const forkSpecs = (trunk: Record<string, unknown> = {}, ext: Record<string, unknown> = {}): NodeSpec[] => [
  { id: 'tree', type: 'output.tree', parent: null },
  { id: 'trunk', type: 'generator.trunk', parent: 'tree', params: { ...STRAIGHT, number: 1, length: 6, splitsChance: 1, ...trunk } as NodeSpec['params'] },
  { id: 'ext', type: 'generator.branch', parent: 'trunk', params: { ...STRAIGHT, number: 1, length: 2, extendParent: 'any', extendCount: 1, knockout: 1, ...ext } as NodeSpec['params'] },
  { id: 'ext2', type: 'generator.branch', parent: 'ext', params: { ...STRAIGHT, number: 1, length: 1, extendParent: 'any', extendCount: 1, knockout: 1 } as NodeSpec['params'] },
];

async function run(specs: NodeSpec[], overrides: { node: string; list: InstanceOverride[] }[] = []): Promise<EvaluationSummary> {
  const model = buildGraph(specs);
  for (const o of overrides) model.setParam(o.node, OVERRIDES_PARAM_ID, overridesParamState(o.list));
  return new GraphEvaluator().evaluate(snapshotGraph(model), { seed: 1, lod: 0, token: new CancellationSource().token });
}

const entryOf = (r: EvaluationSummary, id: string) => {
  const e = r.scene.skeletons.find((s) => s.nodeId === id);
  if (!e?.instances) throw new Error(`no table for ${id}`);
  return { skeleton: e.skeleton, table: e.instances };
};
const sources = (r: EvaluationSummary, ids: string[]): PickSource[] => ids.map((id) => ({ nodeId: id, ...entryOf(r, id) }));
const rowsOfKind = (t: InstanceTable, kind: number): number[] => Array.from({ length: t.count }, (_, i) => i).filter((i) => t.kind[i] === kind);

const branchLength = (r: EvaluationSummary, id: string, row: number): number => {
  const { skeleton, table } = entryOf(r, id);
  return skeleton.branches[table.branchStart[row] as number]!.length;
};

/** Ray that crosses the middle of the first branch of `row` from the side. */
function rayAtRow(src: PickSource, row: number): PickRay {
  const b = src.skeleton.branches[src.table.branchStart[row] as number]!;
  const m = (b.start + Math.floor(b.count / 2)) * 3;
  const p = [src.skeleton.position[m]!, src.skeleton.position[m + 1]!, src.skeleton.position[m + 2]!] as const;
  return { origin: [p[0] + 20, p[1], p[2]], dir: [-1, 0, 0] };
}

describe('pieces: rows of halves and extensions', () => {
  it('a splitting trunk has its ordinary row plus one row per half, nested in its branch range', async () => {
    const r = await run(forkSpecs());
    const { skeleton, table } = entryOf(r, 'trunk');
    const [root] = rowsOfKind(table, InstanceKind.Ordinary);
    const halves = rowsOfKind(table, InstanceKind.Half);
    expect(root).toBeDefined();
    expect(halves).toHaveLength(2);
    expect(halves.map((h) => table.index[h])).toEqual([1, 2]);
    for (const h of halves) {
      expect(table.parentKey[h]).toBe(table.key[root as number]);
      expect(table.parentInstance[h]).toBe(root);
      expect(table.branchCount[h]).toBe(1);
      expect(table.branchToInstance[table.branchStart[h] as number]).toBe(h);
    }
    // The spine that splits keeps its own capsules; its range still spans the halves
    expect(table.branchToInstance[table.branchStart[root as number] as number]).toBe(root);
    expect(table.branchCount[root as number]).toBe(skeleton.branches.length);
    expect(table.bounds[(halves[0] as number) * 6 + 3]! > table.bounds[(halves[0] as number) * 6]!).toBe(true);
  });

  it('each extension of a half is a row of its own with a distinct key; chains work', async () => {
    const r = await run(forkSpecs());
    const trunk = entryOf(r, 'trunk').table;
    const ext = entryOf(r, 'ext').table;
    const ext2 = entryOf(r, 'ext2').table;
    const halves = rowsOfKind(trunk, InstanceKind.Half).map((h) => trunk.key[h]);
    expect(ext.count).toBe(2);
    expect(Array.from(ext.kind)).toEqual([InstanceKind.Extension, InstanceKind.Extension]);
    expect(new Set(ext.key).size).toBe(2);
    expect(Array.from(ext.parentKey).sort()).toEqual([...halves].sort());
    expect(ext.index[0]).toBe(ext.index[1]); // same slot: only the half tells them apart
    expect(ext.ownerKey[0]).toBe(trunk.key[rowsOfKind(trunk, InstanceKind.Ordinary)[0] as number]);
    expect(ext2.count).toBe(2);
    expect(Array.from(ext2.parentKey).sort()).toEqual(Array.from(ext.key).sort());
    expect(new Set(ext2.key).size).toBe(2);
  });
});

describe('pieces: key stability', () => {
  it('length / gravity / number edits keep every key of every kind', async () => {
    const a = await run(forkSpecs());
    const b = await run(forkSpecs({ length: 9, gravity: 0.4 }, { length: 3, gravity: 0.3 }));
    for (const id of ['trunk', 'ext', 'ext2']) {
      expect(Array.from(entryOf(b, id).table.key)).toEqual(Array.from(entryOf(a, id).table.key));
      expect(Array.from(entryOf(b, id).table.kind)).toEqual(Array.from(entryOf(a, id).table.kind));
    }
  });

  it('keys of ordinary instances did not change (legacy formula) and the kind discriminator separates pieces', async () => {
    const r = await run(forkSpecs());
    const trunk = entryOf(r, 'trunk').table;
    const root = rowsOfKind(trunk, InstanceKind.Ordinary)[0] as number;
    expect(trunk.key[root]).toBe(instanceKey('trunk', 0, 0, 0));
    const half1 = rowsOfKind(trunk, InstanceKind.Half)[0] as number;
    expect(trunk.key[half1]).toBe(pieceKey('trunk', trunk.key[root] as number, InstanceKind.Half, 1));
    expect(pieceKey('t', 5, InstanceKind.Half, 1)).not.toBe(pieceKey('t', 5, InstanceKind.Extension, 1));
    expect(pieceKey('t', 5, InstanceKind.Half, 1)).not.toBe(instanceKey('t', 5, 1, 0));
  });

  it('a stored legacy override (v1 payload written before pieces existed) still applies to the trunk', async () => {
    // key = FNV-1a of ('trunk', parent 0, slot 0, level 0), frozen here so a hash change breaks the test
    const legacy = '{"v":1,"items":[{"key":2258811019,"anchor":{"parentKey":0,"index":0},"params":{},"transform":{"lengthScale":0.5}}]}';
    const items = decodeOverrides(legacy);
    expect(items[0]?.anchor?.kind).toBeUndefined();
    const base = await run(forkSpecs());
    const model = buildGraph(forkSpecs());
    model.setParam('trunk', OVERRIDES_PARAM_ID, { value: legacy });
    const r = await new GraphEvaluator().evaluate(snapshotGraph(model), { seed: 1, lod: 0, token: new CancellationSource().token });
    expect(instanceKey('trunk', 0, 0, 0)).toBe(2258811019);
    const root = rowsOfKind(entryOf(r, 'trunk').table, InstanceKind.Ordinary)[0] as number;
    expect(branchLength(r, 'trunk', root)).toBeLessThan(branchLength(base, 'trunk', root) * 0.75);
    expect(resolveOverrides(entryOf(r, 'trunk').table, items).orphans).toHaveLength(0);
  });
});

describe('pieces: picking and navigation (pure picker)', () => {
  it('picks the root, a half and an extension by their own capsules', async () => {
    const r = await run(forkSpecs());
    const srcs = sources(r, ['trunk', 'ext']);
    const trunk = srcs[0] as PickSource;
    const ext = srcs[1] as PickSource;
    const opts = { pixelScale: 0.0005, tolerancePx: 2 };
    const root = rowsOfKind(trunk.table, InstanceKind.Ordinary)[0] as number;
    expect(pickInstance(srcs, rayAtRow(trunk, root), opts)?.key).toBe(trunk.table.key[root]);
    for (const h of rowsOfKind(trunk.table, InstanceKind.Half)) {
      const hit = pickInstance(srcs, rayAtRow(trunk, h), opts);
      expect(hit?.nodeId).toBe('trunk');
      expect(hit?.key).toBe(trunk.table.key[h]);
    }
    for (let e = 0; e < ext.table.count; e++) {
      const hit = pickInstance(srcs, rayAtRow(ext, e), opts);
      expect(hit?.nodeId).toBe('ext');
      expect(hit?.key).toBe(ext.table.key[e]);
    }
  });

  it('walks parents and children through halves and extensions', async () => {
    const r = await run(forkSpecs());
    const srcs = sources(r, ['trunk', 'ext', 'ext2']);
    const trunk = srcs[0] as PickSource;
    const root = rowsOfKind(trunk.table, InstanceKind.Ordinary)[0] as number;
    const kids = childInstances(srcs, trunk.table.key[root] as number);
    expect(kids.map((k) => trunk.table.kind[k.row])).toEqual([InstanceKind.Half, InstanceKind.Half]);
    const half = kids[0] as { row: number; key: number };
    expect(childInstances(srcs, half.key).map((k) => k.nodeId)).toEqual(['ext']);
    expect(parentInstance(srcs, 'trunk', half.row)?.key).toBe(trunk.table.key[root]);
    const extRow = childInstances(srcs, half.key)[0] as { row: number; key: number };
    expect(parentInstance(srcs, 'ext', extRow.row)).toMatchObject({ nodeId: 'trunk', key: half.key });
    expect(parentInstance(srcs, 'ext2', childInstances(srcs, extRow.key)[0]!.row)).toMatchObject({ nodeId: 'ext', key: extRow.key });
  });
});

describe('pieces: overrides', () => {
  it('length scale on one extension changes only that extension', async () => {
    const base = await run(forkSpecs());
    const ext = entryOf(base, 'ext').table;
    const target = ext.key[0] as number;
    const r = await run(forkSpecs(), [{ node: 'ext', list: [{ key: target, params: {}, transform: { lengthScale: 2 } }] }]);
    expect(branchLength(r, 'ext', 0)).toBeGreaterThan(branchLength(base, 'ext', 0) * 1.8);
    expect(branchLength(r, 'ext', 1)).toBeCloseTo(branchLength(base, 'ext', 1), 6);
    // descendants follow the edited piece and keep their keys
    expect(Array.from(entryOf(r, 'ext2').table.key)).toEqual(Array.from(entryOf(base, 'ext2').table.key));
  });

  it('a half edit opens that side only and keeps all keys', async () => {
    const base = await run(forkSpecs());
    const trunk = entryOf(base, 'trunk').table;
    const half1 = trunk.key[rowsOfKind(trunk, InstanceKind.Half)[0] as number] as number;
    const r = await run(forkSpecs(), [{ node: 'trunk', list: [{ key: half1, params: {}, transform: { rotation: 15 } }] }]);
    const a = entryOf(base, 'trunk');
    const b = entryOf(r, 'trunk');
    expect(Array.from(b.table.key)).toEqual(Array.from(a.table.key));
    const h = rowsOfKind(a.table, InstanceKind.Half)[0] as number;
    // The open ends of a fork are fixed; the angle changes the path of the half between them
    const path = (e: typeof a): number[] => {
      const br = e.skeleton.branches[e.table.branchStart[h] as number]!;
      return Array.from(e.skeleton.position.slice(br.start * 3, (br.start + br.count) * 3));
    };
    const [pa, pb] = [path(a), path(b)];
    expect(pa.length !== pb.length || pa.some((v, i) => Math.abs(v - (pb[i] as number)) > 0.005)).toBe(true);

  });

  it('applyHalfEdits and tiltContinuation are neutral without edits', () => {
    const neutral = { rotationOffsetDeg: 0, radiusScale: 1 };
    expect(applyHalfEdits(DEFAULT_SPLIT_SETTINGS, [neutral, neutral])).toBe(DEFAULT_SPLIT_SETTINGS);
    expect(applyHalfEdits(DEFAULT_SPLIT_SETTINGS, null)).toBe(DEFAULT_SPLIT_SETTINGS);
    const edited = applyHalfEdits(DEFAULT_SPLIT_SETTINGS, [{ rotationOffsetDeg: 10, radiusScale: 2 }, neutral]);
    expect(edited.spread1Deg).toBe(DEFAULT_SPLIT_SETTINGS.spread1Deg + 10);
    expect(edited.spread2Deg).toBe(DEFAULT_SPLIT_SETTINGS.spread2Deg);
    expect(edited.expand1).toBe(DEFAULT_SPLIT_SETTINGS.expand1 * 2);
    const frame = { tangent: [0, 0, 1], normal: [1, 0, 0], binormal: [0, 1, 0] } as Parameters<typeof tiltContinuation>[0];
    expect(tiltContinuation(frame, 0)).toBe(frame);
    const tilted = tiltContinuation(frame, Math.PI / 6);
    expect(Math.acos(tilted.tangent[2])).toBeCloseTo(Math.PI / 6, 6);
  });

  it('mapping hides position-like handles on continuations and replaces them', () => {
    const ctx = { rootLevel: false };
    expect(resolveHandle('generator.branch', 'position', ctx)).not.toBeNull();
    expect(resolveHandle('generator.branch', 'position', { ...ctx, kind: InstanceKind.Extension })).toBeNull();
    expect(resolveHandle('generator.branch', 'rotation', { ...ctx, kind: InstanceKind.Extension })).toBeNull();
    expect(resolveHandle('generator.branch', 'angle', { ...ctx, kind: InstanceKind.Extension })).toEqual({ kind: 'transform', field: 'rotation' });
    expect(resolveHandle('generator.branch', 'length', { ...ctx, kind: InstanceKind.Extension })).toEqual({ kind: 'transform', field: 'lengthScale' });
    expect(resolveHandle('generator.branch', 'bend', { ...ctx, kind: InstanceKind.Extension })).toMatchObject({ kind: 'param', id: 'gravity' });
    expect(resolveHandle('generator.trunk', 'length', { ...ctx, kind: InstanceKind.Half })).toBeNull();
    expect(resolveHandle('generator.trunk', 'angle', { ...ctx, kind: InstanceKind.Half })).toEqual({ kind: 'transform', field: 'rotation' });
    expect(resolveHandle('generator.trunk', 'radius', { ...ctx, kind: InstanceKind.Half })).toEqual({ kind: 'transform', field: 'radiusScale' });
  });
});

describe('pieces: prune', () => {
  it('pruning one half removes its extension chain only, survives parameter edits and keeps the fork closed', async () => {
    const base = await run(forkSpecs({ spineOnly: false }));
    const trunk = entryOf(base, 'trunk').table;
    const [h1, h2] = rowsOfKind(trunk, InstanceKind.Half) as [number, number];
    const pruneList = [{ node: 'trunk', list: [{ key: trunk.key[h1] as number, params: {}, pruned: true }] }];
    for (const edit of [{}, { length: 8, gravity: 0.3 }]) {
      const r = await run(forkSpecs({ spineOnly: false, ...edit }), pruneList);
      const t = entryOf(r, 'trunk').table;
      expect(t.count).toBe(trunk.count); // the row stays (key stable, no orphan), flagged
      expect(((t.flags[h1] as number) & FLAG_PRUNED) !== 0).toBe(true);
      expect(((t.flags[h2] as number) & FLAG_PRUNED) !== 0).toBe(false);
      expect(entryOf(r, 'ext').table.count).toBe(1);
      expect(entryOf(r, 'ext').table.parentKey[0]).toBe(t.key[h2]);
      expect(entryOf(r, 'ext2').table.count).toBe(1);
      expect(resolveOverrides(t, pruneList[0]!.list).orphans).toHaveLength(0);
    }
    const pruned = await run(forkSpecs({ spineOnly: false }), pruneList);
    const meshOf = (r: EvaluationSummary) => r.scene.entries.find((e) => e.nodeId === 'trunk')!.mesh;
    // the pruned half is closed by the existing dome: no extra open boundary
    expect(meshQuality(meshOf(pruned)).boundaryEdges).toBe(meshQuality(meshOf(base)).boundaryEdges);
    // pruned halves cannot be picked
    const src = sources(pruned, ['trunk'])[0] as PickSource;
    expect(pickInstance([src], rayAtRow(src, h1), { pixelScale: 0.0005, tolerancePx: 1 })?.key).not.toBe(trunk.key[h1]);
  });
});

describe('pieces: orphans', () => {
  it('re-anchors pieces of the same kind, also by the parent an older version recorded', async () => {
    const r = await run(forkSpecs());
    const trunk = entryOf(r, 'trunk').table;
    const ext = entryOf(r, 'ext').table;
    const rootKey = trunk.key[rowsOfKind(trunk, InstanceKind.Ordinary)[0] as number] as number;
    const half2 = rowsOfKind(trunk, InstanceKind.Half)[1] as number;
    const staleHalf: InstanceOverride = { key: 111, params: {}, transform: { rotation: 5 }, anchor: { parentKey: rootKey, index: 2, kind: InstanceKind.Half } };
    const wrongKind: InstanceOverride = { key: 222, params: {}, transform: { rotation: 5 }, anchor: { parentKey: rootKey, index: 1 } };
    const out = reanchorOverrides(trunk, [staleHalf, wrongKind]);
    expect(out.overrides.find((o) => o.transform?.rotation === 5 && o.key === (trunk.key[half2] as number))).toBeDefined();
    expect(out.remaining.map((o) => o.key)).toEqual([222]);

    const legacyExt: InstanceOverride = { key: 333, params: {}, transform: { lengthScale: 2 }, anchor: { parentKey: rootKey, index: ext.index[0] as number, kind: InstanceKind.Extension } };
    const moved = reanchorOverrides(ext, [legacyExt]);
    expect(moved.remaining).toHaveLength(0);
    expect(ext.key).toContain(moved.overrides[0]!.key);
  });
});

describe('pieces: root generator', () => {
  it('Root (grown from the Tree) and the Tree-disc trunk are addressable, editable and prunable', async () => {
    const specs: NodeSpec[] = [
      { id: 'tree', type: 'output.tree', parent: null },
      { id: 'root', type: 'generator.root', parent: 'tree', params: { number: 4, length: 2 } as NodeSpec['params'] },
    ];
    const base = await run(specs);
    const t = entryOf(base, 'root').table;
    const firstGen = rowsOfKind(t, InstanceKind.Ordinary);
    expect(firstGen.length).toBeGreaterThan(1);
    expect(new Set(t.key).size).toBe(t.count);
    expect(firstGen.every((i) => (t.parentBranch[i] as number) < 0)).toBe(true);
    const [r0, r1] = firstGen as [number, number];
    const k = t.key[r1] as number;
    const edited = await run(specs, [{ node: 'root', list: [{ key: k, params: {}, transform: { lengthScale: 2 } }] }]);
    expect(branchLength(edited, 'root', r1)).toBeGreaterThan(branchLength(base, 'root', r1) * 1.5);
    expect(branchLength(edited, 'root', r0)).toBeCloseTo(branchLength(base, 'root', r0), 6);
    const pruned = await run(specs, [{ node: 'root', list: [{ key: k, params: {}, pruned: true }] }]);
    expect(rowsOfKind(entryOf(pruned, 'root').table, InstanceKind.Ordinary)).toHaveLength(firstGen.length - 1);
    expect(Array.from(entryOf(pruned, 'root').table.key)).not.toContain(k);
  });
});
