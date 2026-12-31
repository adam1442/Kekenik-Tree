import type { AppContext } from '@/app/context';
import type { ParamDef, ParamState } from '@/contracts/params';
import type { GraphNode } from '@/graph/model/types';
import { OverrideEditor } from '@/instances/editor';
import { displayParamState, offsetDef, overrideFromEdit } from '@/instances/offsets';
import { applyParamOverrides, resolveOverrides } from '@/instances/overrides';
import type { InstanceOverride, InstanceRef } from '@/instances/types';

/**
 * Node-mode view of the Properties inspector. Rows show OFFSETS (0 for an untouched instance; several selected
 * instances with different offsets show the mixed marker) and edits become offsets of every selected instance, added to
 * the generator result (never touching the procedural params). `effective` is the node with the primary instance's
 * overrides applied: it only drives visibility conditions and the header. Edited rows are flagged and reset one by one.
 */
export interface NodeModeView {
  nodeId: string;
  refs: InstanceRef[];
  /** The node with the primary instance's overrides applied (what the rows display). */
  effective(node: GraphNode): GraphNode;
  /** Row definition in offset mode (symmetric range, default 0). */
  displayDef(def: ParamDef): ParamDef;
  /** One displayed state per selected instance (feed `computeMixedParamState`). */
  states(def: ParamDef, node: GraphNode): ParamState[];
  /** True when any selected instance overrides the parameter. */
  overridden(paramId: string): boolean;
  apply(def: ParamDef, patch: Partial<ParamState>, merge: boolean): void;
  reset(paramId: string): void;
  /** Reset node: remove every edit of the selected instances. */
  clearAll(): void;
  overrideCount(): number;
  orphanCount(): number;
  prunedKeys(): number[];
}

export function getNodeModeView(app: AppContext, editor: OverrideEditor): NodeModeView | null {
  const s = app.store.get();
  if (s.editMode !== 'node' || s.instanceSelection.length === 0) return null;
  const sel = app.graph.getSelection();
  if (sel.length !== 1) return null;
  const nodeId = sel[0] as string;
  const refs = s.instanceSelection.filter((r) => r.nodeId === nodeId);
  if (refs.length === 0) return null;
  const primary = refs[refs.length - 1] as InstanceRef;
  const override = (): InstanceOverride | undefined => editor.get(primary);
  return {
    nodeId,
    refs,
    effective(node) {
      const o = override();
      return o && Object.keys(o.params).length > 0 ? { ...node, params: applyParamOverrides(node.params, o.params) } : node;
    },
    displayDef: offsetDef,
    states: (def, node) => refs.map((r) => displayParamState(def, node.params[def.id], editor.get(r)?.params[def.id])),
    overridden: (id) => refs.some((r) => editor.get(r)?.params[id] !== undefined),
    apply(def, patch, merge) {
      const entry = overrideFromEdit(def, patch);
      if (!entry) {
        app.notify('Only numbers, curves, switches and lists of options can be edited per node.');
        return;
      }
      editor.setParamEntry(refs, def.id, entry, merge);
    },
    reset: (id) => editor.resetParam(refs, id),
    clearAll: () => editor.clear(nodeId, refs.map((r) => r.key)),
    overrideCount: () => editor.list(nodeId).length,
    orphanCount: () => resolveOverrides(editor.table(nodeId), editor.list(nodeId)).orphans.length,
    prunedKeys: () => Array.from(editor.table(nodeId)?.pruned ?? []),
  };
}
