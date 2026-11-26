import { evaluateCurve, type Curve } from '@/contracts/curve';
import { getBool, getNumber, type NodeParams } from '@/contracts/params';
import type { Skeleton } from '@/contracts/skeleton';
import type { Logger } from '@/core/logger';
import { isSpineOnly } from '@/generators/skin';
import { parentSurfaceFor, solveWeld, weldHeightFraction, weldKept, weldRingCount, type ChildPath, type ParentSkin, type WeldFailure } from '@/generators/weld';
import { squashedParentSurface } from '@/geometry/tubeMesher';
import { computePolylineRMF, type PreparedParentBranch, type Vec3 } from './frames';
import type { StructureSkeletonBuilder } from './skeletonBuild';

/** Skeleton attribute: 0 = no weld, 1 = fused to the parent, 2 = the weld failed and the branch was kept. */
export const WELD_ATTR = 'weld';
/** Skeleton attribute: 1 when the parent of a welded branch is a branch of the same skeleton (sub-level of one node). */
export const WELD_SELF_ATTR = 'weldSelf';

export const WELD_STATE = { none: 0, welded: 1, failedKept: 2 } as const;

/** Columns used to decide whether a weld works (the mesher uses the real radial segment count). */
const ANALYSIS_SIDES = 12;

/** Skin > Welding of a generator. */
export interface WeldConfig {
  enabled: boolean;
  keep: Curve | undefined;
  keepFailed: boolean;
  forceRays: boolean;
  /** Relax scale 0..1: smoothing of the weld rings above a ray cast skin. */
  relax: number;
  /** Length of the weld part beyond the skin, in child radii. */
  offset: number;
  spreadAmount: number;
  upperScale: number;
  lowerScale: number;
  /** Length > Weld scalar. */
  scalar: number;
}

export function readWeldConfig(params: NodeParams): WeldConfig {
  return {
    enabled: getBool(params, 'weldEnabled', false) && !isSpineOnly(params),
    keep: params.weldKeep?.curve ?? undefined,
    keepFailed: getBool(params, 'weldKeepFailed', false),
    forceRays: getBool(params, 'weldForceRays', false),
    relax: Math.min(1, Math.max(0, getNumber(params, 'weldRelax', 0))),
    offset: Math.max(0, getNumber(params, 'weldOffset', 1.5)),
    spreadAmount: Math.max(0, getNumber(params, 'weldSpreadAmount', 0.3)),
    upperScale: Math.max(0, getNumber(params, 'weldSpreadUpper', 0.2)),
    lowerScale: Math.max(0, getNumber(params, 'weldSpreadLower', 0.1)),
    scalar: Math.max(0, getNumber(params, 'weldScalar', 1)),
  };
}

/** Child centre line with ring frames and arc length, from raw polyline points. */
export function childPathFromPolyline(positions: ArrayLike<number>, radii: ArrayLike<number>, count: number): ChildPath {
  const frames = computePolylineRMF(positions, count);
  const s = new Float32Array(count);
  for (let k = 1; k < count; k++) {
    s[k] =
      (s[k - 1] as number) +
      Math.hypot(
        (positions[k * 3] as number) - (positions[(k - 1) * 3] as number),
        (positions[k * 3 + 1] as number) - (positions[(k - 1) * 3 + 1] as number),
        (positions[k * 3 + 2] as number) - (positions[(k - 1) * 3 + 2] as number),
      );
  }
  return { count, pos: positions, rad: radii, nrm: frames.normals, tan: frames.tangents, s };
}

export function weldSettingsFrom(cfg: WeldConfig, sides: number, childRadius: number): {
  sides: number;
  segments: number;
  offset: number;
  spread: number;
  upper: number;
  lower: number;
} {
  return {
    sides,
    segments: weldRingCount(cfg.scalar) - 1,
    offset: cfg.offset * childRadius,
    spread: cfg.spreadAmount,
    upper: cfg.upperScale,
    lower: cfg.lowerScale,
  };
}

/** Per-level state of the weld pass: the parent skeleton and the height range the Keep curve is measured on. */
export interface WeldLevel {
  readonly cfg: WeldConfig;
  readonly parent: Skeleton;
  readonly parentIsSelf: boolean;
  readonly zMin: number;
  readonly zMax: number;
  /** Final mesh of the parent node (ray casts measure it); absent for sub-levels and parents without a mesh. */
  readonly skin: ParentSkin | undefined;
  /** Outcome of the welds decided so far. */
  readonly report: WeldReport;
}

/** Welds attempted (the Keep curve let them through) and how the failed ones failed. */
export interface WeldReport {
  attempted: number;
  failed: number;
  /** Failures by cause. */
  causes: Map<WeldFailure, number>;
}

/**
 * Weld pass of one generator level. `skin` is the parent node's mesh (see `StructureData.skin`); it is used only when the
 * parent is another node (a sub-level has no mesh yet) and was built from exactly `parent`.
 */
export function createWeldLevel(cfg: WeldConfig, parent: Skeleton, parentIsSelf: boolean, skin?: ParentSkin): WeldLevel | null {
  if (!cfg.enabled || parent.count === 0) return null;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (let i = 0; i < parent.count; i++) {
    const z = parent.position[i * 3 + 2] as number;
    if (z < zMin) zMin = z;
    if (z > zMax) zMax = z;
  }
  const usable = skin && !parentIsSelf && skin.skeleton === parent ? skin : undefined;
  return { cfg, parent, parentIsSelf, zMin, zMax, skin: usable, report: { attempted: 0, failed: 0, causes: new Map() } };
}

/** Writes the failure count of a weld pass to the node messages (nothing when every weld worked). */
export function reportWeldFailures(level: WeldLevel | null, logger: Logger): void {
  if (!level || level.report.failed === 0) return;
  const { attempted, failed, causes } = level.report;
  const why = [...causes].map(([cause, n]) => `${n} ${cause}`).join(', ');
  const fate = level.cfg.keepFailed ? 'kept without fusing' : 'removed';
  logger.warn(`${failed} of ${attempted} welds failed (${why}); the branches were ${fate}.`);
}

export interface WeldChildInput {
  /** Index of the child's first branch in the builder (`builder.branchCount` before it was grown). */
  firstBranch: number;
  prep: PreparedParentBranch;
  /** Attachment point on the parent spine. */
  position: Vec3;
  /** Global parent point index nearest to the attachment. */
  parentPoint: number;
}

/**
 * Decides the weld of one freshly grown child: applies the Keep curve, runs the weld solver on the child's spine and writes
 * the `weld` attributes. A failed weld removes the child (unless Keep failed). Returns the number of branches removed.
 */
export function weldChild(level: WeldLevel, builder: StructureSkeletonBuilder, input: WeldChildInput): number {
  const first = input.firstBranch;
  const view = builder.branchView(first);
  if (!view || view.count < 2) return 0;
  const { cfg } = level;
  const keepValue = cfg.keep ? evaluateCurve(cfg.keep, weldHeightFraction(input.position[2], level.zMin, level.zMax)) : 1;
  if (!weldKept(keepValue)) return 0;

  const prep = input.prep;
  const parentSides = level.parent.attributes.get('radialSides')?.[prep.branch.start] ?? 0;
  const base: [number, number, number] = [view.positions[0] as number, view.positions[1] as number, view.positions[2] as number];
  const skinBvh = cfg.forceRays ? (level.skin?.bvh() ?? null) : null;
  const rawSurface = parentSurfaceFor(prep.positions, prep.radii, prep.branch.count, base, input.parentPoint - prep.branch.start, parentSides, cfg.forceRays, skinBvh);
  // A measured surface is the parent's final mesh: its squash is already in it.
  const surface = rawSurface ? (rawSurface.measured ? rawSurface : squashedParentSurface(rawSurface, level.parent, input.parentPoint, base)) : null;
  let ok = false;
  let failure: WeldFailure = 'parent';
  if (surface) {
    const path = childPathFromPolyline(view.positions, view.radii, view.count);
    const st = weldSettingsFrom(cfg, ANALYSIS_SIDES, view.radii[0] as number);
    const result = solveWeld(path, surface, { ...st, analyzeOnly: true });
    ok = result.ok;
    if (result.failure) failure = result.failure;
  }
  level.report.attempted += 1;
  if (!ok) {
    level.report.failed += 1;
    level.report.causes.set(failure, (level.report.causes.get(failure) ?? 0) + 1);
  }
  if (ok || cfg.keepFailed) {
    builder.setBranchExtra(first, WELD_ATTR, ok ? WELD_STATE.welded : WELD_STATE.failedKept);
    if (level.parentIsSelf) builder.setBranchExtra(first, WELD_SELF_ATTR, 1);
    return 0;
  }
  const removed = builder.branchCount - first;
  builder.truncate(first);
  return removed;
}
