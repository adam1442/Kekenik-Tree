import type { EvaluationSummary } from '@/contracts/engine';

/** What one `EngineHost.run` cost, summed over its passes (preview, plain, full). All times in milliseconds. */
export interface RunStats {
  /** The run was a slider-drag preview (edited nodes at a coarse LOD, no collision). */
  interactive: boolean;
  passes: number;
  /** `NodeDef.evaluate` calls (cache misses) and cache hits. */
  evaluated: number;
  cached: number;
  snapshotMs: number;
  prepareMs: number;
  keyMs: number;
  nodesMs: number;
  collisionMs: number;
  assembleMs: number;
  /** Publishing the result: diagnostics, store and every `result` listener (the viewport scene sync runs here). */
  publishMs: number;
  totalMs: number;
}

/** Zeroed statistics for a new run. */
export const emptyRunStats = (interactive: boolean): RunStats => ({ interactive, passes: 0, evaluated: 0, cached: 0, snapshotMs: 0, prepareMs: 0, keyMs: 0, nodesMs: 0, collisionMs: 0, assembleMs: 0, publishMs: 0, totalMs: 0 });

/** Add the numbers of one finished evaluation pass to the run. */
export function addPass(stats: RunStats, pass: EvaluationSummary): void {
  stats.passes += 1;
  stats.evaluated += pass.evaluated;
  stats.cached += pass.cached;
  stats.prepareMs += pass.timing.prepareMs;
  stats.keyMs += pass.timing.keyMs;
  stats.nodesMs += pass.timing.nodesMs;
  stats.collisionMs += pass.timing.collisionMs;
  stats.assembleMs += pass.timing.assembleMs;
}

const f = (ms: number): string => ms.toFixed(1);

/** Human-readable breakdown, one phase per line (status bar tooltip) or joined into one line (debug log). */
export function formatRunStats(s: RunStats, separator = '\n'): string {
  return [
    `${s.interactive ? 'Preview (drag)' : 'Full'} run: ${f(s.totalMs)} ms, ${s.passes} pass${s.passes === 1 ? '' : 'es'}`,
    `Nodes: ${s.evaluated} evaluated, ${s.cached} cached`,
    `Snapshot + hash: ${f(s.snapshotMs)} ms`,
    `Keys + lookups: ${f(s.prepareMs + s.keyMs)} ms`,
    `Node evaluation: ${f(s.nodesMs)} ms`,
    `Collision pass: ${f(s.collisionMs)} ms`,
    `Assemble scene: ${f(s.assembleMs)} ms`,
    `Publish + viewport sync: ${f(s.publishMs)} ms`,
  ].join(separator);
}
