/**
 * Spine metrics (pure): how natural does the centre line of a branch look? The skeleton polyline is first turned into a smooth
 * Catmull-Rom curve and resampled at equal arc length, so the numbers do not depend on how many segments the mesher kept.
 */
export interface SpineMetrics {
  /** Arc length of the spine, metres. */
  length: number;
  /** Arc length divided by the end-to-end distance (1 = straight). */
  tortuosity: number;
  /** Slope of the log-log power spectrum of the curvature (white noise = 0, a 1/f-like natural spine = about -1). */
  curvatureSlope: number;
  /** Largest change of curvature between two neighbouring samples relative to the RMS curvature (a kink gives a large value). */
  maxCurvatureChange: number;
  /** Median length of the straight runs (curvature below a third of the mean) as a fraction of the spine. */
  straightRunMedian: number;
  /** Longest straight run as a fraction of the spine. */
  straightRunMax: number;
  /** Share of the segments whose radius does not grow towards the tip (1 = monotonic taper). */
  taperMonotonicity: number;
}

/** Samples per spine of the equal-arc-length resampling. */
export const SPINE_SAMPLES = 128;
/** Sub-samples per polyline segment of the intermediate Catmull-Rom curve. */
const SUBDIVISIONS = 12;
/** A sample is "straight" when its curvature is below this share of the mean curvature. */
const STRAIGHT_SHARE = 1 / 3;
/** Share of the spectrum bins (counted from the lowest frequency) that the slope fit uses. */
const FIT_BINS = 0.4;

const EMPTY: SpineMetrics = { length: 0, tortuosity: 1, curvatureSlope: 0, maxCurvatureChange: 0, straightRunMedian: 1, straightRunMax: 1, taperMonotonicity: 1 };

/** Catmull-Rom curve through packed xyz points, `SUBDIVISIONS` samples per segment (the end tangents repeat the end points). */
function smoothCurve(pts: ArrayLike<number>, count: number): Float64Array {
  const out = new Float64Array(((count - 1) * SUBDIVISIONS + 1) * 3);
  const at = (i: number, c: number): number => pts[Math.min(count - 1, Math.max(0, i)) * 3 + c] as number;
  let o = 0;
  for (let i = 0; i < count - 1; i++) {
    for (let q = 0; q < SUBDIVISIONS; q++) {
      const t = q / SUBDIVISIONS;
      for (let c = 0; c < 3; c++) {
        const p0 = at(i - 1, c);
        const p1 = at(i, c);
        const p2 = at(i + 1, c);
        const p3 = at(i + 2, c);
        out[o++] = 0.5 * (2 * p1 + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (3 * p1 - p0 - 3 * p2 + p3) * t * t * t);
      }
    }
  }
  for (let c = 0; c < 3; c++) out[o++] = at(count - 1, c);
  return out;
}

/** Resamples a packed xyz curve at `n` equal arc-length steps. */
function resampleEqual(curve: Float64Array, n: number): { points: Float64Array; length: number } {
  const m = curve.length / 3;
  const cum = new Float64Array(m);
  for (let i = 1; i < m; i++) {
    cum[i] = (cum[i - 1] as number) + Math.hypot(...([0, 1, 2].map((c) => (curve[i * 3 + c] as number) - (curve[(i - 1) * 3 + c] as number)) as [number, number, number]));
  }
  const length = cum[m - 1] as number;
  const points = new Float64Array(n * 3);
  let j = 0;
  for (let k = 0; k < n; k++) {
    const target = (length * k) / (n - 1);
    while (j < m - 2 && (cum[j + 1] as number) < target) j++;
    const span = (cum[j + 1] as number) - (cum[j] as number);
    const w = span > 1e-12 ? (target - (cum[j] as number)) / span : 0;
    for (let c = 0; c < 3; c++) points[k * 3 + c] = (curve[j * 3 + c] as number) * (1 - w) + (curve[(j + 1) * 3 + c] as number) * w;
  }
  return { points, length };
}

/** Curvature (rad / m) at the inner samples of an equal-spaced polyline: the turn between the two chords over the spacing. */
function curvatures(points: Float64Array, n: number, ds: number): Float64Array {
  const out = new Float64Array(n - 2);
  for (let i = 1; i < n - 1; i++) {
    const a = [0, 1, 2].map((c) => (points[i * 3 + c] as number) - (points[(i - 1) * 3 + c] as number));
    const b = [0, 1, 2].map((c) => (points[(i + 1) * 3 + c] as number) - (points[i * 3 + c] as number));
    const dot = (a[0] as number) * (b[0] as number) + (a[1] as number) * (b[1] as number) + (a[2] as number) * (b[2] as number);
    const cos = dot / Math.max(1e-12, Math.hypot(...(a as [number, number, number])) * Math.hypot(...(b as [number, number, number])));
    out[i - 1] = Math.acos(Math.min(1, Math.max(-1, cos))) / ds;
  }
  return out;
}

/** Log-log slope of the Hann-windowed power spectrum of `signal` over the lowest `FIT_BINS` of the bins (bin 0 skipped). */
export function spectrumSlope(signal: ArrayLike<number>): number {
  const n = signal.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += signal[i] as number;
  mean /= Math.max(1, n);
  const windowed = new Float64Array(n);
  for (let i = 0; i < n; i++) windowed[i] = ((signal[i] as number) - mean) * (0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n));
  const bins = Math.max(4, Math.floor((n / 2) * FIT_BINS));
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let used = 0;
  for (let k = 1; k <= bins; k++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      const phase = (2 * Math.PI * k * i) / n;
      re += (windowed[i] as number) * Math.cos(phase);
      im -= (windowed[i] as number) * Math.sin(phase);
    }
    const power = re * re + im * im;
    if (power <= 1e-30) continue;
    const x = Math.log(k);
    const y = Math.log(power);
    sx += x;
    sy += y;
    sxx += x * x;
    sxy += x * y;
    used++;
  }
  const denom = used * sxx - sx * sx;
  return used < 3 || Math.abs(denom) < 1e-12 ? 0 : (used * sxy - sx * sy) / denom;
}

/** Lengths (fractions of the samples) of the maximal runs where `curvature < limit`. */
function straightRuns(curvature: Float64Array, limit: number): number[] {
  const runs: number[] = [];
  let run = 0;
  for (let i = 0; i < curvature.length; i++) {
    if ((curvature[i] as number) < limit) run++;
    else if (run > 0) {
      runs.push(run / curvature.length);
      run = 0;
    }
  }
  if (run > 0) runs.push(run / curvature.length);
  return runs;
}

/**
 * Measures one spine. `points` is the packed xyz skeleton polyline of the branch (`count` points), `radius` the radius per point
 * (may be omitted: the taper value is then 1). Spines with fewer than 3 points or no length give neutral values.
 */
export function spineMetrics(points: ArrayLike<number>, count: number, radius?: ArrayLike<number>): SpineMetrics {
  if (count < 3) return EMPTY;
  const { points: samples, length } = resampleEqual(smoothCurve(points, count), SPINE_SAMPLES);
  if (length < 1e-6) return EMPTY;
  const ds = length / (SPINE_SAMPLES - 1);
  const kappa = curvatures(samples, SPINE_SAMPLES, ds);
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < kappa.length; i++) {
    sum += kappa[i] as number;
    sq += (kappa[i] as number) ** 2;
  }
  const meanK = sum / kappa.length;
  const rms = Math.sqrt(sq / kappa.length);
  let maxChange = 0;
  for (let i = 1; i < kappa.length; i++) maxChange = Math.max(maxChange, Math.abs((kappa[i] as number) - (kappa[i - 1] as number)));
  const runs = straightRuns(kappa, meanK * STRAIGHT_SHARE).sort((a, b) => a - b);
  const chord = Math.hypot(
    (samples[(SPINE_SAMPLES - 1) * 3] as number) - (samples[0] as number),
    (samples[(SPINE_SAMPLES - 1) * 3 + 1] as number) - (samples[1] as number),
    (samples[(SPINE_SAMPLES - 1) * 3 + 2] as number) - (samples[2] as number),
  );
  let nonGrowing = 0;
  if (radius) for (let i = 1; i < count; i++) if ((radius[i] as number) <= (radius[i - 1] as number) + 1e-6) nonGrowing++;
  return {
    length,
    tortuosity: length / Math.max(1e-9, chord),
    curvatureSlope: spectrumSlope(kappa),
    maxCurvatureChange: rms > 1e-12 ? maxChange / rms : 0,
    straightRunMedian: runs.length > 0 ? (runs[Math.floor(runs.length / 2)] as number) : 0,
    straightRunMax: runs.length > 0 ? (runs[runs.length - 1] as number) : 0,
    taperMonotonicity: radius ? nonGrowing / (count - 1) : 1,
  };
}
