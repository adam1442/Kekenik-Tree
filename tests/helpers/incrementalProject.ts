import { decodeProject, encodeProject } from '@/app/project/codec';
import { createProjectFile, defaultMeta } from '@/app/project/format';
import type { ParamValue } from '@/contracts/params';
import { GraphModel } from '@/graph/model/graphModel';
import { buildGraph, type NodeSpec } from './graphSpec';
import { REFERENCE_GRAPHS } from './referenceGraphs';

/** The oak reference plant with denser branching and more leaves per twig (about 100k triangles). */
export function denseOakSpecs(opts: { collision?: boolean } = {}): NodeSpec[] {
  return (REFERENCE_GRAPHS.oak_broadleaf as NodeSpec[]).map((s) => {
    if (s.id === 'tree' && opts.collision) return { ...s, params: { ...s.params, leafCollision: 'medium' } };
    if (s.id === 'small') return { ...s, params: { ...s.params, phyllotaxyLimit: 14 } };
    if (s.id === 'leaf') return { ...s, params: { ...s.params, number: 14 } };
    return s;
  });
}

/** Build a graph from specs and bring it back through the project codec, exactly like File > Open does. */
export function loadThroughCodec(specs: NodeSpec[], seed = 11): { model: GraphModel; seed: number } {
  const source = buildGraph(specs);
  const file = createProjectFile({ name: 'Incremental', graph: source.toJSON(), meta: defaultMeta(seed), seed });
  const back = decodeProject(encodeProject(file, { compress: true }));
  const model = new GraphModel();
  model.load(back.graph);
  return { model, seed: back.settings.seed };
}

/** Change the value of one parameter in place (the way a slider does). */
export function editParam(model: GraphModel, nodeId: string, paramId: string, value: ParamValue): void {
  const cur = model.getNode(nodeId)?.params[paramId];
  if (!cur) throw new Error(`Unknown param ${nodeId}.${paramId}`);
  model.setParam(nodeId, paramId, { ...cur, value });
}
