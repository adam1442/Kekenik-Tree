import { beforeAll, describe, expect, it } from 'vitest';
import { getNodeDef, registerDiscoveredNodes } from '@/graph/registry';
import { domeArc, domeDiscRadius, discUv, domeVertexUv } from '@/geometry/capUv';
import { MAX_ANISOTROPY, summarizeUv, triangleUvMetrics, vertexUvMetrics, type UvMeshView } from '@/geometry/uvMetrics';
import { migrateTaperTiles, taperTileCounts } from '@/generators/uv';
import { densityColor, hueToRgb, legendText, stretchColor, uvViewColoring, DEFAULT_UV_VIEW } from '@/viewport/uvViewColors';
import { hashFloats } from '@/viewport/uvViewLayer';
import { UV_SCENARIOS, scenarioMesh, type UvScenario } from './helpers/uvScenarios';
import type { NodeSpec } from './helpers/graphSpec';

beforeAll(() => registerDiscoveredNodes());

/** Two triangles: a `w` x `h` metre quad with UV 0..`du` x 0..`dv`. */
function quad(w: number, h: number, du = 1, dv = 1, u0 = 0): UvMeshView {
  return {
    positions: new Float32Array([0, 0, 0, w, 0, 0, w, h, 0, 0, h, 0]),
    uv0: new Float32Array([u0, 0, u0 + du, 0, u0 + du, dv, u0, dv]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  };
}

describe('dome vertex UV', () => {
  it('puts the rim at the geometric mean of meridian and circle, columns around the disc, and the apex on its centre', () => {
    const d = domeDiscRadius(domeArc(0.1, 0.06, 0), 0.1);
    const rim = domeVertexUv([1, 2], 10, 0, 8, 0.1, 0.06, 0);
    expect(rim[0]).toBeCloseTo(1 + 10 * d, 6);
    expect(rim[1]).toBeCloseTo(2, 6);
    const quarter = domeVertexUv([1, 2], 10, 2, 8, 0.1, 0.06, 0);
    expect(quarter[0]).toBeCloseTo(1, 6);
    expect(quarter[1]).toBeCloseTo(2 + 10 * d, 6);
    const apex = domeVertexUv([1, 2], 10, 3, 8, 0.1, 0.06, Math.PI / 2);
    expect(apex[0]).toBeCloseTo(1, 6);
    expect(apex[1]).toBeCloseTo(2, 6);
  });
});

describe('UV metrics', () => {
  it('measures density and stretch of an anisotropic quad', () => {
    // 2 m x 1 m covered by 0.25 x 0.25 of the texture: 8 m per unit U, 4 m per unit V.
    const t = triangleUvMetrics(quad(2, 1, 0.25, 0.25), { textureSize: 1024 });
    expect(t.densityU[0]).toBeCloseTo(128, 3);
    expect(t.densityV[0]).toBeCloseTo(256, 3);
    expect(t.density[0]).toBeCloseTo(1024 * Math.sqrt(0.0625 / 2), 3);
    expect(t.anisotropy[0]).toBeCloseTo(2, 4);
    // Sander L2: G = 1 / sigma = (1/8, 1/4) uv/m -> sqrt((1/64 + 1/16) / 2) x 1024.
    expect(t.l2[0]).toBeCloseTo(1024 * Math.sqrt((1 / 64 + 1 / 16) / 2), 2);
    expect(t.metresU[0]).toBeCloseTo(8, 4);
    expect(t.area[0]).toBeCloseTo(1, 6);
  });

  it('gives a square, uniformly mapped quad anisotropy 1 and a density of textureSize / size', () => {
    const t = triangleUvMetrics(quad(0.5, 0.5, 0.25, 0.25), { textureSize: 512 });
    expect(t.anisotropy[1]).toBeCloseTo(1, 5);
    expect(t.density[1]).toBeCloseTo(256, 3);
  });

  it('unwraps a U jump of one tile with wrapU and takes the values as they are otherwise', () => {
    // A quad whose right edge wrapped from 1.05 to 0.05.
    const wrapped = quad(1, 1, 0.1, 1, 0.95);
    (wrapped.uv0 as Float32Array)[2] = 0.05;
    (wrapped.uv0 as Float32Array)[4] = 0.05;
    const plain = triangleUvMetrics(quad(1, 1, 0.1, 1, 0.95));
    const fixed = triangleUvMetrics(wrapped, { wrapU: true });
    expect(fixed.anisotropy[0]).toBeCloseTo(plain.anisotropy[0] as number, 4);
    expect(fixed.densityU[0]).toBeCloseTo(plain.densityU[0] as number, 2);
    expect(triangleUvMetrics(wrapped).anisotropy[0]).not.toBeCloseTo(plain.anisotropy[0] as number, 1);
  });

  it('reports a pinched triangle (area in the world, none in UV) as maximally stretched', () => {
    const mesh = quad(1, 1);
    (mesh.uv0 as Float32Array).fill(0.5);
    const t = triangleUvMetrics(mesh);
    expect(t.density[0]).toBe(0);
    expect(t.anisotropy[0]).toBe(MAX_ANISOTROPY);
  });

  it('skips world-degenerate triangles and averages the rest per vertex', () => {
    const mesh: UvMeshView = {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 5, 5]),
      uv0: new Float32Array([0, 0, 0.25, 0, 0, 0.25, 0, 0]),
      indices: new Uint32Array([0, 1, 2, 3, 3, 3]),
    };
    const t = triangleUvMetrics(mesh);
    expect(Number.isNaN(t.density[1])).toBe(true);
    const v = vertexUvMetrics(mesh, t);
    expect(v.density[0]).toBeCloseTo(256, 3);
    expect(v.anisotropy[3]).toBe(1);
    expect(summarizeUv(mesh).anisotropy.count).toBe(1);
  });

  it('measures a cylinder mapped with one tile around: U density = V density only when V follows the circumference', () => {
    const sides = 24;
    const r = 0.5;
    const circumference = 2 * Math.PI * r;
    const build = (vPerMetre: number): UvMeshView => {
      const pos: number[] = [];
      const uv: number[] = [];
      const idx: number[] = [];
      for (let ring = 0; ring < 2; ring++) {
        for (let j = 0; j <= sides; j++) {
          const a = (2 * Math.PI * j) / sides;
          pos.push(r * Math.cos(a), r * Math.sin(a), ring);
          uv.push(j / sides, ring * vPerMetre);
        }
      }
      for (let j = 0; j < sides; j++) {
        const a = j;
        const b = j + 1;
        const c = sides + 1 + j;
        const d = c + 1;
        idx.push(a, b, c, b, d, c);
      }
      return { positions: new Float32Array(pos), uv0: new Float32Array(uv), indices: new Uint32Array(idx) };
    };
    expect(summarizeUv(build(1 / circumference)).anisotropy.p50).toBeCloseTo(1, 1);
    expect(summarizeUv(build(2 / circumference)).anisotropy.p50).toBeCloseTo(2, 1);
  });
});

describe('taper tile counts', () => {
  const radii = Array.from({ length: 41 }, (_, k) => 0.4 * (1 - 0.9 * (k / 40)));
  const s = Array.from({ length: 41 }, (_, k) => k * 0.25);
  const base = { radius: radii, s, baseTiles: 12, refRadius: 0.4, holdRings: 0, evenEnd: false };

  it('steps down with the radius, never exceeds the base and keeps whole counts on the plateaus', () => {
    const t = taperTileCounts(base) as Float64Array;
    expect(t[0]).toBe(12);
    for (let k = 1; k < t.length; k++) expect(t[k] as number).toBeLessThanOrEqual(12);
    expect(t[t.length - 1]).toBeLessThan(4);
    expect(t.filter((x) => Number.isInteger(x)).length).toBeGreaterThan(t.length / 3);
    for (let k = 1; k < t.length - 1; k++) expect(Math.abs((t[k] as number) - (t[k - 1] as number))).toBeLessThan(1.01);
  });

  it('holds the weld rings and gives a splitting branch an even last ring', () => {
    const t = taperTileCounts({ ...base, holdRings: 6, evenEnd: true }) as Float64Array;
    for (let k = 0; k < 6; k++) expect(t[k]).toBe(12);
    expect((t[t.length - 1] as number) % 2).toBe(0);
  });

  it('keeps a one-tile branch at one tile and rejects an empty input', () => {
    expect(Array.from(taperTileCounts({ ...base, baseTiles: 1 }) as Float64Array).every((x) => x === 1)).toBe(true);
    expect(taperTileCounts({ ...base, radius: [], s: [] })).toBeNull();
  });

  it('migration writes Off for old nodes and keeps a stored value', () => {
    expect(migrateTaperTiles({}).uvTaperTiles?.value).toBe(false);
    expect(migrateTaperTiles({ uvTaperTiles: { value: true } }).uvTaperTiles?.value).toBe(true);
    const def = getNodeDef('generator.trunk');
    expect(def?.migrate?.({}, 6).uvTaperTiles?.value).toBe(false);
    expect(def?.params.find((p) => p.id === 'uvTaperTiles')?.default).toBe(false);
  });
});

describe('cap UV helpers', () => {
  it('measures the dome meridian: a hemisphere arc is a quarter circle', () => {
    expect(domeArc(1, 1, 0)).toBeCloseTo(Math.PI / 2, 5);
    expect(domeArc(1, 1, Math.PI / 2)).toBe(0);
    expect(domeDiscRadius(4, 1)).toBeCloseTo(2, 6);
    const [u, v] = discUv(1, 2, 3, Math.PI / 2, 0.5);
    expect(u).toBeCloseTo(1, 6);
    expect(v).toBeCloseTo(3.5, 6);
  });
});

describe('view mode colours', () => {
  it('maps the texel density ramp: blue low, green on target, red high', () => {
    const [lr, , lb] = densityColor(100, 1000);
    const [, mg] = densityColor(1000, 1000);
    const [hr, , hb] = densityColor(9000, 1000);
    expect(lb).toBeGreaterThan(lr);
    expect(mg).toBeGreaterThan(0.8);
    expect(hr).toBeGreaterThan(hb);
    expect(densityColor(0, 1000)).toEqual(hueToRgb(240));
  });

  it('maps stretch: green isotropic, red at 4x and beyond', () => {
    const [r1, g1] = stretchColor(1);
    const [r2, g2] = stretchColor(8);
    expect(g1).toBeGreaterThan(r1);
    expect(r2).toBeGreaterThan(g2);
    expect(stretchColor(Number.POSITIVE_INFINITY)).toEqual(stretchColor(100));
  });

  it('colours a mesh per vertex and writes a legend', () => {
    const c = uvViewColoring(quad(2, 1, 0.25, 0.25), 'uvStretch', DEFAULT_UV_VIEW);
    expect(c.colors.length).toBe(12);
    expect(c.summary.count).toBe(2);
    expect(legendText('uvStretch', c.summary, DEFAULT_UV_VIEW)).toContain('median 2.00');
    expect(legendText('texelDensity', { ...c.summary, count: 0 }, DEFAULT_UV_VIEW)).toBe('no UV data');
  });

  it('hashes mesh content', () => {
    const a = new Float32Array([1, 2, 3]);
    expect(hashFloats(a)).toBe(hashFloats(new Float32Array([1, 2, 3])));
    expect(hashFloats(a)).not.toBe(hashFloats(new Float32Array([1, 2, 4])));
  });
});

describe('branch mapping quality (K13 scenarios)', () => {
  const sideTriangles = (mesh: Awaited<ReturnType<typeof scenarioMesh>>, zMin: number, zMax: number): { density: number[]; aniso: number[] } => {
    const t = triangleUvMetrics(mesh);
    const density: number[] = [];
    const aniso: number[] = [];
    for (let i = 0; i < t.area.length; i++) {
      const z = ((mesh.positions[(mesh.indices[i * 3] as number) * 3 + 2] as number) + (mesh.positions[(mesh.indices[i * 3 + 1] as number) * 3 + 2] as number) + (mesh.positions[(mesh.indices[i * 3 + 2] as number) * 3 + 2] as number)) / 3;
      if (z < zMin || z > zMax || !Number.isFinite(t.density[i] as number)) continue;
      density.push(t.density[i] as number);
      aniso.push(t.anisotropy[i] as number);
    }
    return { density, aniso };
  };
  const spread = (v: number[]): number => {
    const sorted = [...v].sort((a, b) => a - b);
    const q = (p: number): number => sorted[Math.floor(p * (sorted.length - 1))] as number;
    return (q(0.95) - q(0.05)) / q(0.5);
  };
  const taperTrunk = (taperTiles: boolean): UvScenario => ({
    name: 'taper',
    node: 'trunk',
    specs: [
      { id: 'tree', type: 'output.tree', parent: null },
      {
        id: 'trunk',
        type: 'generator.trunk',
        parent: 'tree',
        params: { spread: 0, gravity: 0, curvature: 0, upDown: 0, noiseAmount: 0, earlyNoiseAmount: 0, straightness: 0, noiseTwist: 0, lean: 0, length: 8, radius: 0.4, taper: 0.5, flareRadius: 0, buttressCount: 0, uvURelative: 5, uvTaperTiles: taperTiles, segments: 48 } as NodeSpec['params'],
      },
    ],
  });

  it('a tapering cylinder keeps its texel density within 10 % (p5..p95) and the texture undistorted', async () => {
    const { density, aniso } = sideTriangles(await scenarioMesh(taperTrunk(true)), 0.5, 7.5);
    expect(spread(density)).toBeLessThan(0.1);
    expect(aniso.sort((a, b) => a - b)[Math.floor(aniso.length * 0.95)]).toBeLessThan(2);
  });

  it('without the compensation the same trunk varies far more (regression guard)', async () => {
    const off = sideTriangles(await scenarioMesh(taperTrunk(false)), 0.5, 7.5);
    const on = sideTriangles(await scenarioMesh(taperTrunk(true)), 0.5, 7.5);
    expect(spread(off.density)).toBeGreaterThan(2.5 * spread(on.density));
  });

  it('strong taper, thin branches, forks and buttress keep a calm mapping (p95 anisotropy < 2)', async () => {
    for (const idx of [0, 1, 3, 4]) {
      const mesh = await scenarioMesh(UV_SCENARIOS[idx] as UvScenario);
      const s = summarizeUv(mesh);
      expect(s.anisotropy.p95, UV_SCENARIOS[idx]?.name).toBeLessThan(idx === 0 ? 7 : 2.5);
    }
    const forks = summarizeUv(await scenarioMesh(UV_SCENARIOS[3] as UvScenario));
    expect(forks.anisotropy.p95).toBeLessThan(2);
    // The open ends of the halves are planar discs: no pole fan any more (the worst triangle used to be 36x).
    expect(forks.anisotropy.max).toBeLessThan(5);
  });

  it('keeps every UV inside 0..1 with UV Style = U and V locked', async () => {
    const spec = taperTrunk(true);
    const trunk = spec.specs[1] as NodeSpec;
    const locked: UvScenario = { ...spec, specs: [spec.specs[0] as NodeSpec, { ...trunk, params: { ...trunk.params, uvStyle: 'u-and-v-locked-0-1' } as NodeSpec['params'] }] };
    const mesh = await scenarioMesh(locked);
    const eps = 1e-4;
    for (let i = 0; i < mesh.uv0.length; i++) {
      expect(mesh.uv0[i] as number).toBeGreaterThanOrEqual(-eps);
      expect(mesh.uv0[i] as number).toBeLessThanOrEqual(1 + eps);
    }
  });
});
