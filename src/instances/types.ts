import type { Curve } from '@/core/curve';

/**
 * Per-instance editing (Node mode). An *instance* is one spawn of a generator: a trunk, a branch, a root or a spine.
 * Pieces of an instance are instances too: each split half and each extension (a branch that continues an open end)
 * has its own row. Instances have stable keys so overrides survive re-evaluation.
 */

/** Uint32 hash of (generator node id, parent instance key, index in parent, sub-seed). */
export type InstanceKey = number;

/** What an instance row is. Ordinary rows are the spawns of a generator (first generation or children of a parent). */
export const InstanceKind = {
  Ordinary: 0,
  /** One side of a split (Side 1 / Side 2, also deeper splits). Owned by the generator that grew the splitting spine. */
  Half: 1,
  /** A spine that continues an open end (Extend parent, the halves' continuations of a virtual split). */
  Extension: 2,
} as const;

export type InstanceKindValue = (typeof InstanceKind)[keyof typeof InstanceKind];

export type OverrideMode = 'set' | 'offset' | 'scale';

export type OverrideScalar = number | boolean | string;

/** One overridden ParamDef value of an instance. `offset` / `scale` apply to numeric params only. */
export interface OverrideParam {
  mode: OverrideMode;
  value: OverrideScalar;
  /**
   * Offset curve (y = 0 is neutral) ADDED to the generator's curve: the profile curve of a numeric parameter or the
   * value of a curve parameter. Independent of `value`, so one parameter can carry a value offset and a curve offset.
   */
  curveOffset?: Curve;
}

/** Placement transform applied to the procedural spawn (all offsets, neutral = 0 / 1). */
export interface InstanceTransform {
  /** Offset of the normalised position along the parent spine (-1..1, result is clamped to 0..1). */
  positionAlongParent?: number;
  /**
   * Offset (degrees) of the rotation around the parent axis. For a continuation it is the tilt of the start
   * direction (Extension) or of the side's opening angle (Half): there is no azimuth around a parent to turn.
   */
  rotation?: number;
  /** Offset (degrees) of the roll around the instance's own axis. */
  roll?: number;
  /** Multiplier of the procedural length. */
  lengthScale?: number;
  /** Multiplier of the procedural base radius. */
  radiusScale?: number;
}

export type TransformField = keyof InstanceTransform;

export interface InstanceOverride {
  key: InstanceKey;
  /** Where the instance was when the override was made; used to re-anchor / report orphans. */
  anchor?: { parentKey: InstanceKey; index: number; /** Absent = ordinary. */ kind?: InstanceKindValue };
  params: Record<string, OverrideParam>;
  transform?: InstanceTransform;
  /** Not drawn / not meshed, but still grown (children follow). */
  hidden?: boolean;
  /** Not grown at all (children disappear with it). */
  pruned?: boolean;
}

/**
 * Compact per-instance table of one generator evaluation (struct of arrays). Instance `i` owns the skeleton branches
 * `[branchStart[i], branchStart[i] + branchCount[i])` and points `[pointStart[i], pointStart[i] + pointCount[i])`; the
 * range of a spine that splits also spans its halves, which have their own (nested) rows: `branchToInstance` names the
 * innermost row of every branch.
 * `bounds` (min xyz, max xyz) is filled once forces have been applied. Mesh triangle ranges are not tracked: the tube
 * mesher merges all branches into one buffer, picking refines against the skeleton capsules instead.
 */
export interface InstanceTable {
  nodeId: string;
  count: number;
  key: Uint32Array;
  parentKey: Uint32Array;
  /** {@link InstanceKind} of every row. */
  kind: Uint8Array;
  /**
   * The parent key an older version recorded for the row: the spine that splits for a half and for an extension on a
   * half, `parentKey` for every other row. Lets orphans of an older key scheme find their way back.
   */
  ownerKey: Uint32Array;
  /** Index of the instance among the children of its parent (the placement slot; a half: its side, 1 or 2). */
  index: Int32Array;
  /**
   * Row of the parent instance, -1 when the parent has no table. Rows of this table for halves and for sub-levels of a
   * Branch node; rows of the PARENT node's table otherwise.
   */
  parentInstance: Int32Array;
  /** Branch id in the skeleton the parent row indexes, -1 for first generation. */
  parentBranch: Int32Array;
  branchStart: Int32Array;
  branchCount: Int32Array;
  pointStart: Int32Array;
  pointCount: Int32Array;
  /** Procedural position along the parent (before overrides), 0..1. */
  baseU: Float32Array;
  /** Bit 0 = hidden, bit 1 = pruned piece (a pruned half stays as its closed crotch stub; its descendants are not grown). */
  flags: Uint8Array;
  bounds: Float32Array;
  /** Skeleton branch -> innermost instance row (-1 when unknown). */
  branchToInstance: Int32Array;
  /** Keys of instances an override pruned (they have no row; listed so the override is not reported as orphan). */
  pruned: Uint32Array;
}

export const FLAG_HIDDEN = 1;
export const FLAG_PRUNED = 2;
/** Rows with any of these flags are neither drawn by the overlays nor pickable. */
export const FLAGS_INACTIVE = FLAG_HIDDEN | FLAG_PRUNED;

/** Reference to one instance of one generator node. */
export interface InstanceRef {
  nodeId: string;
  key: InstanceKey;
}

export function sameInstance(a: InstanceRef, b: InstanceRef): boolean {
  return a.nodeId === b.nodeId && a.key === b.key;
}
