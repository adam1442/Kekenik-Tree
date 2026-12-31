import type { MaterialDef, ShadingModel } from '@/contracts/material';
import type { RGBA } from '@/contracts/params';

/** Share of the material's own colour in the sheen (0 = white sheen, 1 = fully the albedo colour). */
const SHEEN_TINT = 0.5;

const SHADING_LABELS: Record<ShadingModel, string> = { auto: 'Auto', standard: 'Standard', foliage: 'Foliage' };

/** Labels of the Shading selector, in `ShadingModel` order. */
export const SHADING_OPTIONS: string[] = Object.values(SHADING_LABELS);

/** Selector label of a shading model. */
export const shadingLabel = (model: ShadingModel): string => SHADING_LABELS[model];

/** Shading model of a selector label or its lower-case stored form (unknown values give `auto`). */
export function shadingFromLabel(label: string): ShadingModel {
  return (Object.keys(SHADING_LABELS) as ShadingModel[]).find((k) => SHADING_LABELS[k].toLowerCase() === label.toLowerCase()) ?? 'auto';
}

/** The stored shading model of a material; a missing value (old projects) means `auto`. */
export const shadingModelOf = (def: Pick<MaterialDef, 'shadingModel'>): ShadingModel => def.shadingModel ?? 'auto';

/**
 * Does the material use the foliage shading (sheen, wrapped diffuse, back-light)? Explicit `foliage` / `standard` win; `auto`
 * detects cut-outs and materials with a Subsurface amount. Two-sided alone never makes a material foliage: it only decides
 * which faces are drawn.
 * @param cutout The material cuts out its silhouette (Opacity map or colour alpha).
 * @param subsurfaceMap The Subsurface % slot carries a texture (an amount of 1 when it has no constant).
 */
export function usesFoliageShading(def: Pick<MaterialDef, 'shadingModel' | 'slots'>, cutout: boolean, subsurfaceMap: boolean): boolean {
  const model = shadingModelOf(def);
  if (model !== 'auto') return model === 'foliage';
  return cutout || (def.slots.subsurfacePercent?.scalar ?? (subsurfaceMap ? 1 : 0)) > 0;
}

/**
 * Display-referred sheen colour of a material: halfway between white and its own colour constant, so a white sheet
 * keeps a white sheen and a red petal a pinkish one (never a fixed hue).
 */
export function sheenColorFor(albedo: RGBA): [number, number, number] {
  const mix = (c: number): number => 1 + (c - 1) * SHEEN_TINT;
  return [mix(albedo[0]), mix(albedo[1]), mix(albedo[2])];
}
