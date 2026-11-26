import { curveDerivative, evaluateCurve } from './evaluate';
import type { Curve, CurvePoint } from './types';

/** Knots closer than this (in x) are merged. */
const KNOT_EPS = 1e-6;

/**
 * Sum of two curves: `result(x) = base(x) + offset(x)`.
 *
 * The result has a knot wherever either input has one, with the exact sum value and slope at each knot (free
 * tangents, 1/3 of the neighbour gap), so two curves sharing their knots add up exactly and others stay within a few
 * per cent. Range, wrap and endpoint rules come from `base`; `yRange` grows to contain the sum. Used by Node mode,
 * where an instance stores an offset curve that is added to the generator's curve.
 */
export function addCurves(base: Curve, offset: Curve): Curve {
  const xs: number[] = [];
  for (const p of [...base.points, ...offset.points]) xs.push(p.x);
  xs.sort((a, b) => a - b);
  const knots = xs.filter((x, i) => i === 0 || x - (xs[i - 1] as number) > KNOT_EPS);
  const points: CurvePoint[] = knots.map((x, i) => {
    const gapIn = i > 0 ? x - (knots[i - 1] as number) : (knots[1] ?? x + 1) - x;
    const gapOut = i < knots.length - 1 ? (knots[i + 1] as number) - x : gapIn;
    const slope = curveDerivative(base, x) + curveDerivative(offset, x);
    return {
      x,
      y: evaluateCurve(base, x) + evaluateCurve(offset, x),
      inTangent: { dx: -gapIn / 3, dy: (-slope * gapIn) / 3 },
      outTangent: { dx: gapOut / 3, dy: (slope * gapOut) / 3 },
      mode: 'free',
    };
  });
  const ys = points.map((p) => p.y);
  return {
    points,
    xRange: [base.xRange[0], base.xRange[1]],
    yRange: [Math.min(base.yRange[0], ...ys), Math.max(base.yRange[1], ...ys)],
    wrap: base.wrap,
    ...(base.fixedEndpoints !== undefined ? { fixedEndpoints: base.fixedEndpoints } : {}),
    ...(base.valueMode !== undefined ? { valueMode: base.valueMode } : {}),
  };
}

/** True when every knot of the curve is (numerically) zero: the neutral offset curve. */
export function isZeroCurve(curve: Curve, eps = 1e-9): boolean {
  return curve.points.every((p) => Math.abs(p.y) <= eps);
}
