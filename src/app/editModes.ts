import type { EditMode } from '@/contracts/app';
import type { AppContext } from './context';

/**
 * Feature flags of the editing modes. Freehand is a stub (the toolbar button stays disabled): it joins the Tab cycle
 * only when this flag is on.
 */
export const EDIT_MODE_FEATURES = { freehandEnabled: false } as const;

/** Modes the Tab key cycles through, in order: Generator -> Node -> Freehand (only when enabled). */
export function editModeCycle(freehandEnabled: boolean): readonly EditMode[] {
  return freehandEnabled ? ['generator', 'node', 'freehand'] : ['generator', 'node'];
}

/** Next mode of the cycle after `current` (a mode outside the cycle, e.g. Freehand while disabled, restarts at Generator). */
export function nextEditMode(current: EditMode, freehandEnabled: boolean): EditMode {
  const cycle = editModeCycle(freehandEnabled);
  const i = cycle.indexOf(current);
  return cycle[(i + 1) % cycle.length] as EditMode;
}

/** Whether Tab should keep its normal meaning (keyboard focus movement, typing) for this event target. */
export function tabBelongsToTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(el.tagName) || el.isContentEditable;
}

/**
 * Registers the `view.cycleEditMode` command and the Tab shortcut. Tab keeps its focus-navigation meaning on form
 * controls and buttons, and the graph panel keeps its own Tab (Add node) because it stops the event first.
 * Returns the function that removes the key listener.
 */
export function registerEditModeCommands(app: AppContext): () => void {
  const cycle = (): void => {
    const next = nextEditMode(app.store.get().editMode, EDIT_MODE_FEATURES.freehandEnabled);
    app.store.set({ editMode: next });
  };
  app.commands.register({ id: 'view.cycleEditMode', label: 'Cycle Edit Mode (Generator / Node)', run: cycle });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented || tabBelongsToTarget(e.target)) return;
    e.preventDefault();
    cycle();
  };
  window.addEventListener('keydown', onKey);
  return () => window.removeEventListener('keydown', onKey);
}
