import type { NodeParams } from '@/contracts/params';

/**
 * Skin > Welding > Force ray casts now measures the parent's final mesh and defaults to on for new nodes (Relax scale was added
 * with it). A project saved before that has no value for them; loading would pick the new defaults, so the values the project
 * was authored with (off / 0) are written explicitly. Values that are stored are never touched.
 */
export function migrateWeldRays(params: NodeParams): NodeParams {
  if (!('weldEnabled' in params) || 'weldForceRays' in params) return params;
  return { ...params, weldForceRays: { value: false }, ...('weldRelax' in params ? {} : { weldRelax: { value: 0 } }) };
}
