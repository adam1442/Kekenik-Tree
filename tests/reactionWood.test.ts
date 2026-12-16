import { describe, expect, it } from 'vitest';
import { SkeletonBuilder, type Skeleton } from '@/contracts/skeleton';
import { buildTubeMesh, type TubeOptions } from '@/geometry/tubeMesher';
import { REACTION_WOOD_BULGE, reactionWoodFactor, reactionWoodStrength, ringReactionWood } from '@/generators/skin';

const opts = (reactionWood: number): TubeOptions => ({
  maxGeneration: 4,
  radialSegments: () => 12,
  color: () => [0.2, 0.15, 0.1],
  uvMetres: 1,
  materialId: 'bark',
  reactionWood,
});

/** A branch that leaves horizontally and bends up through a quarter circle of 0.4 m radius (hard bend), radius 0.06 m. */
function bentBranch(): Skeleton {
  const sb = new SkeletonBuilder();
  sb.beginBranch(-1, -1, 0);
  for (let i = 0; i < 14; i++) {
    const a = (i / 13) * (Math.PI / 2);
    sb.addPoint(0.4 * Math.sin(a), 0, 0.4 * (1 - Math.cos(a)), 0.06);
  }
  sb.endBranch();
  return sb.build();
}

describe('reaction wood', () => {
  it('strength is 0 without Amount or strain, grows with strain and horizontality, and is capped', () => {
    expect(reactionWoodStrength(0.2, 1, 0)).toBe(0);
    expect(reactionWoodStrength(0, 1, 1)).toBe(0);
    expect(reactionWoodStrength(0.2, 1, 1)).toBeGreaterThan(reactionWoodStrength(0.1, 1, 1));
    expect(reactionWoodStrength(0.2, 0, 1)).toBeLessThan(reactionWoodStrength(0.2, 1, 1));
    expect(reactionWoodStrength(9, 1, 1)).toBeCloseTo(REACTION_WOOD_BULGE, 9);
  });

  it('the factor swells the underside only and never shrinks', () => {
    expect(reactionWoodFactor(0.3, 1)).toBe(1);
    expect(reactionWoodFactor(0.3, 0)).toBe(1);
    expect(reactionWoodFactor(0.3, -1)).toBeCloseTo(1.3, 9);
    expect(reactionWoodFactor(0.3, -0.5)).toBeGreaterThan(1);
    expect(reactionWoodFactor(0.3, -0.5)).toBeLessThan(reactionWoodFactor(0.3, -1));
  });

  it('ring strength follows the turn of the tangents: none on a straight line, some on a bend', () => {
    const straight = new Float64Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const bend = new Float64Array([1, 0, 0, Math.SQRT1_2, 0, Math.SQRT1_2, 0, 0, 1]);
    const arc = [0, 0.1, 0.2];
    expect(ringReactionWood(straight, arc, 1, 3, 0.05, 1)).toBe(0);
    expect(ringReactionWood(bend, arc, 1, 3, 0.05, 1)).toBeGreaterThan(0);
    expect(ringReactionWood(bend, arc, 1, 3, 0.05, 0)).toBe(0);
  });

  it('the mesher moves vertices on the underside outwards and leaves everything else where it was', () => {
    const off = buildTubeMesh(bentBranch(), opts(0));
    const on = buildTubeMesh(bentBranch(), opts(1));
    expect(on.positions.length).toBe(off.positions.length);
    let moved = 0;
    let minDz = 0;
    for (let i = 0; i < off.positions.length; i += 3) {
      const dz = (on.positions[i + 2] as number) - (off.positions[i + 2] as number);
      const dist = Math.hypot((on.positions[i] as number) - (off.positions[i] as number), (on.positions[i + 1] as number) - (off.positions[i + 1] as number), dz);
      if (dist > 1e-9) {
        moved++;
        expect(dz).toBeLessThan(1e-7);
        minDz = Math.min(minDz, dz);
      }
    }
    expect(moved).toBeGreaterThan(0);
    expect(minDz).toBeLessThan(-0.002);
  });
});
