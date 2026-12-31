import type { NodeParams } from '@/contracts/params';
import { evenTiles } from '@/generators/split';

/** A tile count only changes when the ideal (fractional) count has moved this far past the halfway point (no flicker on noisy radii). */
const HYSTERESIS = 0.1;

export interface TaperTilesInput {
  /** Radius of every ring (metres). */
  radius: ArrayLike<number>;
  /** Arc length of every ring along the branch (metres, ascending). */
  s: ArrayLike<number>;
  /** Whole tile count around the thickest ring (>= 1). */
  baseTiles: number;
  /** Radius `baseTiles` belongs to (the thickest ring). */
  refRadius: number;
  /** The first rings keep `baseTiles` (the weld rings that blend into the parent's mapping). */
  holdRings: number;
  /** The last ring gets an even count: a branch that splits hands half of it to each side. */
  evenEnd: boolean;
}

/**
 * Taper-compensated tile counts: the number of texture tiles around every ring follows the radius so the texel density stays
 * roughly constant along a tapering branch. The count is a whole number on the plateaus (the texture closes at the seam) and
 * never exceeds `baseTiles`, which belongs to the thickest ring. Where it steps down, the step is blended over one tile height
 * (a moving average of the counts, ring by ring): a step inside a single ring segment would shear the texture by half a tile
 * over a few millimetres on finely subdivided (displaced) branches. The last ring keeps its whole count (a split continues it).
 * A branch of one tile keeps it (V then follows the circumference alone). Returns `null` for an empty ring list or radius.
 */
export function taperTileCounts(i: TaperTilesInput): Float64Array | null {
  const n = i.radius.length;
  if (n === 0 || i.baseTiles < 1 || i.refRadius <= 0) return null;
  const out = new Float64Array(n);
  let current = i.baseTiles;
  for (let k = 0; k < n; k++) {
    if (k >= i.holdRings) {
      const ideal = Math.min(i.baseTiles, (i.baseTiles * Math.max(0, i.radius[k] as number)) / i.refRadius);
      if (Math.abs(ideal - current) > 0.5 + HYSTERESIS) current = Math.max(1, Math.min(i.baseTiles, Math.round(ideal)));
    }
    out[k] = current;
  }
  if (i.evenEnd) out[n - 1] = Math.min(evenTiles(out[n - 1] as number), evenTiles(i.baseTiles));
  return blendSteps(out, i);
}

/** Moving average of the step function over one tile height (`2 pi r / tiles`) around every ring after the held ones. */
function blendSteps(steps: Float64Array, i: TaperTilesInput): Float64Array {
  const n = steps.length;
  const out = Float64Array.from(steps);
  let lo = 0;
  let hi = 0;
  for (let k = Math.max(1, i.holdRings); k < n - 1; k++) {
    const half = (Math.PI * Math.max(1e-6, i.radius[k] as number)) / (steps[k] as number);
    const centre = i.s[k] as number;
    while ((i.s[lo] as number) < centre - half) lo++;
    while (hi + 1 < n && (i.s[hi + 1] as number) <= centre + half) hi++;
    if (hi <= lo) continue;
    let sum = 0;
    let weight = 0;
    for (let j = lo; j <= hi; j++) {
      const w = Math.max(1e-9, ((i.s[Math.min(n - 1, j + 1)] as number) - (i.s[Math.max(0, j - 1)] as number)) / 2);
      sum += w * (steps[j] as number);
      weight += w;
    }
    const mean = sum / weight;
    out[k] = Math.abs(mean - Math.round(mean)) < 1e-9 ? Math.round(mean) : mean;
  }
  return out;
}

/**
 * Projects saved before taper-compensated tiles keep the constant tile count: the new switch (UV > Mapping > Taper
 * compensation) is written as Off. Idempotent; a stored value is kept.
 */
export function migrateTaperTiles(params: NodeParams): NodeParams {
  return 'uvTaperTiles' in params ? params : { ...params, uvTaperTiles: { value: false } };
}
