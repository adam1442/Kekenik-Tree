import type { SimplexNoise } from '@/core/noise';

/**
 * Curl noise for spines (pure). The noise is a *heading rate*: radians of turn per metre of arc length, in the two directions
 * perpendicular to the growth direction. Integrating it step by step bends the spine without ever moving a point sideways, so
 * the arc length, the taper and the segment spacing stay exactly as they are. A continuous rate gives a continuous heading and a
 * continuous curvature: there are no kinks at any segment count.
 *
 * Each band is one octave. Its wavelength is a fraction of the branch length (long branches get long waves, short twigs get
 * short ones) and its heading amplitude is proportional to the wavelength, which gives every octave the same curvature and a
 * 1/f-like curvature spectrum: a few large bends, a medium meander and a small high-frequency term.
 */

/** Wavelengths (fraction of the branch length) of the Early stage: the large bends of the whole branch. */
export const EARLY_BANDS: readonly number[] = [0.7, 0.45];
/** Wavelengths (fraction of the branch length) of the Late stage: medium meander plus a small high-frequency term. */
export const LATE_BANDS: readonly number[] = [0.18, 0.11, 0.035];

/** Heading amplitude (radians) per unit of Amount and per unit of wavelength fraction, Early stage. */
export const EARLY_HEADING_GAIN = 6;
/** Heading amplitude (radians) per unit of Amount and per unit of wavelength fraction, Late stage. */
export const LATE_HEADING_GAIN = 5;

/** RMS of the raw curl components of the simplex potential (measured over 20 seeds with the same central differences). */
export const CURL_RMS = 1.79;

/** The rate of a band is sampled at least this many times per wavelength (inside one step, when the steps are coarse). */
const SAMPLES_PER_WAVE = 4;
/** Most samples inside one integration step. */
const MAX_SUBSTEPS = 8;
/** Offset of the sample plane between bands, so the octaves are uncorrelated. */
const BAND_OFFSET = 7.31;
/** Step (in wavelengths) of the central differences that turn the potential into a curl and its derivative. */
const DIFF = 0.1;

/** Wavelengths (fractions of the branch length) of a stage, divided by `turbulence` (higher = more waves). */
export function scaledBands(bands: readonly number[], turbulence: number): Float64Array {
  const t = Math.max(0.05, turbulence);
  return Float64Array.from(bands, (w) => w / t);
}

/**
 * Samples per integration step that resolve the shortest band: `steps` steps cover the branch, so one step spans `1 / steps` of the
 * length and the band needs `SAMPLES_PER_WAVE` samples per wavelength. Averaging them keeps the heading change of the step exact
 * for waves that are shorter than a few steps.
 */
export function noiseSubsteps(wavelengths: Float64Array, steps: number): number {
  let shortest = Infinity;
  for (let k = 0; k < wavelengths.length; k++) shortest = Math.min(shortest, wavelengths[k] as number);
  return Math.min(MAX_SUBSTEPS, Math.max(1, Math.ceil(SAMPLES_PER_WAVE / (Math.max(1, steps) * shortest))));
}

/**
 * Heading amplitude (radians) of every band: `amount x gain x wavelength`. `smooth` (0..1) removes the noise from the top: the
 * overall strength falls to 0 at Smooth = 1 (a straight spine) and the shorter waves fade out faster.
 */
export function bandAmplitudes(wavelengths: Float64Array, amount: number, gain: number, smooth: number): Float64Array {
  const keep = 1 - Math.min(1, Math.max(0, smooth));
  const out = new Float64Array(wavelengths.length);
  for (let k = 0; k < out.length; k++) {
    out[k] = Math.max(0, amount) * gain * (wavelengths[k] as number) * Math.pow(keep, 1 + 0.5 * k);
  }
  return out;
}

/**
 * Heading rate (rad / m) at arc length `s` of a branch of `length` metres, written to `out[0]` (along the normal) and
 * `out[1]` (along the binormal). The heading *deviation* of a band is the curl of one scalar potential `psi(x, y)`:
 * `(d psi / d y, -d psi / d x)` with `x` running along the branch. It is bounded (the branch wobbles around its direction instead of
 * drifting away) and its two components are correlated, so the bend direction turns smoothly. The rate is the derivative of the
 * deviation along the branch, taken with central differences. `phase` makes every branch different.
 */
export function curlHeadingRate(
  noise: SimplexNoise,
  s: number,
  length: number,
  phase: number,
  wavelengths: Float64Array,
  amplitudes: Float64Array,
  out: Float64Array,
): void {
  let rn = 0;
  let rb = 0;
  const h = DIFF;
  for (let k = 0; k < wavelengths.length; k++) {
    const amp = amplitudes[k] as number;
    if (amp <= 0) continue;
    const metres = Math.max(1e-4, (wavelengths[k] as number) * length);
    const x = s / metres + phase;
    const y = k * BAND_OFFSET + 0.37;
    const c = noise.noise3(x, y, 1.3);
    const xp = noise.noise3(x + h, y, 1.3);
    const xm = noise.noise3(x - h, y, 1.3);
    const mixed = (noise.noise3(x + h, y + h, 1.3) - noise.noise3(x + h, y - h, 1.3) - noise.noise3(x - h, y + h, 1.3) + noise.noise3(x - h, y - h, 1.3)) / (4 * h * h);
    const k0 = amp / (metres * CURL_RMS);
    rn += k0 * mixed;
    rb -= k0 * ((xp - 2 * c + xm) / (h * h));
  }
  out[0] = rn;
  out[1] = rb;
}

/**
 * Mean heading rate over the step that ends at arc length `sEnd` and is `ds` long, from `substeps` midpoint samples. `scratch` is a
 * caller-owned array of 2 (no allocation per step); the result is written to `out`.
 */
export function averagedCurlRate(
  noise: SimplexNoise,
  sEnd: number,
  ds: number,
  substeps: number,
  length: number,
  phase: number,
  wavelengths: Float64Array,
  amplitudes: Float64Array,
  out: Float64Array,
  scratch: Float64Array,
): void {
  let rn = 0;
  let rb = 0;
  for (let j = 0; j < substeps; j++) {
    curlHeadingRate(noise, sEnd - ds + ((j + 0.5) * ds) / substeps, length, phase, wavelengths, amplitudes, scratch);
    rn += scratch[0] as number;
    rb += scratch[1] as number;
  }
  out[0] = rn / substeps;
  out[1] = rb / substeps;
}
