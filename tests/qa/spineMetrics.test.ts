import { beforeAll, describe, expect, it } from 'vitest';
import type { ParamValue } from '@/contracts/params';
import { registerDiscoveredNodes } from '@/graph/registry';
import { spectrumSlope, spineMetrics, type SpineMetrics } from '@/qa';
import { buildGraph, type NodeSpec } from '../helpers/graphSpec';
import { evaluateSkeletons, spinePolylines } from '../helpers/spineProbe';

beforeAll(() => registerDiscoveredNodes());

/** Packed xyz of a planar curve `y(x)` sampled at `n` points over `[0, 1]`. */
const curve = (n: number, y: (x: number) => number): Float64Array => Float64Array.from({ length: n * 3 }, (_, i) => (i % 3 === 0 ? i / 3 / (n - 1) : i % 3 === 1 ? y(i / 3 / (n - 1)) : 0));

describe('spineMetrics', () => {
  it('a straight line has tortuosity 1 and no curvature', () => {
    const m = spineMetrics(curve(20, () => 0), 20);
    expect(m.tortuosity).toBeCloseTo(1, 6);
    expect(m.length).toBeCloseTo(1, 6);
    expect(m.straightRunMax).toBe(0);
  });

  it('a circular arc has constant curvature: no curvature change, a long arc', () => {
    const arc = curve(40, (x) => Math.sqrt(1 - (x * 0.6) ** 2) * 2);
    const m = spineMetrics(arc, 40);
    expect(m.tortuosity).toBeGreaterThan(1);
    expect(m.maxCurvatureChange).toBeLessThan(1);
  });

  it('a corner shows up as a large curvature change, a smooth bend does not', () => {
    const corner = spineMetrics(curve(30, (x) => Math.abs(x - 0.5)), 30);
    const smooth = spineMetrics(curve(30, (x) => 0.2 * Math.sin(2 * Math.PI * x)), 30);
    expect(corner.maxCurvatureChange).toBeGreaterThan(smooth.maxCurvatureChange);
  });

  it('measures the taper: a thickening branch is not monotonic', () => {
    const line = curve(10, () => 0);
    expect(spineMetrics(line, 10, Float64Array.from({ length: 10 }, (_, i) => 1 - i * 0.05)).taperMonotonicity).toBe(1);
    expect(spineMetrics(line, 10, Float64Array.from({ length: 10 }, (_, i) => 1 + (i % 2) * 0.1 - i * 0.01)).taperMonotonicity).toBeLessThan(0.7);
  });

  it('the spectrum slope of white noise is about 0 and of integrated noise about -2', () => {
    let seed = 12345;
    const white = Float64Array.from({ length: 256 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296 - 0.5;
    });
    expect(Math.abs(spectrumSlope(white))).toBeLessThan(0.6);
    let acc = 0;
    const walk = white.map((v) => (acc += v));
    expect(spectrumSlope(walk)).toBeLessThan(-1.2);
  });
});

const SPECIES: Record<string, Record<string, ParamValue>> = {
  oak: { length: 3.5, gravity: 0.16, noiseAmount: 0.25 },
  birch: { length: 2.6, gravity: 0.3, noiseAmount: 0.12 },
  pine: { length: 2.2, gravity: 0.1, noiseAmount: 0.06, curvature: 0.02 },
  willow: { length: 4, gravity: 0.6, noiseAmount: 0.15 },
  acacia: { length: 3, gravity: 0.05, noiseAmount: 0.3, earlyNoiseAmount: 0.1 },
  baobab: { length: 2.5, gravity: 0, noiseAmount: 0.35 },
};

/** Mean metrics over the branches (longer than 0.5 m) of a trunk with branches, over two seeds. */
async function measureSpecies(params: Record<string, ParamValue>, natural: boolean): Promise<SpineMetrics> {
  const specs: NodeSpec[] = [
    { id: 'tree', type: 'output.tree', parent: null },
    { id: 'trunk', type: 'generator.trunk', parent: 'tree' },
    { id: 'branch', type: 'generator.branch', parent: 'trunk', params: { number: 14, ...params } as NodeSpec['params'] },
  ];
  const all: SpineMetrics[] = [];
  for (const seed of [1, 2]) {
    const sk = (await evaluateSkeletons(buildGraph(specs, { naturalDefaults: natural }), seed)).get('branch');
    if (!sk) throw new Error('branch skeleton expected');
    for (const l of spinePolylines(sk)) {
      const m = spineMetrics(l.points, l.count, l.radius);
      if (m.length > 0.5) all.push(m);
    }
  }
  const mean = (pick: (m: SpineMetrics) => number): number => all.reduce((s, m) => s + pick(m), 0) / Math.max(1, all.length);
  return {
    length: mean((m) => m.length),
    tortuosity: mean((m) => m.tortuosity),
    curvatureSlope: mean((m) => m.curvatureSlope),
    maxCurvatureChange: mean((m) => m.maxCurvatureChange),
    straightRunMedian: mean((m) => m.straightRunMedian),
    straightRunMax: mean((m) => m.straightRunMax),
    taperMonotonicity: mean((m) => m.taperMonotonicity),
  };
}

describe('spine realism before / after (6 species)', () => {
  it('prints the metrics of the original noise and of the natural defaults and keeps the natural ones inside the targets', async () => {
    const rows: string[] = ['species  | tortuosity | curvature slope | max curv. change | straight run median | taper monotonic  (original noise > natural defaults)'];
    const natural = new Map<string, SpineMetrics>();
    for (const [name, params] of Object.entries(SPECIES)) {
      const before = await measureSpecies(params, false);
      const after = await measureSpecies(params, true);
      natural.set(name, after);
      const pair = (b: number, a: number, d = 3): string => `${b.toFixed(d)} > ${a.toFixed(d)}`;
      rows.push(
        `${name.padEnd(8)} | ${pair(before.tortuosity, after.tortuosity)} | ${pair(before.curvatureSlope, after.curvatureSlope, 2)} | ${pair(before.maxCurvatureChange, after.maxCurvatureChange, 2)} | ${pair(before.straightRunMedian, after.straightRunMedian, 2)} | ${pair(before.taperMonotonicity, after.taperMonotonicity, 2)}`,
      );
    }
    console.info(`\nSpine realism (mean over branches, seeds 1 and 2)\n${rows.join('\n')}\n`);
    // Targets: docs/REALISM_TARGETS.md > Spine
    for (const [name, after] of natural) {
      expect(after.tortuosity, `${name} tortuosity`).toBeGreaterThan(1.02);
      expect(after.tortuosity, `${name} tortuosity`).toBeLessThan(1.4);
      expect(after.curvatureSlope, `${name} slope`).toBeGreaterThan(-2.2);
      expect(after.curvatureSlope, `${name} slope`).toBeLessThan(-0.7);
      expect(after.maxCurvatureChange, `${name} curvature change`).toBeLessThan(3);
      expect(after.taperMonotonicity, `${name} taper`).toBeGreaterThan(0.9);
    }
  });
});
