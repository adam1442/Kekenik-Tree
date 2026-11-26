import { beforeAll, describe, expect, it } from 'vitest';
import { UndoStack } from '@/app/commands/undoStack';
import type { AppEvents } from '@/app/context';
import { EngineHost } from '@/app/engineHost';
import { GraphSession } from '@/app/graphSession';
import { addPass, emptyRunStats, formatRunStats } from '@/app/runStats';
import { createAppStore } from '@/app/state';
import type { EvaluationSummary } from '@/contracts/engine';
import { CancellationSource } from '@/contracts/nodes';
import { EventBus } from '@/core/eventBus';
import { GraphEvaluator, ParamSnapshotCache, changedNodeIds, downstreamOf, hashPortValue, nodeFingerprints, snapshotGraph } from '@/graph/engine';
import type { GraphModel } from '@/graph/model/graphModel';
import { registerDiscoveredNodes } from '@/graph/registry';
import { analyseScene, applyDynamicLod, defaultDynamicLodConfig } from '@/lod/dynamic';
import { createDefaultMaterialResolver } from '@/viewport/defaultMaterials';
import { SceneSync } from '@/viewport/sceneSync';
import { denseOakSpecs, editParam, loadThroughCodec } from './helpers/incrementalProject';
import type { NodeSpec } from './helpers/graphSpec';

beforeAll(() => registerDiscoveredNodes());

/** A lighter plant than the benchmark's: the same four generators, fewer branches. */
const lightOak = (opts: { collision?: boolean } = {}): NodeSpec[] =>
  denseOakSpecs(opts).map((s) => (s.id === 'small' ? { ...s, params: { ...s.params, phyllotaxyLimit: 5 } } : s.id === 'leaf' ? { ...s, params: { ...s.params, number: 4 } } : s));

const token = new CancellationSource().token;
const evalWith = (ev: GraphEvaluator, model: GraphModel, pc: ParamSnapshotCache, seed: number, extra = {}): Promise<EvaluationSummary> => ev.evaluate(snapshotGraph(model, pc), { seed, lod: 0, token, ...extra });

/** Byte-level fingerprint of everything the viewport and the exporters receive. */
const sceneFingerprint = (s: EvaluationSummary): string[] => s.scene.entries.map((e) => `${e.nodeId}|${e.rev.length > 0 ? 'rev' : ''}|${hashPortValue({ kind: 'Mesh', value: e.mesh })}`).sort();

describe('incremental evaluation: which nodes run', () => {
  it('editing a leaf evaluates only the leaf; a middle node evaluates it and its descendants; the Tree evaluates all', async () => {
    const { model, seed } = loadThroughCodec(lightOak());
    const ev = new GraphEvaluator();
    const pc = new ParamSnapshotCache();
    const cold = await evalWith(ev, model, pc, seed);
    const total = cold.evaluated;
    expect(total).toBe(5);
    editParam(model, 'leaf', 'width', 0.31);
    const leaf = await evalWith(ev, model, pc, seed);
    expect([leaf.evaluated, leaf.cached]).toEqual([1, total - 1]);
    editParam(model, 'small', 'length', 1.9);
    const mid = await evalWith(ev, model, pc, seed);
    expect([mid.evaluated, mid.cached]).toEqual([2, total - 2]);
    editParam(model, 'tree', 'radius', 7);
    const tree = await evalWith(ev, model, pc, seed);
    expect(tree.evaluated).toBe(total);
  }, 60_000);

  it('an unchanged graph is fully cached', async () => {
    const { model, seed } = loadThroughCodec(lightOak());
    const ev = new GraphEvaluator();
    const pc = new ParamSnapshotCache();
    await evalWith(ev, model, pc, seed);
    const again = await evalWith(ev, model, pc, seed);
    expect([again.evaluated, again.cached]).toEqual([0, 5]);
  }, 60_000);

  it('a drag preview re-runs only the dirty nodes (at the coarse LOD) and reuses every other full-detail result', async () => {
    const { model, seed } = loadThroughCodec(lightOak());
    const ev = new GraphEvaluator();
    const pc = new ParamSnapshotCache();
    const full = await evalWith(ev, model, pc, seed);
    const prints = nodeFingerprints(snapshotGraph(model, pc));
    editParam(model, 'small', 'length', 1.7);
    const snap = snapshotGraph(model, pc);
    const dirty = changedNodeIds(prints, snap);
    expect([...dirty]).toEqual(['small']);
    expect([...downstreamOf(snap, dirty)].sort()).toEqual(['leaf', 'small']);
    const preview = await ev.evaluate(snap, { seed, lod: 0, token, collision: false, preview: true, interactive: { lod: 3, dirty } });
    expect([preview.evaluated, preview.cached]).toEqual([2, 3]);
    const sameTrunk = (e: { nodeId: string; rev: string }): string => `${e.nodeId}:${e.rev}`;
    expect(preview.scene.entries.filter((e) => e.nodeId === 'trunk' || e.nodeId === 'big').map(sameTrunk)).toEqual(full.scene.entries.filter((e) => e.nodeId === 'trunk' || e.nodeId === 'big').map(sameTrunk));
    // The full pass after the release is identical to a cold evaluation of the same graph.
    const refined = await ev.evaluate(snap, { seed, lod: 0, token });
    const fresh = await new GraphEvaluator().evaluate(snap, { seed, lod: 0, token });
    expect(sceneFingerprint(refined)).toEqual(sceneFingerprint(fresh));
  }, 60_000);
});

describe('incremental evaluation: determinism', () => {
  it('five different edits give the same bytes as a cold evaluation (collision pass on)', async () => {
    const { model, seed } = loadThroughCodec(lightOak({ collision: true }));
    const ev = new GraphEvaluator();
    const pc = new ParamSnapshotCache();
    await evalWith(ev, model, pc, seed);
    const edits: [string, string, number][] = [
      ['leaf', 'width', 0.4],
      ['leaf', 'leafBend', 0.3],
      ['small', 'length', 1.6],
      ['big', 'radius', 0.11],
      ['trunk', 'length', 8.1],
    ];
    for (const [node, param, value] of edits) {
      editParam(model, node, param, value);
      const incremental = await evalWith(ev, model, pc, seed);
      const cold = await evalWith(new GraphEvaluator(), model, new ParamSnapshotCache(), seed);
      expect(sceneFingerprint(incremental), `${node}.${param}`).toEqual(sceneFingerprint(cold));
      expect(incremental.scene.stats.triangles).toBe(cold.scene.stats.triangles);
    }
  }, 120_000);
});

describe('incremental evaluation: scene diff', () => {
  it('unchanged entries keep their mesh object, revision and viewport geometry', async () => {
    const { model, seed } = loadThroughCodec(lightOak());
    const ev = new GraphEvaluator();
    const pc = new ParamSnapshotCache();
    const sync = new SceneSync(createDefaultMaterialResolver());
    const first = await evalWith(ev, model, pc, seed);
    sync.update(first.scene);
    const geometries = new Map(first.scene.entries.map((e) => [e.nodeId, sync.getMesh(e.nodeId)?.geometry]));
    editParam(model, 'leaf', 'width', 0.45);
    const second = await evalWith(ev, model, pc, seed);
    expect(sync.update(second.scene)).toBe(true);
    for (const e of second.scene.entries) {
      const before = first.scene.entries.find((x) => x.nodeId === e.nodeId);
      if (e.nodeId === 'leaf') {
        expect(e.rev).not.toBe(before?.rev);
        continue;
      }
      expect(e.mesh).toBe(before?.mesh);
      expect(e.rev).toBe(before?.rev);
      expect(sync.getMesh(e.nodeId)?.geometry).toBe(geometries.get(e.nodeId));
    }
    // Re-applying an identical scene touches nothing.
    expect(sync.update(second.scene)).toBe(false);
  }, 60_000);

  it('Dynamic LOD returns the same entry objects for the same scene and value', async () => {
    const { model, seed } = loadThroughCodec(lightOak());
    const scene = (await evalWith(new GraphEvaluator(), model, new ParamSnapshotCache(), seed)).scene;
    const cfg = { ...defaultDynamicLodConfig(), enabled: true };
    const m = analyseScene(scene, seed);
    const a = applyDynamicLod(scene, m, cfg, 0.5);
    const b = applyDynamicLod(scene, m, cfg, 0.5);
    expect(b.entries.map((e) => e.mesh)).toEqual(a.entries.map((e) => e.mesh));
    a.entries.forEach((e, i) => expect(b.entries[i]).toBe(e));
    expect(applyDynamicLod(scene, m, cfg, 0.8).entries.some((e, i) => e.rev !== a.entries[i]?.rev)).toBe(true);
  }, 60_000);
});

describe('run statistics', () => {
  it('sums the passes and prints every phase', async () => {
    const { model, seed } = loadThroughCodec(lightOak());
    const pass = await evalWith(new GraphEvaluator(), model, new ParamSnapshotCache(), seed);
    expect(pass.timing.nodesMs).toBeGreaterThan(0);
    const stats = emptyRunStats(false);
    addPass(stats, pass);
    addPass(stats, pass);
    expect(stats.passes).toBe(2);
    expect(stats.evaluated).toBe(pass.evaluated * 2);
    const text = formatRunStats(stats);
    expect(text).toContain('Nodes: 10 evaluated');
    expect(text.split('\n')).toHaveLength(8);
    expect(formatRunStats(emptyRunStats(true), ' | ')).toContain('Preview (drag)');
  }, 60_000);
});

describe('EngineHost during a slider drag', () => {
  it('runs a coarse preview while gesturing, then the full pass on release', async () => {
    const store = createAppStore();
    const events = new EventBus<AppEvents>();
    const { model } = loadThroughCodec(lightOak());
    const graph = new GraphSession({ store, undo: new UndoStack(store), appEvents: events, notify: () => undefined, initialGraph: (m) => m.load(model.toJSON()) });
    const engine = new EngineHost({ store, graph, events });
    engine.settings.progressive = false;
    engine.settings.dragSettleMs = 60_000;
    const full = await engine.run();
    expect(full?.preview).toBe(false);
    expect(graph.gesturing).toBe(false);
    graph.setParam('leaf', 'width', { value: 0.5 }, true);
    expect(graph.gesturing).toBe(true);
    const drag = await engine.run();
    expect(drag?.preview).toBe(true);
    expect(engine.lastRun?.interactive).toBe(true);
    expect(drag?.evaluated).toBe(1);
    expect(store.get().stats.runDetail).toContain('Preview (drag)');
    let ended = 0;
    graph.events.on('gestureEnded', () => (ended += 1));
    graph.endGesture();
    expect([ended, graph.gesturing]).toEqual([1, false]);
    const release = await engine.run();
    expect(release?.preview).toBe(false);
    expect(engine.lastRun?.interactive).toBe(false);
    engine.dispose();
  }, 60_000);
});
