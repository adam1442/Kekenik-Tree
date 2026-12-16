import { CancellationSource } from '@/contracts/nodes';
import { emptyMeshData, type MeshData } from '@/contracts/mesh';
import { GraphEvaluator, snapshotGraph } from '@/graph/engine';
import { summarizeUv, type UvSummary } from '@/geometry/uvMetrics';
import { buildGraph, type NodeSpec } from './graphSpec';

/** Branch-mesh scenarios of K13: every scenario is a Tree > Trunk (> Branch) graph, measured with `summarizeUv`. */
/** Taper compensation is the K13 fix under test (it is off by default). */
const STRAIGHT = { uvTaperTiles: true, spread: 0, gravity: 0, curvature: 0, upDown: 0, noiseAmount: 0, earlyNoiseAmount: 0, straightness: 0, noiseTwist: 0 };

type Params = NonNullable<NodeSpec['params']>;

const tree = (): NodeSpec => ({ id: 'tree', type: 'output.tree', parent: null });
const trunk = (extra: Record<string, unknown> = {}): NodeSpec => ({ id: 'trunk', type: 'generator.trunk', parent: 'tree', params: { ...STRAIGHT, lean: 0, ...extra } as Params });
const branch = (extra: Record<string, unknown> = {}): NodeSpec => ({
  id: 'branch',
  type: 'generator.branch',
  parent: 'trunk',
  params: { ...STRAIGHT, mode: 'absolute', number: 4, length: 2, radius: 0.08, ...extra } as Params,
});

export interface UvScenario {
  name: string;
  /** Node whose mesh is measured. */
  node: string;
  specs: NodeSpec[];
}

export const UV_SCENARIOS: readonly UvScenario[] = [
  { name: 'strong taper trunk', node: 'trunk', specs: [tree(), trunk({ length: 10, radius: 0.4, taper: 1 })] },
  { name: 'thin high branches', node: 'branch', specs: [tree(), trunk({ length: 8, radius: 0.3 }), branch({ radius: 0.025, length: 1.5, taper: 1 })] },
  { name: 'welded children', node: 'branch', specs: [tree(), trunk({ length: 8, radius: 0.3 }), branch({ weldEnabled: true, radius: 0.1, length: 3 })] },
  { name: 'forks (crotch and halves)', node: 'trunk', specs: [tree(), trunk({ length: 6, radius: 0.3, splitsChance: 1, taper: 0.3 })] },
  { name: 'buttress trunk', node: 'trunk', specs: [tree(), trunk({ length: 8, radius: 0.35, buttressCount: 5, buttressHeight: 2 })] },
  { name: 'displaced bark', node: 'trunk', specs: [tree(), trunk({ length: 6, radius: 0.3, displaceRadial: 0.05, displaceLength: 0.05 })] },
];

/** Evaluates a scenario and returns the mesh of its measured node. */
export async function scenarioMesh(s: UvScenario, seed = 1): Promise<MeshData> {
  const r = await new GraphEvaluator().evaluate(snapshotGraph(buildGraph([...s.specs])), { seed, lod: 0, token: new CancellationSource().token });
  return r.scene.entries.find((e) => e.nodeId === s.node)?.mesh ?? emptyMeshData();
}

export async function measureScenario(s: UvScenario, textureSize = 1024): Promise<UvSummary> {
  return summarizeUv(await scenarioMesh(s), { textureSize });
}
