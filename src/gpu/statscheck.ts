/**
 * Pure f64 expectations and comparisons for the pre-search passes
 * (gpu-encoder R6). The GPU's downsample, domain stats and range stats are
 * checked against values computed here from the CPU's own shrunk domains, in the
 * CPU's domain order (raster, dy outer, dx inner). No WebGPU; importable in Node.
 */
import { downsample2x, type Plane } from "../core/image";
import { RANGE_SIZE, domainGrid, rangeCount, rangeGrid } from "./layout";

/** R6.2 / R6.3 tolerance: absolute plus relative to the f64 value. */
export const STATS_ABS_TOL = 1e-4;
export const STATS_REL_TOL = 1e-5;
/** R6.1 tolerance for the half image, grey levels. */
export const DOWNSAMPLE_TOL = 1e-4;

/** (mean, centred sum of squares) of 64 pixels read through `px(j)`, in f64. */
function meanAndCentred(px: (j: number) => number): [number, number] {
  let sum = 0;
  for (let j = 0; j < 64; j++) sum += px(j);
  const mean = sum / 64;
  let sq = 0;
  for (let j = 0; j < 64; j++) {
    const d = px(j) - mean;
    sq += d * d;
  }
  return [mean, sq];
}

/** Expected domain stats, interleaved (mean, Saa_c), in CPU domain order. */
export function expectedDomainStats(plane: Plane, stride: number): Float64Array {
  const shrunkPlane = downsample2x(plane);
  const g = domainGrid(plane.width, plane.height, stride);
  const out = new Float64Array(g.cols * g.rows * 2);
  let d = 0;
  for (let dy = 0; dy + 16 <= plane.height; dy += stride) {
    for (let dx = 0; dx + 16 <= plane.width; dx += stride) {
      // The CPU shrinks the 16x16 block at (dx, dy); for even origins that is
      // the 8x8 window of the half image at (dx/2, dy/2) (design D1).
      const hx = dx / 2;
      const hy = dy / 2;
      const [m, s] = meanAndCentred((j) => shrunkPlane.data[(hy + Math.floor(j / 8)) * shrunkPlane.width + hx + (j % 8)]!);
      out[2 * d] = m;
      out[2 * d + 1] = s;
      d++;
    }
  }
  return out;
}

/** Expected range stats, interleaved (mean, Sbb_c), in raster order of the 8x8 grid. */
export function expectedRangeStats(plane: Plane): Float64Array {
  const g = rangeGrid(plane.width, plane.height);
  const n = rangeCount(g);
  const out = new Float64Array(n * 2);
  for (let r = 0; r < n; r++) {
    const rx = (r % g.cols) * RANGE_SIZE;
    const ry = Math.floor(r / g.cols) * RANGE_SIZE;
    const [m, s] = meanAndCentred((j) => plane.data[(ry + Math.floor(j / 8)) * plane.width + rx + (j % 8)]!);
    out[2 * r] = m;
    out[2 * r + 1] = s;
  }
  return out;
}

export interface Comparison {
  readonly ok: boolean;
  /** Largest |got - expected| / (abs tol + rel tol * |expected|); <= 1 passes. */
  readonly worst: number;
  /** Index of the worst element, or -1 when empty. */
  readonly worstIndex: number;
}

/** Compare `got` to `expected` element-wise with tol = absTol + relTol * |expected|. */
export function compareWithTolerance(
  got: ArrayLike<number>,
  expected: ArrayLike<number>,
  absTol: number,
  relTol: number,
): Comparison {
  if (got.length !== expected.length) {
    return { ok: false, worst: Infinity, worstIndex: -1 };
  }
  let worst = 0;
  let worstIndex = -1;
  for (let i = 0; i < expected.length; i++) {
    const e = expected[i]!;
    const g = got[i]!;
    const ratio = Number.isFinite(g) ? Math.abs(g - e) / (absTol + relTol * Math.abs(e)) : Infinity;
    if (ratio > worst || worstIndex < 0) {
      worst = ratio;
      worstIndex = i;
    }
  }
  return { ok: worst <= 1, worst, worstIndex };
}
