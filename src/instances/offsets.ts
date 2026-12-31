import { defaultParamState, type ParamDef, type ParamState } from '@/contracts/params';
import { flatCurve, type Curve } from '@/core/curve';
import { applyOverrideValue } from './overrides';
import type { OverrideParam, OverrideScalar } from './types';

/**
 * Node mode edits are OFFSETS on top of the generator: a freshly selected instance shows 0 for every number and a flat
 * zero curve for every curve, and typing a value stores the difference. These pure helpers translate between what the
 * Properties rows show / emit and what is stored in `InstanceOverride.params`.
 */

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isCurve = (v: unknown): v is Curve => isRecord(v) && Array.isArray(v.points);

/** The row edits the number as an offset (every other kind is replaced by `set`). */
const isNumericDef = (def: ParamDef): boolean => def.kind === 'float' || def.kind === 'int';

/** Flat zero curve with the x range of `like` and a symmetric y range, so offsets of both signs can be drawn. */
export function zeroCurveLike(like: Curve | undefined): Curve {
  const yMax = like ? Math.max(1, Math.abs(like.yRange[0]), Math.abs(like.yRange[1])) : 1;
  return flatCurve(0, like ? [like.xRange[0], like.xRange[1]] : [0, 1], [-yMax, yMax]);
}

/** Definition of a row in offset mode: numbers range over +-span and default to 0, curves default to a zero curve. */
export function offsetDef(def: ParamDef): ParamDef {
  if (def.kind === 'float' || def.kind === 'int') {
    const lo = def.softMin ?? def.min ?? 0;
    const hi = def.softMax ?? def.max ?? Math.max(1, Math.abs(def.default) * 2);
    const span = Math.max(def.kind === 'int' ? 1 : 1e-3, hi - lo);
    return { ...def, default: 0, min: -span, max: span, softMin: -span, softMax: span };
  }
  if (def.kind === 'curve') return { ...def, default: zeroCurveLike(def.default) };
  return def;
}

/**
 * What a row shows for one instance: the offset (0 when untouched; a legacy `set` / `scale` override is shown as its
 * difference to the generator value), the offset curve (flat zero when the generator has a curve), or - for switches
 * and lists, which have no offset - the effective value.
 */
export function displayParamState(def: ParamDef, base: ParamState | undefined, p: OverrideParam | undefined): ParamState {
  if (def.kind === 'curve') {
    const baseCurve = isCurve(base?.value) ? base.value : def.default;
    return { value: p?.curveOffset ?? zeroCurveLike(baseCurve) };
  }
  if (isNumericDef(def)) {
    const baseNum = typeof base?.value === 'number' ? base.value : 0;
    const applied = p && typeof p.value === 'number' ? applyOverrideValue(baseNum, p) : baseNum;
    const value = typeof applied === 'number' ? applied - baseNum : 0;
    const curve = p?.curveOffset ?? (base?.curve ? zeroCurveLike(base.curve) : null);
    return { value, curve };
  }
  const state = base ?? defaultParamState(def);
  return p ? { ...state, value: applyOverrideValue(state.value as OverrideScalar, p) } : state;
}

/**
 * Override entry for a row edit (`next` = the state the row emitted), or null when the kind cannot be overridden per
 * instance. Numbers and curves become offsets, switches and lists a plain `set`.
 */
export function overrideFromEdit(def: ParamDef, next: Partial<ParamState>): OverrideParam | null {
  const v = next.value;
  if (def.kind === 'curve') return isCurve(v) ? { mode: 'offset', value: 0, curveOffset: v } : null;
  if (isNumericDef(def)) {
    if (typeof v !== 'number') return null;
    return next.curve ? { mode: 'offset', value: v, curveOffset: next.curve } : { mode: 'offset', value: v };
  }
  return typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number' ? { mode: 'set', value: v } : null;
}
