/**
 * UV mapping of the round end caps of a tube (K13): the tip dome and the base cap are mapped as planar discs around their
 * centre instead of continuing the tube's rows, which would squeeze a whole row of U into the single apex vertex (a pole
 * with infinite stretch). The disc keeps the texel density of the tube end (`uvPerMetre`).
 */

const SIMPSON_STEPS = 8;

/**
 * Length of the meridian of a dome from the ring at angle `phi` (0 = rim, pi/2 = apex) to the apex. The meridian is the quarter
 * ellipse `(radial cos t, height sin t)`.
 */
export function domeArc(radial: number, height: number, phi: number): number {
  const span = Math.PI / 2 - phi;
  if (span <= 0) return 0;
  const speed = (t: number): number => Math.hypot(radial * Math.sin(t), height * Math.cos(t));
  const h = span / SIMPSON_STEPS;
  let sum = speed(phi) + speed(Math.PI / 2);
  for (let k = 1; k < SIMPSON_STEPS; k++) sum += speed(phi + k * h) * (k % 2 === 0 ? 2 : 4);
  return (sum * h) / 3;
}

/**
 * Distance of a dome vertex from the disc centre: the geometric mean of the meridian arc (what a conformal map would use along
 * the meridian) and the circle radius (what it would use around), so neither direction is stretched by more than the square
 * root of their ratio.
 */
export const domeDiscRadius = (arc: number, circleRadius: number): number => Math.sqrt(Math.max(0, arc) * Math.max(0, circleRadius));

/** UV of a point at polar `angle` and world `distance` from the centre of a disc mapped at `uvPerMetre`. */
export function discUv(centreU: number, centreV: number, uvPerMetre: number, angle: number, distance: number): [number, number] {
  return [centreU + uvPerMetre * distance * Math.cos(angle), centreV + uvPerMetre * distance * Math.sin(angle)];
}

/**
 * UV of vertex `column` (of `columns` around the dome) on the ring at angle `phi` of a dome (0 = rim, pi/2 = apex): the planar disc
 * point at the geometric-mean distance of its meridian arc and circle. `height` is the dome height, `rimRadius` the radius of the rim.
 */
export function domeVertexUv(centre: readonly [number, number], uvPerMetre: number, column: number, columns: number, rimRadius: number, height: number, phi: number): [number, number] {
  const distance = domeDiscRadius(domeArc(rimRadius, height, phi), rimRadius * Math.cos(phi));
  return discUv(centre[0], centre[1], uvPerMetre, (2 * Math.PI * column) / columns, distance);
}
