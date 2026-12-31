import { beforeAll, describe, expect, it } from 'vitest';
import { CancellationSource } from '@/contracts/nodes';
import type { EvaluationSummary, SceneModel } from '@/contracts/engine';
import { GraphEvaluator, ParamSnapshotCache, changedNodeIds, collisionIsActive, nodeFingerprints, snapshotGraph } from '@/graph/engine';
import { registerDiscoveredNodes } from '@/graph/registry';
import { analyseScene, applyDynamicLod, defaultDynamicLodConfig } from '@/lod/dynamic';
import { createDefaultMaterialResolver } from '@/viewport/defaultMaterials';
import { SceneSync } from '@/viewport/sceneSync';
import { denseOakSpecs, editParam, loadThroughCodec } from '../helpers/incrementalProject';

beforeAll(() => registerDiscoveredNodes());

/** Phase table of one incremental edit. Printed for humans (AgentProgress/K06.md); only call counts are asserted. */
interface PhaseRow {
  phase: string;
  ms: number;
}

const ms = (t0: number): number => Math.round((performance.now() - t0) * 10) / 10;

async function profileEdit(): Promise<{ rows: PhaseRow[]; cold: EvaluationSummary; warm: EvaluationSummary; nodeCount: number; collision: boolean }> {
  const { model, seed } = loadThroughCodec(denseOakSpecs({ collision: true }));
  const evaluator = new GraphEvaluator();
  const params = new ParamSnapshotCache();
  const sync = new SceneSync(createDefaultMaterialResolver());
  const token = new CancellationSource().token;
  const cold = await evaluator.evaluate(snapshotGraph(model, params), { seed, lod: 0, token });
  sync.update(cold.scene);
  const fullPrints = nodeFingerprints(snapshotGraph(model, params));
  editParam(model, 'leaf', 'width', 0.33);
  const dragSnap = snapshotGraph(model, params);
  const drag = await evaluator.evaluate(dragSnap, { seed, lod: 0, token, collision: false, preview: true, interactive: { lod: 3, dirty: changedNodeIds(fullPrints, dragSnap) } });
  editParam(model, 'leaf', 'width', 0.37);
  let t = performance.now();
  const snap = snapshotGraph(model, params);
  const rows: PhaseRow[] = [{ phase: 'snapshot + param hash', ms: ms(t) }];
  const warm = await evaluator.evaluate(snap, { seed, lod: 0, token });
  const tm = warm.timing;
  rows.push({ phase: 'evaluate: prepare (topology, volumes, claims)', ms: Math.round(tm.prepareMs * 10) / 10 });
  rows.push({ phase: 'evaluate: cache keys + lookups', ms: Math.round(tm.keyMs * 10) / 10 });
  rows.push({ phase: `evaluate: nodes (${warm.evaluated} evaluated, ${warm.cached} cached)`, ms: Math.round(tm.nodesMs * 10) / 10 });
  rows.push({ phase: `drag preview total (${drag.evaluated} evaluated, no collision, LOD 3)`, ms: Math.round(drag.totalMs * 10) / 10 });
  rows.push({ phase: 'collision pass', ms: Math.round(tm.collisionMs * 10) / 10 });
  rows.push({ phase: 'assembleScene', ms: Math.round(tm.assembleMs * 10) / 10 });
  t = performance.now();
  const cfg = { ...defaultDynamicLodConfig(), enabled: true };
  const dyn = applyDynamicLod(warm.scene, analyseScene(warm.scene, seed), cfg, 0.5);
  rows.push({ phase: 'dynamic LOD (analyse + apply, when enabled)', ms: ms(t) });
  t = performance.now();
  sync.update(dyn);
  rows.push({ phase: 'viewport sync (dynamic LOD scene)', ms: ms(t) });
  t = performance.now();
  sync.update(warm.scene);
  rows.push({ phase: 'viewport sync (plain scene)', ms: ms(t) });
  return { rows, cold, warm, nodeCount: snap.nodes.length, collision: collisionIsActive(snap) };
}

describe('incremental evaluation profile (leaf slider on a ~100k triangle oak)', () => {
  it('re-evaluates one leaf node and reports where the time goes', async () => {
    const { rows, cold, warm, nodeCount, collision } = await profileEdit();
    const scene: SceneModel = warm.scene;
    console.info(`K06 bench: ${scene.stats.triangles} triangles, ${nodeCount} nodes, collision ${collision ? 'on' : 'off'}, cold ${cold.totalMs.toFixed(0)} ms\n${rows.map((r) => `${r.phase.padEnd(52)} ${String(r.ms).padStart(8)} ms`).join('\n')}`);
    expect(warm.evaluated).toBe(1);
    expect(warm.cached).toBe(nodeCount - 1);
    expect(scene.stats.triangles).toBeGreaterThan(20_000);
  }, 120_000);
});
