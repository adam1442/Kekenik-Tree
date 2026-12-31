import type { NodeParams } from '@/contracts/params';
import { OVERRIDES_PARAM_ID, OVERRIDES_VERSION, decodeOverrides, encodeOverrides } from '@/instances/overrides';

/** Stored version of an overrides payload (a bare array = 0), or null when the text is not JSON. */
function payloadVersion(json: string): number | null {
  try {
    const raw: unknown = JSON.parse(json);
    if (Array.isArray(raw)) return 0;
    const v = typeof raw === 'object' && raw !== null ? (raw as { v?: unknown }).v : undefined;
    return typeof v === 'number' ? v : 0;
  } catch {
    return null;
  }
}

/**
 * Upgrade the Node-mode overrides stored on a node (`__overrides`) to the current payload version: v0 (bare array) and
 * v1 (`set` overrides, no curve offsets) are re-encoded as v2. Entries keep their meaning: a v1 `set` stays a `set` and
 * evaluates exactly as before; only new edits are offsets. Nodes without overrides are returned untouched.
 */
export function migrateNodeOverrides(params: NodeParams): NodeParams {
  const json = params[OVERRIDES_PARAM_ID]?.value;
  if (typeof json !== 'string' || json.length === 0) return params;
  const version = payloadVersion(json);
  if (version === null || version === OVERRIDES_VERSION) return params;
  return { ...params, [OVERRIDES_PARAM_ID]: { ...params[OVERRIDES_PARAM_ID], value: encodeOverrides(decodeOverrides(json)) } };
}
