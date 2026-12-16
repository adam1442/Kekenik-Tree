import { BufferAttribute, DoubleSide, ShaderMaterial, type BufferGeometry, type Mesh } from 'three';
import { metricCheckerUv, legendText, uvViewColoring, type UvColorMode, type UvViewSettings } from './uvViewColors';
import type { Summary } from '@/qa/stats';

const COLOR_ATTR = 'uvViewColor';
const CHECKER_ATTR = 'uvViewMetric';

/** Same vertex stage as the AO view: reads one extra attribute, honours GPU instancing. */
const vertexShader = (attribute: string, type: string): string => `attribute ${type} ${attribute}; varying ${type} vData;
  void main() { vData = ${attribute}; vec4 p = vec4(position, 1.0);
  #ifdef USE_INSTANCING
    p = instanceMatrix * p;
  #endif
  gl_Position = projectionMatrix * modelViewMatrix * p; }`;

interface Cached {
  /** FNV-1a hash of positions + UV0 (the metrics depend on nothing else). */
  hash: number;
  /** Which attribute content is attached right now (`mode|target|size`). */
  key: string;
  summary: Summary;
}

/** FNV-1a over the raw bits of float arrays. */
export function hashFloats(...arrays: Float32Array[]): number {
  let h = 0x811c9dc5;
  for (const a of arrays) {
    const bits = new Uint32Array(a.buffer, a.byteOffset, a.length);
    for (let i = 0; i < bits.length; i++) h = Math.imul(h ^ (bits[i] as number), 0x01000193);
  }
  return h >>> 0;
}

/**
 * Per-vertex colours of the Texel density / UV stretching views and the 1 m checker (K13). The colours are computed once per
 * mesh content (hash of positions + UV0) and per mode / settings, stored as an extra vertex attribute and drawn by a
 * trivial pass-through shader, so a changed mesh recomputes only its own entry and an unchanged one costs a hash.
 */
export class UvViewLayer {
  private readonly cache = new WeakMap<BufferGeometry, Cached>();
  private readonly colorMaterial = new ShaderMaterial({
    side: DoubleSide,
    vertexShader: vertexShader(COLOR_ATTR, 'vec3'),
    fragmentShader: 'varying vec3 vData; void main() { gl_FragColor = vec4(vData, 1.0); }',
  });
  private readonly checkerMaterial = new ShaderMaterial({
    side: DoubleSide,
    vertexShader: vertexShader(CHECKER_ATTR, 'vec2'),
    // One square per unit of the attribute: metres of surface.
    fragmentShader: `varying vec2 vData; void main() {
      float c = mod(floor(vData.x) + floor(vData.y), 2.0);
      gl_FragColor = vec4(vec3(mix(0.22, 0.82, c)), 1.0); }`,
  });
  private legendCount = 0;
  private legendMin = Infinity;
  private legendMax = -Infinity;
  private legendMedianSum = 0;

  /** Starts a new pass: the legend is rebuilt from the meshes passed to `colorMaterial` until the next call. */
  begin(): void {
    this.legendCount = 0;
    this.legendMin = Infinity;
    this.legendMax = -Infinity;
    this.legendMedianSum = 0;
  }

  /** Material of the density / stretch view for `mesh` (attaches or refreshes its colour attribute). */
  colorMaterialFor(mesh: Mesh, mode: UvColorMode, settings: UvViewSettings): ShaderMaterial {
    const summary = this.ensure(mesh.geometry, `${mode}|${settings.targetDensity}|${settings.textureSize}`, mode, settings, false);
    if (summary.count > 0) {
      this.legendCount += summary.count;
      this.legendMin = Math.min(this.legendMin, summary.min);
      this.legendMax = Math.max(this.legendMax, summary.max);
      this.legendMedianSum += summary.p50 * summary.count;
    }
    return this.colorMaterial;
  }

  /** Material of the metric checker (1 m squares) for `mesh`. */
  checkerMaterialFor(mesh: Mesh, settings: UvViewSettings): ShaderMaterial {
    this.ensure(mesh.geometry, `checker|${settings.textureSize}`, 'texelDensity', settings, true);
    return this.checkerMaterial;
  }

  /** Legend of the last pass (`min / median / max`), null when nothing was plotted. */
  legend(mode: UvColorMode, settings: UvViewSettings): string | null {
    if (this.legendCount === 0) return null;
    const summary: Summary = { count: this.legendCount, mean: 0, p50: this.legendMedianSum / this.legendCount, p95: this.legendMax, min: this.legendMin, max: this.legendMax };
    return legendText(mode, summary, settings);
  }

  private ensure(geometry: BufferGeometry, key: string, mode: UvColorMode, settings: UvViewSettings, checker: boolean): Summary {
    const pos = geometry.getAttribute('position');
    const uv = geometry.getAttribute('uv');
    const index = geometry.getIndex();
    const empty: Summary = { count: 0, mean: 0, p50: 0, p95: 0, min: 0, max: 0 };
    if (!pos || !uv || !index || !(pos.array instanceof Float32Array) || !(uv.array instanceof Float32Array)) return empty;
    const hash = hashFloats(pos.array, uv.array);
    const hit = this.cache.get(geometry);
    const name = checker ? CHECKER_ATTR : COLOR_ATTR;
    if (hit && hit.hash === hash && hit.key === key && geometry.getAttribute(name)) return hit.summary;
    const view = { positions: pos.array, uv0: uv.array, indices: index.array };
    const coloring = uvViewColoring(view, mode, settings);
    if (checker) geometry.setAttribute(CHECKER_ATTR, new BufferAttribute(metricCheckerUv(view, coloring.vertex), 2));
    else geometry.setAttribute(COLOR_ATTR, new BufferAttribute(coloring.colors, 3));
    this.cache.set(geometry, { hash, key, summary: coloring.summary });
    return coloring.summary;
  }

  dispose(): void {
    this.colorMaterial.dispose();
    this.checkerMaterial.dispose();
  }
}
