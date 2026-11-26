import type { Command } from '@/contracts/app';
import { OverrideEditor } from '@/instances/editor';
import type { InstanceRef } from '@/instances/types';
import { batch } from './commands/batch';
import type { AppContext } from './context';

const plural = (n: number): string => `${n} node edit${n === 1 ? '' : 's'}`;

/** Generators the command acts on: the selected graph nodes. */
const selectedNodes = (app: AppContext): string[] => app.graph.getSelection();

/**
 * Clear Node Edits of the given generators (one undo step) and report it with an Undo toast.
 * Returns the number of removed edits.
 */
export function clearNodeEdits(app: AppContext, nodeIds: readonly string[]): number {
  const count = new OverrideEditor(app).clearNodes(nodeIds);
  if (count > 0) app.notify(`Cleared ${plural(count)}.`, { label: 'Undo', run: () => app.undo.undo() });
  else app.notify('No node edits to clear.');
  return count;
}

/**
 * A new random seed makes the old node edits meaningless (SpeedTree wipes them too). Call AFTER the seed changed:
 * the edits of `nodeIds` are removed as their own undo step and a toast offers Undo to bring them back.
 */
export function clearEditsAfterRandomize(app: AppContext, nodeIds: readonly string[]): void {
  const count = new OverrideEditor(app).clearNodes(nodeIds);
  if (count > 0) app.notify(`New seed: cleared ${plural(count)}.`, { label: 'Undo', run: () => app.undo.undo() });
}

/**
 * Randomize Seed: the seed change and the removal of every node edit (a new seed makes them meaningless) are ONE undo
 * step. Returns the number of removed edits.
 */
export function randomizeWithClear(app: AppContext, seedCommand: Command): number {
  const { commands, count } = new OverrideEditor(app).clearCommands(app.graph.model.nodes().map((n) => n.id));
  app.undo.execute(commands.length > 0 ? batch('Randomize', [seedCommand, ...commands]) : seedCommand);
  return count;
}

/** Distinct generator ids of the selected instances (Node mode selection). */
function nodesOf(refs: readonly InstanceRef[]): string[] {
  return [...new Set(refs.map((r) => r.nodeId))];
}

/** Registers the Clear Node Edits commands (graph context menu, Properties bar, Edit menu). */
export function registerNodeEditCommands(app: AppContext): void {
  app.commands.register({
    id: 'node.clearEdits',
    label: 'Clear Node Edits',
    run: () => void clearNodeEdits(app, selectedNodes(app)),
    enabled: () => selectedNodes(app).length > 0,
  });
  app.commands.register({
    id: 'node.clearSelectionEdits',
    label: 'Clear Edits of Selection',
    run: () => {
      const editor = new OverrideEditor(app);
      const refs = app.store.get().instanceSelection;
      for (const nodeId of nodesOf(refs)) editor.clear(nodeId, refs.filter((r) => r.nodeId === nodeId).map((r) => r.key));
    },
    enabled: () => app.store.get().instanceSelection.length > 0,
  });
}
