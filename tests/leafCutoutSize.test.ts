import { beforeAll, describe, expect, it } from 'vitest';
import { CancellationSource, type NodeContext, type NodeInputs } from '@/contracts/nodes';
import type { CutoutMesh } from '@/contracts/material';
import type { MeshData } from '@/contracts/mesh';
import { defaultParamState, type NodeParams } from '@/contracts/params';
import { SkeletonBuilder } from '@/contracts/skeleton';
import { createLogger } from '@/core/logger';
import { Rng } from '@/core/rng';
import { getNodeDef, migrateNodeParams, registerDiscoveredNodes } from '@/graph/registry';
import { buildCutoutGeometry } from '@/materials/cutouts/buildCutoutGeometry';
import { cardMetric, cutoutAspect, defaultAxisFor, ensureCutoutAttachmentData, outlineBounds } from '@/materials/cutouts/frame';
import { rebuildCutoutLods } from '@/materials/cutouts/lod';
import { createDefaultCutoutMesh, updateCutoutBounds } from '@/materials/cutouts/ops';
import { setMaterialSource } from '@/materials/materialSource';

beforeAll(() => registerDiscoveredNodes());

type P2 = [number, number];
/** Leaf-shaped outline, 0.5 wide and 1 high (aspect 0.5), pivot at the bottom. */
const SHAPE: P2[] = [[0.25, 0], [0.5, 0.35], [0.5, 0.7], [0.25, 1], [0, 0.7], [0, 0.35]];

/** The same shape drawn at `fraction` of the texture, bottom-centred at u = 0.5. */
function cutoutAt(id: string, fraction: number): CutoutMesh {
  const c = createDefaultCutoutMesh(id, id, 'leaf');
  c.outline = SHAPE.map(([u, v]): P2 => [0.5 + (u - 0.25) * fraction, v * fraction]);
  c.straightenAxis = defaultAxisFor(c);
  c.pivot = [c.straightenAxis[0]![0], c.straightenAxis[0]![1]];
  rebuildCutoutLods(c);
  ensureCutoutAttachmentData(c);
  updateCutoutBounds(c);
  return c;
}

function leafMesh(cutout: CutoutMesh, over: Record<string, unknown> = {}, type = 'generator.leaf'): MeshData {
  setMaterialSource({ materials: () => [], sets: () => [], displacements: () => [], masks: () => [], cutoutMeshes: () => [cutout], season: () => 0.5 });
  const sb = new SkeletonBuilder();
  sb.beginBranch(-1, -1, 0);
  for (let i = 0; i <= 4; i++) sb.addPoint(0, 0, i * 0.5, 0.03);
  sb.endBranch();
  const def = getNodeDef(type);
  if (!def) throw new Error(`${type} is not registered`);
  const p: NodeParams = {};
  for (const d of def.params) p[d.id] = defaultParamState(d);
  const all: Record<string, unknown> = { number: 1, first: 0.5, last: 0.5, leafBend: 0, droopAmount: 0, leafTwist: 0, ...over };
  for (const [k, v] of Object.entries(all)) p[k] = { ...(p[k] as NodeParams[string]), value: v as never };
  p.leafTypes = { ...(p.leafTypes as NodeParams[string]), value: [{ material: 'leaf', mesh: cutout.id, weight: 1 }] as never };
  const ctx: NodeContext = { nodeId: 'n', name: 'n', rng: new Rng(5), seed: 5, cancel: new CancellationSource().token, lod: 0, logger: createLogger('dev', 'error') };
  const inputs: NodeInputs = { parent: [{ kind: 'Structure', value: { skeleton: sb.build() } }] };
  const out = def.evaluate(ctx, inputs, p) as Record<string, { value: unknown }>;
  return out.geometry?.value as MeshData;
}

/** Diagonal of the bounding box: the size of the leaf, independent of where it sits. */
const extent = (m: MeshData): number => {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.positions.length; i++) {
    const k = i % 3;
    lo[k] = Math.min(lo[k] as number, m.positions[i] as number);
    hi[k] = Math.max(hi[k] as number, m.positions[i] as number);
  }
  return Math.hypot(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!);
};

const sameMesh = (a: MeshData, b: MeshData, eps = 1e-5): void => {
  expect(a.positions.length).toBe(b.positions.length);
  for (let i = 0; i < a.positions.length; i++) expect(Math.abs((a.positions[i] as number) - (b.positions[i] as number))).toBeLessThan(eps);
};

describe('K10 - leaf size independent of the cutout size', () => {
  it('the outline aspect ignores where and how large the outline was drawn', () => {
    expect(outlineBounds(cutoutAt('a', 1))).toEqual({ w: 0.5, h: 1 });
    expect(cutoutAspect(cutoutAt('a', 1))).toBeCloseTo(0.5, 9);
    expect(cutoutAspect(cutoutAt('b', 0.2))).toBeCloseTo(0.5, 9);
  });

  it('the same shape drawn at 20 % and 100 % gives identical leaves (Normalised)', () => {
    const big = leafMesh(cutoutAt('big', 1), { leafSizeMode: 'normalised' });
    const small = leafMesh(cutoutAt('small', 0.2), { leafSizeMode: 'normalised' });
    expect(big.positions.length).toBeGreaterThan(0);
    sameMesh(big, small);
    // Texture square (legacy) is what used to make small outlines small leaves.
    const legacyBig = leafMesh(cutoutAt('big', 1), { leafSizeMode: 'texture-square' });
    const legacySmall = leafMesh(cutoutAt('small', 0.2), { leafSizeMode: 'texture-square' });
    expect(extent(legacySmall)).toBeLessThan(extent(legacyBig) * 0.9);
  });

  it('Height x Size set the leaf size and the cutout does not', () => {
    const c = cutoutAt('c', 0.2);
    const one = extent(leafMesh(c, { leafSizeMode: 'normalised', leafSize: 1 }));
    const two = extent(leafMesh(c, { leafSizeMode: 'normalised', leafSize: 2 }));
    expect(two).toBeGreaterThan(one * 1.2);
    const tall = extent(leafMesh(c, { leafSizeMode: 'normalised', height: 1 }));
    expect(tall).toBeGreaterThan(one * 1.2);
  });

  it('the generated card has the outline aspect; Width is an aspect multiplier', () => {
    const c = cutoutAt('c', 0.2);
    const size = (w: number, h: number): { w: number; h: number } => {
      const m = buildCutoutGeometry(c, 'high', { origin: [0, 0, 0], axis: [0, 1, 0], side: [1, 0, 0], width: w, length: h, normalized: true, applyPanelTransform: false });
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i < m.positions.length; i += 3) {
        x0 = Math.min(x0, m.positions[i] as number);
        x1 = Math.max(x1, m.positions[i] as number);
        y0 = Math.min(y0, m.positions[i + 1] as number);
        y1 = Math.max(y1, m.positions[i + 1] as number);
      }
      return { w: x1 - x0, h: y1 - y0 };
    };
    const base = size(0.5 * 0.8, 0.8);
    expect(base.h).toBeCloseTo(0.8, 5);
    expect(base.w / base.h).toBeCloseTo(cutoutAspect(c), 5);
    const wide = size(0.5 * 0.8 * 2, 0.8);
    expect(wide.w / wide.h).toBeCloseTo(cutoutAspect(c) * 2, 5);
    const m = cardMetric(c, 0.4, 0.8, true);
    expect(m.w * 0.5 * 0.2).toBeCloseTo(0.4 * 0.2 * 0.5 / 0.1, 9); // outline width (0.1 UV) maps to 0.4 m
    expect(m.h * 0.2).toBeCloseTo(0.8, 9);
  });

  it('Normalised works for batched leaves too', () => {
    sameMesh(
      leafMesh(cutoutAt('big', 1), { leafSizeMode: 'normalised' }, 'generator.batchedLeaf'),
      leafMesh(cutoutAt('small', 0.2), { leafSizeMode: 'normalised' }, 'generator.batchedLeaf'),
    );
  });
});

describe('K10 - old projects keep their leaf size', () => {
  it('migration: "Use actual size" becomes Cutout real size, everything else the Texture square', () => {
    const actual = migrateNodeParams('generator.leaf', { leafUseActualSize: { value: true } }, 3);
    expect(actual.leafSizeMode?.value).toBe('cutout-real-size');
    expect(actual.leafUseActualSize).toBeUndefined();
    expect(migrateNodeParams('generator.leaf', { leafUseActualSize: { value: false } }, 3).leafSizeMode?.value).toBe('texture-square');
    expect(migrateNodeParams('generator.leaf', {}, 3).leafSizeMode?.value).toBe('texture-square');
    expect(migrateNodeParams('generator.batchedLeaf', {}, 2).leafSizeMode?.value).toBe('texture-square');
    expect(migrateNodeParams('generator.leaf', { leafSizeMode: { value: 'normalised' } }, 3).leafSizeMode?.value).toBe('normalised');
  });

  it('Cutout real size uses boundsMeters exactly as before and ignores Size and the outline drawing', () => {
    const c = cutoutAt('c', 0.2);
    const legacy = leafMesh(c, { leafSizeMode: undefined, leafUseActualSize: true, leafSize: 1 });
    sameMesh(leafMesh(c, { leafSizeMode: 'cutout-real-size', leafSize: 1 }), legacy);
    sameMesh(leafMesh(c, { leafSizeMode: 'cutout-real-size', leafSize: 4 }), legacy);
    const bigger = cutoutAt('c', 0.2);
    bigger.boundsMeters = [bigger.boundsMeters[0] * 2, bigger.boundsMeters[1] * 2];
    expect(extent(leafMesh(bigger, { leafSizeMode: 'cutout-real-size' }))).toBeGreaterThan(extent(legacy) * 1.5);
  });

  it('a node without the option sizes by the texture square', () => {
    const c = cutoutAt('c', 0.5);
    sameMesh(leafMesh(c, { leafSizeMode: undefined }), leafMesh(c, { leafSizeMode: 'texture-square' }));
  });
});
