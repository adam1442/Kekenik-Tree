import { describe, expect, it } from 'vitest';
import { CROTCH_NEST_LIMIT, crossingLobeRadii, crotchVertexIndex } from '@/generators/split';
import { crotchTwist, type CrotchGrid } from '@/qa/crotchTwist';

/** A straight crotch-shaped grid (the last ring merges A and B) whose ring k is rotated by `twistDeg * k` about z. */
function twistedGrid(sides: number, rings: number, twistDeg: number): CrotchGrid {
  const positions = new Float32Array(((rings - 1) * sides + sides - 1) * 3);
  for (let k = 0; k < rings; k++) {
    for (let j = 0; j < sides; j++) {
      const a = (2 * Math.PI * j) / sides + (twistDeg * k * Math.PI) / 180;
      const v = crotchVertexIndex(sides, rings, k, j) * 3;
      positions.set([Math.cos(a), Math.sin(a), k * 0.3], v);
    }
  }
  const indices: number[] = [];
  for (let i = 0; i + 1 < rings; i++) {
    for (let j = 0; j < sides; j++) {
      const a0 = crotchVertexIndex(sides, rings, i, j);
      const a1 = crotchVertexIndex(sides, rings, i, j + 1);
      const b0 = crotchVertexIndex(sides, rings, i + 1, j);
      const b1 = crotchVertexIndex(sides, rings, i + 1, j + 1);
      indices.push(a0, a1, b0, a1, b1, b0);
    }
  }
  return { sides, rings, positions, indices: Uint32Array.from(indices) };
}

describe('crotchTwist', () => {
  it('an untwisted cylinder grid has no twist and no fold', () => {
    const t = crotchTwist(twistedGrid(12, 6, 0));
    expect(t.maxRingTwistDeg).toBeLessThan(1e-3);
    expect(t.maxFoldDeg).toBeLessThan(31);
    expect(t.foldedEdges).toBe(0);
  });

  it('measures the signed twist of every ring and the total', () => {
    const t = crotchTwist(twistedGrid(12, 6, 8));
    // The last ring of a crotch merges A and B into one vertex, so only the rings before it are an exact rotation.
    for (const v of t.ringTwistDeg.subarray(0, 3)) expect(v).toBeCloseTo(8, 1);
    expect(crotchTwist(twistedGrid(12, 6, -8)).ringTwistDeg[0]).toBeCloseTo(-8, 1);
  });
});

describe('crossingLobeRadii', () => {
  it('keeps equal radii and the open-end radii exactly', () => {
    expect(crossingLobeRadii(0.4, 0.4, 0.01)).toEqual([0.4, 0.4]);
    expect(crossingLobeRadii(0.5, 0.2, 0.7)).toEqual([0.5, 0.2]);
  });

  it('limits the radius difference of nearly coincident circles and keeps the mean', () => {
    const [a, b] = crossingLobeRadii(0.6, 0.5, 0.1);
    expect(a - b).toBeCloseTo(CROTCH_NEST_LIMIT * 0.1, 9);
    expect((a + b) / 2).toBeCloseTo(0.55, 9);
    const [c, d] = crossingLobeRadii(0.5, 0.6, 0.1);
    expect(d - c).toBeCloseTo(CROTCH_NEST_LIMIT * 0.1, 9);
  });

  it('handles a zero separation and the extreme balance without NaN', () => {
    for (const [r1, r2, s] of [[0.5, 0.1, 0], [0.5, 0.1, 1e-12], [0.5, 0.1, 0.6]] as const) {
      const [a, b] = crossingLobeRadii(r1, r2, s);
      expect(Number.isFinite(a) && Number.isFinite(b)).toBe(true);
      expect(Math.abs(a - b)).toBeLessThanOrEqual(Math.abs(r1 - r2) + 1e-12);
    }
  });
});
