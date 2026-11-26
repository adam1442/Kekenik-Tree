import { InstanceKind, type InstanceKindValue, type TransformField } from './types';

/** Gizmo handles of Node mode, in drawing / hit-test order. */
export const HANDLE_IDS = ['position', 'rotation', 'angle', 'roll', 'length', 'radius', 'bend'] as const;

export type HandleId = (typeof HANDLE_IDS)[number];

/** What a handle edits: a placement-transform field or a ParamDef (offset mode). */
export type HandleTarget =
  | { kind: 'transform'; field: TransformField }
  /** `perUnit`: parameter change per (drag distance / branch length) for linear handles; angles map 1:1 in degrees. */
  | { kind: 'param'; id: string; perUnit?: number };

export interface MappingContext {
  /** The instance grows straight from the Tree disc (no parent spine). */
  rootLevel: boolean;
  /** What the row is; absent = ordinary. */
  kind?: InstanceKindValue;
}

export type HandleMapping = HandleTarget | null | ((ctx: MappingContext) => HandleTarget | null);

/** Per node type: which concrete parameter / transform every gizmo handle edits. `null` hides the handle. */
export type NodeModeMapping = Partial<Record<HandleId, HandleMapping>>;

const registry = new Map<string, NodeModeMapping>();

export function registerNodeModeMapping(nodeType: string, mapping: NodeModeMapping): void {
  registry.set(nodeType, { ...(registry.get(nodeType) ?? {}), ...mapping });
}

/**
 * A split half has no position, length or bend of its own (the fork plan owns them): its Angle handle opens / closes
 * the side (`rotation` offset, degrees) and Radius scales its thickness.
 */
const HALF_MAPPING: NodeModeMapping = {
  angle: { kind: 'transform', field: 'rotation' },
  radius: { kind: 'transform', field: 'radiusScale' },
};

/**
 * An extension continues an open end: it has no position along a parent and no azimuth around it, so those handles are
 * hidden and Angle tilts the start direction (`rotation` offset). Length, Radius, Roll and Bend keep the node's mapping.
 */
const EXTENSION_MAPPING: NodeModeMapping = {
  position: null,
  rotation: null,
  angle: { kind: 'transform', field: 'rotation' },
};

export function resolveHandle(nodeType: string, handle: HandleId, ctx: MappingContext): HandleTarget | null {
  const piece = ctx.kind === InstanceKind.Half ? HALF_MAPPING : ctx.kind === InstanceKind.Extension ? EXTENSION_MAPPING : null;
  const m = piece && handle in piece ? piece[handle] : ctx.kind === InstanceKind.Half ? null : registry.get(nodeType)?.[handle];
  if (m === undefined || m === null) return null;
  return typeof m === 'function' ? m(ctx) : m;
}

const spineLike: NodeModeMapping = {
  position: (c) => (c.rootLevel ? null : { kind: 'transform', field: 'positionAlongParent' }),
  rotation: { kind: 'transform', field: 'rotation' },
  angle: { kind: 'param', id: 'spread' },
  roll: { kind: 'transform', field: 'roll' },
  length: { kind: 'transform', field: 'lengthScale' },
  radius: { kind: 'transform', field: 'radiusScale' },
  bend: { kind: 'param', id: 'gravity', perUnit: -2 },
};

registerNodeModeMapping('generator.branch', spineLike);
registerNodeModeMapping('generator.spine', spineLike);
// Roots dive from the collar: Gravity is their bend (Start angle = Spread), like a Branch
registerNodeModeMapping('generator.root', spineLike);
registerNodeModeMapping('generator.trunk', {
  ...spineLike,
  // A Trunk growing from the Tree disc is tilted by Lean, a Trunk on a parent by Spread.
  angle: (c) => ({ kind: 'param', id: c.rootLevel ? 'lean' : 'spread' }),
  bend: { kind: 'param', id: 'curvature', perUnit: 0.6 },
});
