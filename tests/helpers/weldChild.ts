import type { ChildPath } from '@/generators/weld';

/** Straight child leaving the parent axis (z axis) at `angleDeg` from the parent tangent, in the x-z plane. */
export function straightChild(angleDeg: number, radius: number, length = 2, count = 11, taper = 1): ChildPath {
  const a = (angleDeg * Math.PI) / 180;
  const t = [Math.sin(a), 0, Math.cos(a)];
  const nrm = [0, 1, 0];
  const pos = new Float32Array(count * 3);
  const rad = new Float32Array(count);
  const tan = new Float32Array(count * 3);
  const nr = new Float32Array(count * 3);
  const s = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const d = (length * i) / (count - 1);
    pos.set([t[0]! * d, 0, 1 + t[2]! * d], i * 3);
    rad[i] = radius * (1 - (1 - taper) * (i / (count - 1)));
    tan.set(t, i * 3);
    nr.set(nrm, i * 3);
    s[i] = d;
  }
  return { count, pos, rad, nrm: nr, tan, s };
}
