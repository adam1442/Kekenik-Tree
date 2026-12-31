import type { SplitSettings } from '@/generators/split';
import type { InstanceHandle } from '@/instances/scope';
import { orthonormalNormal, rotateAroundAxis, v3Cross, v3Norm, type Frame3 } from './frames';

/** The Node-mode edits of the two halves of one split that change the plan: opening angle and thickness. */
type HalfEdit = Pick<InstanceHandle, 'rotationOffsetDeg' | 'radiusScale'>;

/**
 * Split settings with the per-half Node-mode edits applied: the half's `rotation` offset (degrees) opens / closes its
 * angle (Side 1 / Side 2 spread) and its `radiusScale` multiplies its Expand. Returns the same object when neither half
 * is edited, so unedited splits stay byte-identical.
 */
export function applyHalfEdits(settings: SplitSettings, sides: readonly [HalfEdit, HalfEdit] | null): SplitSettings {
  if (!sides) return settings;
  const [a, b] = sides;
  if (a.rotationOffsetDeg === 0 && b.rotationOffsetDeg === 0 && a.radiusScale === 1 && b.radiusScale === 1) return settings;
  return {
    ...settings,
    spread1Deg: settings.spread1Deg + a.rotationOffsetDeg,
    spread2Deg: settings.spread2Deg + b.rotationOffsetDeg,
    expand1: settings.expand1 * a.radiusScale,
    expand2: settings.expand2 * b.radiusScale,
  };
}

/**
 * Tilts the start direction of a continuation (an extension) by `angleRad` around its own normal, i.e. in the plane the
 * frame's binormal is perpendicular to. 0 returns the frame unchanged.
 */
export function tiltContinuation(frame: Frame3, angleRad: number): Frame3 {
  if (angleRad === 0) return frame;
  const tangent = v3Norm(rotateAroundAxis(frame.tangent, frame.normal, angleRad), frame.tangent);
  const normal = orthonormalNormal(tangent, frame.normal);
  return { tangent, normal, binormal: v3Norm(v3Cross(tangent, normal), frame.binormal) };
}
