import type { AppState } from '@/contracts/app';
import type { EvaluationSummary } from '@/contracts/engine';
import { CancelledError, CancellationSource, type CancellationToken } from '@/contracts/nodes';
import { createDebugLogger } from '@/core/debugLog';
import { EventBus } from '@/core/eventBus';
import type { Logger } from '@/core/logger';
import type { Store } from '@/core/store';
import { changedNodeIds, collisionIsActive, GraphEvaluator, nodeFingerprints, ParamSnapshotCache, snapshotGraph } from '@/graph/engine';
import type { AppEvents } from './context';
import type { GraphSession } from './graphSession';
import { addPass, emptyRunStats, formatRunStats, type RunStats } from './runStats';
import { activeDocument } from './state';

/** LOD index per UI level (0 = highest detail). Highest and High share full detail until LOD generation exists (6A). */
export const LOD_INDEX: Record<AppState['lodLevel'], number> = { Highest: 0, High: 0, Medium: 1, Low: 2 };

export interface EngineSettings {
  /** Show a quick low-detail pass first when full detail is slow. */
  progressive: boolean;
  /** LOD used by the quick pass. */
  previewLod: number;
  /** A preview pass is only worth it when the last full pass took longer than this. */
  previewThresholdMs: number;
  /** Synchronous work per slice before yielding to the browser. */
  budgetMs: number;
  /** Delay that coalesces rapid edits (slider scrubbing) into one run. */
  debounceMs: number;
  /** While a slider is dragged the edited nodes (and their descendants) are evaluated at this LOD; the full result follows on release. */
  dragLod: number;
  /** Safety net: a drag preview that was not followed by a release is refined after this much idle time. */
  dragSettleMs: number;
}

export interface EngineEvents {
  started: { run: number };
  /** A pass finished (preview or full). */
  result: EvaluationSummary;
}

export interface EngineDeps {
  store: Store<AppState>;
  events: EventBus<AppEvents>;
  graph: GraphSession;
  logger?: Logger;
}

/**
 * Evaluation host: owns the evaluator + cache, listens to graph/seed/LOD changes and keeps the app in sync.
 *
 * Threading decision: evaluation runs on the MAIN thread, time-sliced (default 8 ms slices, then a macrotask yield)
 * and cancellable (every edit cancels the running pass; finished nodes stay cached). Reasons: node definitions are
 * registered from the main bundle (a worker would have to re-import the whole catalogue and registry), the app ships
 * as a single inlined HTML file, and typical node cost is small once cached. `GraphEvaluator` is DOM-free and works
 * on an immutable `GraphSnapshot` + typed arrays, so a Worker backend can be added later without touching nodes.
 */
export class EngineHost {
  readonly events = new EventBus<EngineEvents>();
  readonly evaluator = new GraphEvaluator();
  settings: EngineSettings = { progressive: true, previewLod: 3, previewThresholdMs: 60, budgetMs: 8, debounceMs: 16, dragLod: 3, dragSettleMs: 400 };

  private readonly paramCache = new ParamSnapshotCache();
  private readonly logger: Logger;
  private readonly unsubs: (() => void)[] = [];
  private current: CancellationSource | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latestResult: EvaluationSummary | null = null;
  private lastFullMs = Infinity;
  private lastProgressPush = 0;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Node fingerprints of the last published full-detail result: what a drag preview is compared against. */
  private fullPrints = new Map<string, string>();
  private lastRunStats: RunStats | null = null;
  private runId = 0;
  private disposed = false;

  constructor(private readonly deps: EngineDeps) {
    this.logger = deps.logger ?? createDebugLogger('engine');
    const { store, events, graph } = deps;
    this.unsubs.push(
      events.on('graph:changed', ({ docId }) => {
        if (docId === graph.documentId) this.schedule();
      }),
      events.on('tree:refresh', () => this.schedule(0)),
      events.on('tree:regenerate', () => {
        this.evaluator.cache.clear();
        this.schedule(0);
      }),
      store.select((s) => `${s.activeDocumentId}|${activeDocument(s).seed}|${s.lodLevel}`, () => this.schedule(0)),
      graph.events.on('modelSwapped', () => this.schedule(0)),
      graph.events.on('gestureEnded', () => this.schedule(0)),
    );
  }

  get latest(): EvaluationSummary | null {
    return this.latestResult;
  }

  /** Statistics of the last finished run (also written to the debug log and the status bar tooltip). */
  get lastRun(): RunStats | null {
    return this.lastRunStats;
  }

  /** Coalesce requests: the run starts `delayMs` after the LAST request. */
  schedule(delayMs = this.settings.debounceMs): void {
    if (this.disposed) return;
    this.clearSettle();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, delayMs);
  }

  /**
   * Evaluate the current graph at an arbitrary LOD WITHOUT publishing the result.
   * Shares the node cache with the normal runs, so repeated calls are cheap. Throws `CancelledError` when cancelled.
   */
  evaluateAt(lod: number, token: CancellationToken, onProgress?: (done: number, total: number) => void): Promise<EvaluationSummary> {
    const { store, graph } = this.deps;
    const snap = snapshotGraph(graph.model, this.paramCache);
    return this.evaluator.evaluate(snap, { seed: activeDocument(store.get()).seed, lod, token, budgetMs: this.settings.budgetMs, logger: this.logger, onProgress });
  }

  /** Cancel the running pass (the next scheduled run starts from the cache). */
  cancel(): void {
    this.current?.cancel();
  }

  private clearSettle(): void {
    if (this.settleTimer === null) return;
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  /**
   * Evaluate now and resolve when the (full-detail) pass is done or was superseded. Used by tests and exporters.
   * While a slider is being dragged (`graph.gesturing`, unless `refine`) only a preview is computed: the edited
   * nodes and their descendants at `dragLod`, no collision pass, no progressive passes; the release runs the full pass.
   */
  async run(refine = false): Promise<EvaluationSummary | null> {
    if (this.disposed) return null;
    const { store, graph } = this.deps;
    this.current?.cancel();
    const source = new CancellationSource();
    this.current = source;
    const run = ++this.runId;
    this.events.emit('started', { run });
    const t0 = performance.now();
    const snap = snapshotGraph(graph.model, this.paramCache);
    const dirty = graph.gesturing && !refine ? changedNodeIds(this.fullPrints, snap) : null;
    const interactive = dirty !== null && dirty.size > 0 && dirty.size < snap.nodes.length;
    const stats = emptyRunStats(interactive);
    stats.snapshotMs = performance.now() - t0;
    const seed = activeDocument(store.get()).seed;
    const lod = LOD_INDEX[store.get().lodLevel];
    const common = {
      seed,
      token: source.token,
      budgetMs: this.settings.budgetMs,
      logger: this.logger,
      onProgress: (done: number, total: number): void => {
        const t = performance.now();
        if (t - this.lastProgressPush < 60 && done < total) return;
        this.lastProgressPush = t;
        store.set({ evaluationProgress: total === 0 ? 1 : done / total });
      },
    };
    const wantPreview = this.settings.progressive && lod < this.settings.previewLod && this.lastFullMs > this.settings.previewThresholdMs;
    store.set({ evaluating: true, evaluationProgress: 0 });
    try {
      if (interactive) {
        const quick = await this.evaluator.evaluate(snap, { ...common, lod, collision: false, preview: true, interactive: { lod: this.settings.dragLod, dirty } });
        if (source.token.cancelled) return null;
        addPass(stats, quick);
        this.publish(quick, stats);
        this.settleTimer = setTimeout(() => {
          this.settleTimer = null;
          void this.run(true);
        }, this.settings.dragSettleMs);
        return quick;
      }
      if (wantPreview) {
        const quick = await this.evaluator.evaluate(snap, { ...common, lod: this.settings.previewLod, preview: true });
        if (source.token.cancelled) return null;
        addPass(stats, quick);
        this.publish(quick, stats);
      }
      // Leaf collision removal is a post pass: show the plain tree first, the result pops in when the pass is done.
      let plainMs = 0;
      if (collisionIsActive(snap, lod)) {
        const plain = await this.evaluator.evaluate(snap, { ...common, lod, collision: false });
        if (source.token.cancelled) return null;
        plainMs = plain.totalMs;
        addPass(stats, plain);
        this.publish(plain, stats);
      }
      const full = await this.evaluator.evaluate(snap, { ...common, lod });
      if (source.token.cancelled) return null;
      this.lastFullMs = full.totalMs + plainMs;
      this.fullPrints = nodeFingerprints(snap);
      addPass(stats, full);
      this.publish(full, stats);
      return full;
    } catch (err) {
      if (err instanceof CancelledError) return null;
      this.logger.error(`Evaluation failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      stats.totalMs = performance.now() - t0;
      if (stats.passes > 0 && !source.token.cancelled) this.finishRun(stats);
      if (this.current === source) {
        this.current = null;
        store.set({ evaluating: false, evaluationProgress: 1 });
      }
    }
  }

  /** Remember the run, show it in the status bar tooltip and write it to the debug log. */
  private finishRun(stats: RunStats): void {
    this.lastRunStats = stats;
    this.deps.store.set((st) => ({ stats: { ...st.stats, runDetail: formatRunStats(stats) } }));
    this.logger.info(formatRunStats(stats, ' | '));
  }

  private publish(s: EvaluationSummary, stats: RunStats): void {
    const { store, graph } = this.deps;
    const t0 = performance.now();
    this.latestResult = s;
    graph.setDiagnostics(s.diagnostics);
    graph.setEdgeLabels(s.edgeLabels);
    graph.setRootInfo(s.scene.stats.totalInstances > 0 ? `Nodes ${s.scene.stats.totalInstances.toLocaleString('en-US')}` : null);
    store.set((st) => ({
      evaluationPreview: s.preview,
      stats: { ...st.stats, triangles: s.scene.stats.triangles, vertices: s.scene.stats.vertices, generationMs: s.totalMs },
    }));
    this.events.emit('result', s);
    stats.publishMs += performance.now() - t0;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.clearSettle();
    this.current?.cancel();
    this.unsubs.forEach((u) => u());
    this.events.clear();
  }
}
