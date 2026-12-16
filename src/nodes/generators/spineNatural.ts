import { getNumber, getString, type NodeParams } from '@/contracts/params';
import { sampleCurveLUT } from '@/contracts/curve';
import type { Rng } from '@/core/rng';
import {
  EARLY_BANDS,
  EARLY_HEADING_GAIN,
  LATE_BANDS,
  LATE_HEADING_GAIN,
  averagedCurlRate,
  bandAmplitudes,
  createPerturbance,
  droopRate,
  earlyNoiseGate,
  noiseKeep,
  noiseSubsteps,
  phototropismAngle,
  radiusAmplitude,
  scaledBands,
  steerToward,
  type Perturbance,
  type PerturbanceSettings,
} from '@/generators/spine';
import type { Vec3 } from './frames';
import type { CompiledSpineConfig } from './spine';

/** Spine > Noise model: `legacy` = the original lateral Late noise and incremental Early noise, `natural` = curl noise. */
export type NoiseModel = 'natural' | 'legacy';

/** Growth settings that were added with the natural noise. Every default is neutral, so a spine without them is unchanged. */
export interface NaturalSettings {
  readonly model: NoiseModel;
  /** Amplitude of the noise follows `radius ^ exponent` (0 = neutral). */
  readonly radiusExponent: number;
  readonly perturbance: PerturbanceSettings;
  readonly phototropism: number;
  readonly phototropismOrder: number;
  readonly droop: number;
}

/** Reads the natural-growth parameters (missing ids give the neutral value, `legacy`). */
export function compileNaturalSettings(params: NodeParams): NaturalSettings {
  return {
    model: getString(params, 'noiseModel', 'legacy') === 'natural' ? 'natural' : 'legacy',
    radiusExponent: getNumber(params, 'noiseRadiusExponent', 0),
    perturbance: {
      disturbance: Math.max(0, getNumber(params, 'perturbDisturbance', 0)),
      frequency: Math.max(0.01, getNumber(params, 'perturbFrequency', 2)),
      jink: Math.min(1, Math.max(0, getNumber(params, 'perturbJink', 0.5))),
      returnStrength: Math.min(1, Math.max(0, getNumber(params, 'perturbReturn', 0))),
    },
    phototropism: Math.max(0, getNumber(params, 'phototropism', 0)),
    phototropismOrder: Math.max(0, getNumber(params, 'phototropismOrder', 0)),
    droop: Math.max(0, getNumber(params, 'droop', 0)),
  };
}

/** Per-branch inputs of the stepper. */
export interface NaturalContext {
  /** Length of the whole spine and of the part that is generated (a break shortens it), metres. */
  readonly fullLength: number;
  readonly activeLength: number;
  readonly steps: number;
  readonly generation: number;
  readonly baseRadius: number;
  /** Per-branch shift of the noise fields. */
  readonly phase: number;
  /** Radius at `f` (0 = base, 1 = tip of the full spine), metres. */
  readonly radiusAt: (f: number) => number;
  readonly rng: Rng;
}

/** Adds the natural contributions of one integration step to the growth direction (no allocation per step). */
export interface NaturalStepper {
  /** Bends `dir` in place by the heading change over `dt` metres at `f`; `n` and `b` are the local normal and binormal. */
  apply(dir: Vec3, n: Vec3, b: Vec3, f: number, dt: number): void;
}

const UP: Vec3 = [0, 0, 1];
const DOWN: Vec3 = [0, 0, -1];

/**
 * Builds the stepper of one branch, or `null` when nothing natural is active (Legacy model without Perturbance, tendencies or radius
 * exponent), which keeps old projects on their original code path.
 */
export function createNaturalStepper(cfg: CompiledSpineConfig, ctx: NaturalContext): NaturalStepper | null {
  const nat = cfg.natural;
  const curl = nat.model === 'natural';
  const perturbed = nat.perturbance.disturbance > 0;
  if (!curl && !perturbed && nat.phototropism <= 0 && nat.droop <= 0) return null;

  const rate = new Float64Array(2);
  const scratch = new Float64Array(2);
  const earlyBands = scaledBands(EARLY_BANDS, cfg.earlyNoiseFreq);
  const lateBands = scaledBands(LATE_BANDS, cfg.noiseFrequency);
  const earlyAmps = bandAmplitudes(earlyBands, curl ? cfg.earlyNoiseAmount : 0, EARLY_HEADING_GAIN, 0);
  const lateAmps = bandAmplitudes(lateBands, curl ? cfg.noiseAmountBase : 0, LATE_HEADING_GAIN, cfg.noiseSmooth);
  const earlySub = noiseSubsteps(earlyBands, ctx.steps);
  const lateSub = noiseSubsteps(lateBands, ctx.steps);
  const perturbance: Perturbance | null = perturbed ? createPerturbance(nat.perturbance, ctx.fullLength, ctx.rng.fork('perturb')) : null;
  let devN = 0;
  let devB = 0;

  return {
    apply(dir, n, b, f, dt) {
      const s = f * ctx.fullLength;
      const radius = ctx.radiusAt(f);
      const stiff = radiusAmplitude(radius / Math.max(1e-6, ctx.baseRadius), nat.radiusExponent) * noiseKeep(f, cfg.straightness);
      let rn = 0;
      let rb = 0;
      if (curl) {
        const gate = earlyNoiseGate(f, cfg.earlyNoiseThreshold, cfg.earlyThresholdLut ? sampleCurveLUT(cfg.earlyThresholdLut, f) : 1);
        const early = (cfg.earlyNoiseLut ? Math.max(0, sampleCurveLUT(cfg.earlyNoiseLut, f)) : 1) * gate * stiff;
        if (early > 0) {
          averagedCurlRate(cfg.earlyNoise, s, dt, earlySub, ctx.fullLength, ctx.phase, earlyBands, earlyAmps, rate, scratch);
          rn += (rate[0] as number) * early;
          rb += (rate[1] as number) * early;
        }
        const late = (cfg.noiseAmountLut ? Math.max(0, sampleCurveLUT(cfg.noiseAmountLut, f)) : 1) * stiff;
        if (late > 0) {
          averagedCurlRate(cfg.noise, s, dt, lateSub, ctx.fullLength, ctx.phase + 31.7, lateBands, lateAmps, rate, scratch);
          rn += (rate[0] as number) * late;
          rb += (rate[1] as number) * late;
        }
      }
      if (perturbance) {
        perturbance.rate(s, rate);
        const pn = (rate[0] as number) * stiff - perturbance.springPerMetre * devN;
        const pb = (rate[1] as number) * stiff - perturbance.springPerMetre * devB;
        devN += pn * dt;
        devB += pb * dt;
        rn += pn;
        rb += pb;
      }
      dir[0] += (n[0] * rn + b[0] * rb) * dt;
      dir[1] += (n[1] * rn + b[1] * rb) * dt;
      dir[2] += (n[2] * rn + b[2] * rb) * dt;
      if (nat.phototropism > 0) steerToward(dir, UP, phototropismAngle(nat.phototropism, nat.phototropismOrder, ctx.generation, f, ctx.steps));
      if (nat.droop > 0) steerToward(dir, DOWN, droopRate(nat.droop, Math.max(0, ctx.activeLength - s), radius) * dt);
    },
  };
}
