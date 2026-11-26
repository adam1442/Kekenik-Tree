import { transformNeutral } from '@/instances/overrides';
import type { HandleId, HandleTarget } from '@/instances/mappings';
import type { InstanceOverride, TransformField } from '@/instances/types';
import type { InstanceFrame } from './nodeModeMath';

/** Name shown in the hover tooltip of every gizmo handle. */
export const HANDLE_LABELS: Record<HandleId, string> = {
  position: 'Position along parent',
  rotation: 'Rotation around parent',
  angle: 'Start angle',
  roll: 'Roll',
  length: 'Length',
  radius: 'Radius',
  bend: 'Bend',
};

const signed = (v: number, digits: number): string => `${v >= 0 ? '+' : '-'}${Math.abs(v).toFixed(digits)}`;

/** Edit of a placement-transform field as the user reads it (degrees, ratios or normalised units). */
export function formatTransformEdit(field: TransformField, value: number): string {
  if (field === 'rotation' || field === 'roll') return `${signed(value, 1)}°`;
  if (field === 'positionAlongParent') return signed(value, 3);
  return `×${value.toFixed(2)}`;
}

/**
 * Hover text of a handle: its name and the current value of the edit it writes (the offset; Start angle also shows the angle
 * between parent and branch, which the evaluated frame already includes). `target` is what `resolveHandle` returned for it.
 */
export function handleTooltip(handle: HandleId, target: HandleTarget | null, frame: InstanceFrame, override: InstanceOverride | undefined): string {
  const label = HANDLE_LABELS[handle];
  if (!target) return label;
  if (target.kind === 'transform') {
    const v = override?.transform?.[target.field] ?? transformNeutral(target.field);
    return `${label}: ${formatTransformEdit(target.field, v)}`;
  }
  const p = override?.params[target.id];
  const offset = p && typeof p.value === 'number' && p.mode === 'offset' ? p.value : 0;
  if (handle === 'angle') return `${label}: ${frame.spreadDeg.toFixed(1)}° (${signed(offset, 1)}°)`;
  return `${label} (${target.id}): ${signed(offset, 2)}`;
}
