import { dot, type V3 } from '@/geometry/math3';

/**
 * Should the front face of a flap be reversed? Automatic: a flap aligned with its parent must face away from the parent's
 * growth direction (the average of `normal . axis` over the flap has to be <= 0), so its front is the lower face. `manual`
 * (the "Flip normals" parameter) inverts the result, so the user can always choose the other face.
 * @param normals Unit vertex normals (xyz triplets) as built from the host side.
 * @param axis Growth direction of the parent at the attachment.
 * @param aligned The flap lies along the parent (automatic rule applies).
 */
export function shouldFlipFront(normals: Float32Array, axis: V3, aligned: boolean, manual: boolean): boolean {
  let along = 0;
  for (let i = 0; i + 2 < normals.length; i += 3) along += dot([normals[i] as number, normals[i + 1] as number, normals[i + 2] as number], axis);
  return (aligned && along > 0) !== manual;
}

/** Negates every component of `data` in place (flipping normals). */
export function negateInPlace(data: Float32Array): void {
  for (let i = 0; i < data.length; i++) data[i] = -(data[i] as number);
}

/**
 * Makes the triangle winding agree with the vertex normals: when the area-weighted geometric normals point against the
 * averaged vertex normals, every triangle is reversed (a copy; `indices` is never modified).
 * @returns The indices to draw and whether they were reversed (then the UV frame is mirrored: tangent w = -1).
 */
export function windingFollowingNormals(indices: Uint32Array, positions: Float32Array, normals: Float32Array): { indices: Uint32Array; reversed: boolean } {
  let score = 0;
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const i = (indices[t] as number) * 3;
    const j = (indices[t + 1] as number) * 3;
    const k = (indices[t + 2] as number) * 3;
    const e1x = (positions[j] as number) - (positions[i] as number);
    const e1y = (positions[j + 1] as number) - (positions[i + 1] as number);
    const e1z = (positions[j + 2] as number) - (positions[i + 2] as number);
    const e2x = (positions[k] as number) - (positions[i] as number);
    const e2y = (positions[k + 1] as number) - (positions[i + 1] as number);
    const e2z = (positions[k + 2] as number) - (positions[i + 2] as number);
    const gx = e1y * e2z - e1z * e2y;
    const gy = e1z * e2x - e1x * e2z;
    const gz = e1x * e2y - e1y * e2x;
    score += gx * ((normals[i] as number) + (normals[j] as number) + (normals[k] as number));
    score += gy * ((normals[i + 1] as number) + (normals[j + 1] as number) + (normals[k + 1] as number));
    score += gz * ((normals[i + 2] as number) + (normals[j + 2] as number) + (normals[k + 2] as number));
  }
  if (score >= 0) return { indices, reversed: false };
  const out = Uint32Array.from(indices);
  for (let t = 0; t + 2 < out.length; t += 3) {
    const k = out[t + 1] as number;
    out[t + 1] = out[t + 2] as number;
    out[t + 2] = k;
  }
  return { indices: out, reversed: true };
}
