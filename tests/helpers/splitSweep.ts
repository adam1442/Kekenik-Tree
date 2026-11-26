import { Rng } from '@/core/rng';
import {
  DEFAULT_SPLIT_SETTINGS,
  buildCrotchMesh,
  effectiveSplitSides,
  planSplit,
  splitShapeOf,
  type CrotchMesh,
  type SplitPlan,
  type SplitSettings,
} from '@/generators/split';
import { alignCrotchPhase } from '@/geometry/splitCrotch';
import { cross, dot, rotate, type V3 } from '@/geometry/math3';

/** Radius of the splitting parent (metres). */
export const SWEEP_RADIUS = 0.5;

/** Everything the sweep varies: the Skin > Splits settings plus the parent ring the crotch grows from. */
export interface SweepConfig {
  settings: SplitSettings;
  /** Resolution of the parent (any integer; the mesher makes it even and >= 6). */
  sides: number;
  /** Chance (0..1): the planner's seeded draw decides whether the fork exists. */
  chance: number;
  /** U tiles of the parent (geometry must not depend on them). */
  tiles: number;
  /** Organic section: oval stretch (fraction of the radius) and the roll of the parent's ring frame (grain twist), radians. */
  oval: number;
  roll: number;
  /** Irregularity: random radius error of the parent's last ring vertices (fraction of the radius). */
  irregularity: number;
}

export interface SweepParam {
  key: string;
  label: string;
  min: number;
  max: number;
  /** Integer steps only (Resolution, tiles) or an enum index. */
  integer?: boolean;
  /**
   * Largest value with a clean surface. Beyond it the lobe path itself bends back on its own tube (bend radius below the lobe
   * radius), which no ring construction can mesh; the full range is still checked for NaN and twist.
   */
  safeMax?: number;
  apply(cfg: SweepConfig, v: number): SweepConfig;
}

const setting = (key: keyof SplitSettings, label: string, min: number, max: number, safeMax?: number): SweepParam => ({
  key,
  label,
  min,
  max,
  ...(safeMax !== undefined ? { safeMax } : {}),
  apply: (cfg, v) => ({ ...cfg, settings: { ...cfg.settings, [key]: v } }),
});

/** Every parameter under Skin > Splits / Split spread / expand / smooth / advanced / shape, plus the parent-side inputs. */
export const SWEEP_PARAMS: readonly SweepParam[] = [
  { key: 'chance', label: 'Chance', min: 0.2, max: 1, apply: (c, v) => ({ ...c, chance: v }) },
  setting('balance', 'Balance', 0, 1),
  setting('spread1Deg', 'Side 1', 0, 80, 64),
  setting('spread2Deg', 'Side 2', 0, 80, 64),
  setting('expand1', 'Expand 1', 0.5, 2),
  setting('expand2', 'Expand 2', 0.5, 2),
  setting('smoothInner', 'Smooth inner', 0, 1),
  setting('smoothOuter', 'Smooth outer', 0, 1),
  setting('areaExponent', 'Area exponent', 1.5, 3),
  setting('downBias', 'Down bias', 0, 1, 0.2),
  setting('waist', 'Waist', 0.2, 1),
  setting('neckSwell', 'Neck swell', 0, 0.5),
  setting('valleyRadius', 'Valley radius', 0, 1),
  setting('ridge', 'Ridge', 0, 1),
  setting('ridgeLength', 'Ridge length', 0.25, 8),
  setting('stretch', 'Stretch', 0.8, 1.6),
  setting('ease', 'Ease', 0, 1),
  setting('dominance', 'Dominance', 0, 1),
  setting('includedBark', 'Included bark', 0, 1),
  { key: 'mode', label: 'Fork type', min: 0, max: 1, integer: true, apply: (c, v) => ({ ...c, settings: { ...c.settings, mode: v > 0.5 ? 'lateral' : 'y' } }) },
  { key: 'sides', label: 'Radial segments', min: 5, max: 33, integer: true, apply: (c, v) => ({ ...c, sides: v }) },
  { key: 'tiles', label: 'UV tiling', min: 1, max: 9, integer: true, apply: (c, v) => ({ ...c, tiles: v }) },
  { key: 'irregularity', label: 'Irregularity', min: 0, max: 0.3, apply: (c, v) => ({ ...c, irregularity: v }) },
  { key: 'oval', label: 'Organic oval', min: 0, max: 0.6, apply: (c, v) => ({ ...c, oval: v }) },
  { key: 'roll', label: 'Organic grain twist', min: -Math.PI, max: Math.PI, apply: (c, v) => ({ ...c, roll: v }) },
];

/** The neutral setting: the former plain Y fork on a clean round parent with 16 sides. */
export function neutralConfig(): SweepConfig {
  return { settings: { ...DEFAULT_SPLIT_SETTINGS }, sides: 16, chance: 1, tiles: 4, oval: 0, roll: 0, irregularity: 0 };
}

/** `steps` values of a parameter from its minimum to its maximum, or only up to `safeMax` (integers are rounded and de-duplicated). */
export function sweepValues(p: SweepParam, steps: number, safeOnly = false): number[] {
  const out: number[] = [];
  const top = safeOnly ? (p.safeMax ?? p.max) : p.max;
  for (let i = 0; i < steps; i++) {
    const v = p.min + ((top - p.min) * i) / (steps - 1);
    const x = p.integer ? Math.round(v) : v;
    if (out[out.length - 1] !== x) out.push(x);
  }
  return out;
}

/** A configuration with every parameter at a random value of its (safe) range (fixed seed = reproducible). `reach` 1 = the whole range. */
export function randomConfig(rng: Rng, reach = 1): SweepConfig {
  let cfg = neutralConfig();
  for (const p of SWEEP_PARAMS) {
    const v = p.min + ((p.safeMax ?? p.max) - p.min) * reach * rng.next();
    cfg = p.apply(cfg, p.integer ? Math.round(v) : v);
  }
  return cfg;
}

export interface SweepCrotch {
  plan: SplitPlan;
  mesh: CrotchMesh;
  phase: number;
  /** Ring vertex count the mesher really used. */
  sides: number;
}

/**
 * The crotch of one configuration, built like `tubeMesher` does: plan, phase alignment against the parent's ring frame, the parent's
 * real last ring (oval, irregular, rolled) as ring 0. Null when the seeded Chance draw says "no split".
 */
export function buildSweepCrotch(cfg: SweepConfig): SweepCrotch | null {
  const R = SWEEP_RADIUS;
  const plan = planSplit({
    end: { position: [0, 0, 2], tangent: [0, 0, 1], up: [1, 0, 0], radius: R },
    parentLength: 2,
    settings: cfg.settings,
    ringSpacing: 0.1,
    rng: new Rng(11).fork('splits0'),
    chance: cfg.chance,
    parentTiles: cfg.tiles,
    axisStart: { position: [0, 0, 2 - R * 3.5], tangent: [0, 0, 1] },
    treeAxis: [3, 0, 0],
  });
  if (!plan) return null;
  const sides = effectiveSplitSides(cfg.sides);
  const [l1, l2] = plan.lobes;
  const T: V3 = [0, 0, 1];
  const count = 9;
  const tan = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) tan[i * 3 + 2] = 1;
  const base = rotate([1, 0, 0], T, cfg.roll);
  const frames: V3[] = Array.from({ length: count }, () => [base[0], base[1], base[2]] as V3);
  const e = (b: typeof l1): V3 => [b.openEnd.position[0], b.openEnd.position[1], b.openEnd.position[2]];
  const align = alignCrotchPhase(tan, frames, count, e(l1), e(l2), sides);
  const n = frames[count - 1] as V3;
  const b = cross(T, n);
  const noise = new Rng(77).fork('sweep-ring0');
  const radial = Array.from({ length: sides }, () => 1 + cfg.irregularity * (noise.next() * 2 - 1));
  const ring0 = new Float64Array(sides * 3);
  const zRing = 2 - R * 3.5;
  for (let j = 0; j < sides; j++) {
    const p = (j + align.phase) % sides;
    const a = (2 * Math.PI * p) / sides;
    const r = R * (1 + cfg.oval * Math.cos(2 * a)) * (radial[p] as number);
    ring0[j * 3] = r * (Math.cos(a) * n[0] + Math.sin(a) * b[0]);
    ring0[j * 3 + 1] = r * (Math.cos(a) * n[1] + Math.sin(a) * b[1]);
    ring0[j * 3 + 2] = zRing;
  }
  const mesh = buildCrotchMesh({
    sides,
    rings: l1.ringCount,
    centre1: l1.positions,
    centre2: l2.positions,
    radius0: R,
    radius1: l1.radius,
    radius2: l2.radius,
    expand1: plan.settings.expand1,
    expand2: plan.settings.expand2,
    startTangent: T,
    endTangent1: l1.endTangent,
    endTangent2: l2.endTangent,
    divergence: align.divergence,
    innerSmooth: plan.settings.smoothInner,
    outerSmooth: plan.settings.smoothOuter,
    phase: align.phase,
    ring0Positions: ring0,
    shape: splitShapeOf(plan.settings),
  });
  return { plan, mesh, phase: align.phase, sides };
}

/** Number of non-finite numbers in a crotch mesh. */
export function nanCount(m: CrotchMesh): number {
  let c = 0;
  for (const arr of [m.positions, m.normals]) for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) c++;
  return c;
}

/** Largest nearest-vertex distance between two meshes in both directions, divided by `scale` (a surface distance, independent of the ring indexing). */
export function surfaceDistance(a: CrotchMesh, b: CrotchMesh, scale: number): number {
  const one = (p: Float32Array, q: Float32Array): number => {
    let worst = 0;
    for (let i = 0; i < p.length; i += 3) {
      let best = Infinity;
      for (let j = 0; j < q.length; j += 3) {
        const d = (p[i] as number - (q[j] as number)) ** 2 + (p[i + 1] as number - (q[j + 1] as number)) ** 2 + (p[i + 2] as number - (q[j + 2] as number)) ** 2;
        if (d < best) best = d;
      }
      worst = Math.max(worst, best);
    }
    return Math.sqrt(worst);
  };
  return Math.max(one(a.positions, b.positions), one(b.positions, a.positions)) / scale;
}

/** Moller-Trumbore: does the open segment p + t d (t in (eps, 1 - eps)) cross triangle (a, b, c)? */
function segmentHitsTriangle(p: V3, q: V3, a: V3, b: V3, c: V3): boolean {
  const d: V3 = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  const e1: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2: V3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const h = cross(d, e2);
  const det = dot(e1, h);
  if (Math.abs(det) < 1e-18) return false;
  const s: V3 = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const u = dot(s, h) / det;
  const qv = cross(s, e1);
  const v = dot(d, qv) / det;
  const t = dot(e2, qv) / det;
  const eps = 1e-3;
  return u > eps && v > eps && u + v < 1 - eps && t > eps && t < 1 - eps;
}

/** Number of triangle pairs of the crotch that cross each other (pairs that share a vertex are skipped; only nearby rows can meet). */
export function selfIntersections(m: CrotchMesh): number {
  const T = m.indices.length / 3;
  const at = (v: number): V3 => [m.positions[v * 3] as number, m.positions[v * 3 + 1] as number, m.positions[v * 3 + 2] as number];
  const row = (t: number): number => Math.floor(t / 2 / m.sides);
  const lo = new Float64Array(T * 3);
  const hi = new Float64Array(T * 3);
  for (let t = 0; t < T; t++) {
    const pts = [0, 1, 2].map((i) => at(m.indices[t * 3 + i] as number));
    for (let a = 0; a < 3; a++) {
      lo[t * 3 + a] = Math.min(...pts.map((p) => p[a] as number));
      hi[t * 3 + a] = Math.max(...pts.map((p) => p[a] as number));
    }
  }
  let hits = 0;
  for (let i = 0; i < T; i++) {
    for (let j = i + 1; j < T; j++) {
      if (row(j) - row(i) > 4) break;
      if ((lo[i * 3] as number) > (hi[j * 3] as number) || (lo[j * 3] as number) > (hi[i * 3] as number)) continue;
      if ((lo[i * 3 + 1] as number) > (hi[j * 3 + 1] as number) || (lo[j * 3 + 1] as number) > (hi[i * 3 + 1] as number)) continue;
      if ((lo[i * 3 + 2] as number) > (hi[j * 3 + 2] as number) || (lo[j * 3 + 2] as number) > (hi[i * 3 + 2] as number)) continue;
      const vi = [m.indices[i * 3], m.indices[i * 3 + 1], m.indices[i * 3 + 2]] as number[];
      const vj = [m.indices[j * 3], m.indices[j * 3 + 1], m.indices[j * 3 + 2]] as number[];
      if (vi.some((v) => vj.includes(v))) continue;
      const a = vi.map(at) as [V3, V3, V3];
      const b = vj.map(at) as [V3, V3, V3];
      let hit = false;
      for (let e = 0; e < 3 && !hit; e++) hit = segmentHitsTriangle(a[e] as V3, a[(e + 1) % 3] as V3, b[0], b[1], b[2]) || segmentHitsTriangle(b[e] as V3, b[(e + 1) % 3] as V3, a[0], a[1], a[2]);
      if (hit) hits++;
    }
  }
  return hits;
}
