import { beforeAll, describe, expect, it } from 'vitest';
import type { ParamValue } from '@/contracts/params';
import { getCurvePreset } from '@/core/curve/presets';
import { evaluateCurve } from '@/core/curve';
import { createSimplex } from '@/core/noise';
import { Rng } from '@/core/rng';
import {
  EARLY_BANDS,
  LATE_BANDS,
  bandAmplitudes,
  createPerturbance,
  curlHeadingRate,
  droopRate,
  migrateNaturalNoise,
  noiseSubsteps,
  phototropismAngle,
  radiusAmplitude,
  scaledBands,
  steerToward,
} from '@/generators/spine';
import { GraphModel } from '@/graph/model/graphModel';
import { getNodeDef, registerDiscoveredNodes } from '@/graph/registry';
import { migrateGraphNodes } from '@/app/project/format';
import type { GraphJSON } from '@/contracts/project';
import { spineMetrics } from '@/qa';
import golden from './fixtures/spineGolden.json';
import { buildGraph, type NodeSpec } from './helpers/graphSpec';
import { evaluateSkeletons, positionHash, spinePolylines } from './helpers/spineProbe';

beforeAll(() => registerDiscoveredNodes());

/** A trunk with every other bend switched off, so only the noise under test shapes it. */
const FLAT: Record<string, ParamValue> = {
  spread: 0,
  gravity: 0,
  upDown: 0,
  curvature: 0,
  twist: 0,
  straightness: 0,
  noiseTwist: 0,
  earlyNoiseAmount: 0,
  noiseAmount: 0,
  perturbDisturbance: 0,
  phototropism: 0,
  droop: 0,
  reactionWood: 0,
  splitsChance: 0,
  segments: 64,
  length: 10,
  noiseModel: 'natural',
};

async function trunk(params: Record<string, ParamValue>, seed = 1) {
  const specs: NodeSpec[] = [
    { id: 'tree', type: 'output.tree', parent: null },
    { id: 'trunk', type: 'generator.trunk', parent: 'tree', params: { ...FLAT, ...params } as NodeSpec['params'] },
  ];
  const sk = (await evaluateSkeletons(buildGraph(specs), seed)).get('trunk');
  if (!sk) throw new Error('trunk skeleton expected');
  const line = spinePolylines(sk, 3).sort((a, b) => b.count - a.count)[0];
  if (!line) throw new Error('trunk spine expected');
  return line;
}

const arcLength = (p: Float32Array): number => {
  let s = 0;
  for (let i = 1; i < p.length / 3; i++) s += Math.hypot((p[i * 3] as number) - (p[i * 3 - 3] as number), (p[i * 3 + 1] as number) - (p[i * 3 - 2] as number), (p[i * 3 + 2] as number) - (p[i * 3 - 1] as number));
  return s;
};

describe('curl noise (pure)', () => {
  const sample = (seed: number, s: number): [number, number] => {
    const out = new Float64Array(2);
    const bands = scaledBands(LATE_BANDS, 1);
    curlHeadingRate(createSimplex(seed), s, 3, 0.5, bands, bandAmplitudes(bands, 0.2, 5, 0), out);
    return [out[0] as number, out[1] as number];
  };

  it('is deterministic and seed-controlled', () => {
    expect(sample(5, 1.234)).toEqual(sample(5, 1.234));
    expect(sample(6, 1.234)).not.toEqual(sample(5, 1.234));
  });

  it('is continuous: neighbouring arc lengths give nearby rates', () => {
    let worst = 0;
    let sq = 0;
    for (let i = 0; i < 400; i++) {
      const a = sample(3, i * 0.005);
      const b = sample(3, (i + 1) * 0.005);
      worst = Math.max(worst, Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
      sq += a[0] ** 2 + a[1] ** 2;
    }
    // A jump would be several times the RMS; a continuous rate moves by a fraction of it per step
    expect(worst / Math.sqrt(sq / 800)).toBeLessThan(1.2);
  });

  it('integrates to a bounded heading whose RMS is the amplitude (within 25 %)', () => {
    const out = new Float64Array(2);
    const bands = Float64Array.of(0.1);
    const amps = Float64Array.of(1);
    let sq = 0;
    let n = 0;
    let worst = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const g = createSimplex(seed * 977);
      const heading: number[] = [];
      let theta = 0;
      for (let i = 0; i < 4000; i++) {
        curlHeadingRate(g, i * 0.0005, 2, 3.1, bands, amps, out);
        theta += (out[0] as number) * 0.0005;
        heading.push(theta);
      }
      const mean = heading.reduce((a, b) => a + b, 0) / heading.length;
      for (const t of heading) {
        sq += (t - mean) ** 2;
        n++;
        worst = Math.max(worst, Math.abs(t - mean));
      }
    }
    const rms = Math.sqrt(sq / n);
    expect(rms).toBeGreaterThan(0.45);
    expect(rms).toBeLessThan(1.5);
    expect(worst).toBeLessThan(6);
  });

  it('keeps the bands in the documented wavelength ranges', () => {
    expect(Math.min(...EARLY_BANDS)).toBeGreaterThanOrEqual(0.4);
    expect(Math.max(...EARLY_BANDS)).toBeLessThanOrEqual(1);
    expect(LATE_BANDS.filter((w) => w >= 0.1 && w <= 0.25)).toHaveLength(2);
    expect(Math.min(...LATE_BANDS)).toBeLessThan(0.05);
  });

  it('Smooth removes the amplitude, Turbulence shortens the waves and coarse steps get substeps', () => {
    const bands = scaledBands(LATE_BANDS, 1);
    expect(Array.from(bandAmplitudes(bands, 0.3, 5, 1))).toEqual([0, 0, 0]);
    expect(bandAmplitudes(bands, 0.3, 5, 0.5)[0] as number).toBeLessThan(bandAmplitudes(bands, 0.3, 5, 0)[0] as number);
    expect(scaledBands(LATE_BANDS, 2)[0]).toBeCloseTo((LATE_BANDS[0] as number) / 2, 12);
    expect(noiseSubsteps(bands, 24)).toBeGreaterThan(noiseSubsteps(bands, 400));
    expect(noiseSubsteps(bands, 4000)).toBe(1);
  });
});

describe('natural noise on a spine', () => {
  it('Smooth = 1 gives a straight spine, Smooth = 0 does not', async () => {
    const chord = (p: Float32Array, count: number): number =>
      Math.hypot(...([0, 1, 2].map((c) => (p[(count - 1) * 3 + c] as number) - (p[c] as number)) as [number, number, number]));
    const flat = await trunk({ noiseAmount: 0.6, noiseSmooth: 1 });
    expect(arcLength(flat.points) / chord(flat.points, flat.count)).toBeLessThan(1.0001);
    const bent = await trunk({ noiseAmount: 0.6, noiseSmooth: 0 });
    expect(arcLength(bent.points) / chord(bent.points, bent.count)).toBeGreaterThan(1.001);
  });

  it('Late noise bends the spine and is repeatable per seed', async () => {
    const a = await trunk({ noiseAmount: 0.4, noiseSeed: 1 });
    const b = await trunk({ noiseAmount: 0.4, noiseSeed: 1 });
    const c = await trunk({ noiseAmount: 0.4, noiseSeed: 2 });
    expect(Array.from(a.points)).toEqual(Array.from(b.points));
    expect(Array.from(c.points)).not.toEqual(Array.from(a.points));
    expect(spineMetrics(a.points, a.count).tortuosity).toBeGreaterThan(1.001);
  });

  it('Early Threshold delays the noise', async () => {
    const baseline = await trunk({});
    const delayed = await trunk({ earlyNoiseAmount: 0.3, earlyNoiseThreshold: 0.6 });
    const eager = await trunk({ earlyNoiseAmount: 0.3, earlyNoiseThreshold: 0 });
    // The first 50 % of the arc (the trunk grows upwards, so z is the arc length) is the same as without noise
    const sharedPoints = (other: Float32Array): number => {
      let shared = 0;
      for (let i = 0; i < baseline.count && (baseline.points[i * 3 + 2] as number) < 5; i++) {
        const same = [0, 1, 2].every((c) => Math.abs((baseline.points[i * 3 + c] as number) - (other[i * 3 + c] as number)) < 1e-4);
        if (!same) return shared;
        shared++;
      }
      return shared;
    };
    expect(sharedPoints(delayed.points)).toBeGreaterThanOrEqual(4);
    expect(sharedPoints(eager.points)).toBeLessThan(4);
    expect(spineMetrics(delayed.points, delayed.count).tortuosity).toBeGreaterThan(1.0005);
  });

  it('preserves the arc length within 1 % (noise is a heading change, not an offset)', async () => {
    const straight = await trunk({});
    const noisy = await trunk({ earlyNoiseAmount: 0.3, noiseAmount: 0.5, perturbDisturbance: 0.3, segments: 128 });
    expect(arcLength(noisy.points) / arcLength(straight.points)).toBeGreaterThan(0.99);
    expect(arcLength(noisy.points) / arcLength(straight.points)).toBeLessThan(1.01);
  });

  it('has no kinks at any segment count', async () => {
    const changes: number[] = [];
    for (const segments of [24, 48, 96, 160]) {
      const line = await trunk({ earlyNoiseAmount: 0.25, noiseAmount: 0.4, segments });
      changes.push(spineMetrics(line.points, line.count).maxCurvatureChange);
    }
    for (const c of changes) expect(c).toBeLessThan(6);
  });

  it('has a 1/f-like curvature spectrum (slope between -2.2 and -0.2, averaged over seeds)', async () => {
    let sum = 0;
    const seeds = [1, 2, 3, 4, 5, 6];
    for (const seed of seeds) {
      const line = await trunk({ earlyNoiseAmount: 0.2, noiseAmount: 0.4, segments: 128, accuracy: 128 }, seed);
      sum += spineMetrics(line.points, line.count).curvatureSlope;
    }
    const slope = sum / seeds.length;
    expect(slope).toBeGreaterThan(-2.2);
    expect(slope).toBeLessThan(-0.2);
  });

  it('thin tips wobble more than the base with a negative radius exponent', async () => {
    const wobble = async (exponent: number): Promise<number> => {
      const line = await trunk({ noiseAmount: 0.5, noiseRadiusExponent: exponent, taper: 0.9, segments: 96 });
      return spineMetrics(line.points, line.count).tortuosity;
    };
    expect(await wobble(-1)).toBeGreaterThan(await wobble(0));
  });
});

describe('perturbance', () => {
  it('is deterministic and silent at Disturbance 0', () => {
    const make = (disturbance: number): Float64Array => {
      const out = new Float64Array(2);
      createPerturbance({ disturbance, frequency: 3, jink: 0.5, returnStrength: 0 }, 4, new Rng(9)).rate(1.7, out);
      return out;
    };
    expect(Array.from(make(0.4))).toEqual(Array.from(make(0.4)));
    expect(Array.from(make(0))).toEqual([0, 0]);
  });

  it('Jink amount sharpens the transitions between kicks', () => {
    const steepness = (jink: number): number => {
      const p = createPerturbance({ disturbance: 1, frequency: 2, jink, returnStrength: 0 }, 6, new Rng(4));
      const a = new Float64Array(2);
      const b = new Float64Array(2);
      let worst = 0;
      for (let i = 0; i < 1200; i++) {
        p.rate(i * 0.005, a);
        p.rate((i + 1) * 0.005, b);
        worst = Math.max(worst, Math.abs((b[0] as number) - (a[0] as number)));
      }
      return worst;
    };
    expect(steepness(0.9)).toBeGreaterThan(steepness(0) * 2);
  });

  it('Return brings the branch back towards its original direction', async () => {
    const drift = async (ret: number): Promise<number> => {
      let total = 0;
      for (const seed of [1, 2, 3, 4]) {
        const line = await trunk({ perturbDisturbance: 0.5, perturbFrequency: 3, perturbReturn: ret, noiseRadiusExponent: 0, segments: 64 }, seed);
        const n = line.count - 1;
        total += Math.hypot((line.points[n * 3] as number) - (line.points[0] as number), (line.points[n * 3 + 1] as number) - (line.points[1] as number));
      }
      return total;
    };
    expect(await drift(1)).toBeLessThan(await drift(0));
  });
});

describe('growth tendencies', () => {
  it('droop grows with length squared and with thinness', () => {
    expect(droopRate(1, 2, 0.02)).toBeCloseTo(4 * droopRate(1, 1, 0.02), 6);
    expect(droopRate(1, 1, 0.01)).toBeGreaterThan(droopRate(1, 1, 0.04));
    expect(droopRate(0, 3, 0.01)).toBe(0);
    expect(droopRate(5, 20, 0.001)).toBeLessThanOrEqual(4);
  });

  it('phototropism turns a horizontal direction towards +Z and grows with the generation', () => {
    const dir: [number, number, number] = [1, 0, 0];
    steerToward(dir, [0, 0, 1], phototropismAngle(1, 0.5, 0, 1, 10));
    expect(dir[2]).toBeGreaterThan(0);
    expect(phototropismAngle(1, 0.5, 3, 1, 10)).toBeGreaterThan(phototropismAngle(1, 0.5, 0, 1, 10));
    const up: [number, number, number] = [0, 0, 1];
    steerToward(up, [0, 0, 1], 0.5);
    expect(up).toEqual([0, 0, 1]);
  });

  it('radius amplitude is exactly neutral at exponent 0', () => {
    expect(radiusAmplitude(0.3, 0)).toBe(1);
    expect(radiusAmplitude(0.3, -0.5)).toBeGreaterThan(1);
  });

  it('the Natural curve preset is an apical dominance profile: longest low, shortest at the tip', () => {
    const c = getCurvePreset('natural');
    expect(evaluateCurve(c, 0.25)).toBeGreaterThan(evaluateCurve(c, 0));
    expect(evaluateCurve(c, 0.25)).toBeGreaterThan(evaluateCurve(c, 0.65));
    expect(evaluateCurve(c, 1)).toBeLessThan(evaluateCurve(c, 0.65));
    expect(evaluateCurve(c, 1)).toBeGreaterThan(0.1);
  });
});

describe('old projects', () => {
  const NEW_IDS = ['noiseModel', 'noiseRadiusExponent', 'perturbDisturbance', 'perturbFrequency', 'perturbJink', 'perturbReturn', 'phototropism', 'phototropismOrder', 'droop', 'reactionWood'];
  const OLD_VERSIONS = { 'generator.trunk': 5, 'generator.branch': 6, 'generator.root': 5, 'generator.spine': 5 };

  it('new nodes get the natural defaults', () => {
    for (const type of ['generator.trunk', 'generator.branch', 'generator.root', 'generator.spine']) {
      const def = getNodeDef(type);
      expect(def?.params.find((p) => p.id === 'noiseModel')?.default).toBe('natural');
    }
  });

  it('migration is idempotent and keeps stored values', () => {
    const once = migrateNaturalNoise({ droop: { value: 0.7 } });
    expect(once.droop?.value).toBe(0.7);
    expect(once.noiseModel?.value).toBe('legacy');
    expect(migrateNaturalNoise(once)).toEqual(once);
  });

  it('evaluate identically to the code before the natural noise (golden position hashes)', async () => {
    for (const seed of [1, 7]) {
      const model = buildGraph([
        { id: 'tree', type: 'output.tree', parent: null },
        { id: 'trunk', type: 'generator.trunk', parent: 'tree' },
        { id: 'branch', type: 'generator.branch', parent: 'trunk' },
        { id: 'twig', type: 'generator.branch', parent: 'branch', params: { jinkAmount: 0.6, noiseSmooth: 0.3, earlyNoiseThreshold: 0.3 } },
        { id: 'root', type: 'generator.root', parent: 'tree' },
      ]);
      // Rebuild the project as an old file: the parameters of the natural noise did not exist yet
      const json = model.toJSON();
      const stripped: GraphJSON = { ...json, nodes: json.nodes.map((n) => ({ ...n, params: Object.fromEntries(Object.entries(n.params).filter(([id]) => !NEW_IDS.includes(id))) })) };
      const migrated = GraphModel.fromJSON(migrateGraphNodes(stripped, OLD_VERSIONS));
      const sks = await evaluateSkeletons(migrated, seed);
      for (const id of ['trunk', 'branch', 'twig', 'root']) {
        const sk = sks.get(id);
        expect(sk, id).toBeDefined();
        expect(positionHash(sk as NonNullable<typeof sk>), `${id}@${seed}`).toBe((golden as Record<string, string>)[`${id}@${seed}`]);
      }
    }
  });
});
