/**
 * Pure helpers of the filter-check study (spec effects, design D14, R13).
 * The CLI is `studies/filtercheck.ts` (`pnpm study:filters`).
 *
 * Question: can a plain pixel filter fitted to an effect's output from the
 * untouched baseline image P reproduce it? Three competitors, each fitted to
 * the effect output T (the most generous case: they see T while fitting):
 *   1. a global 32-bin piecewise-linear tone curve followed by a 7 x 7 kernel,
 *   2. a per-leaf affine fit t ~ a*p + b over each leaf of the encoding,
 *   3. the same per-leaf fit on a fixed 8 x 8 grid shifted by (4, 4).
 *
 * Node only; imports from src/core and studies/lib. Deterministic.
 */

import { clamp255, makePlane, type Plane } from "../src/core/image";
import type { Transform } from "../src/core/encoder";
import { psnr } from "../src/core/metrics";
import { toCsv } from "./lib/csv";

export const PSNR_CAP_DB = 100;
export const CLAIM_GAIN_DB = 3;
export const CLAIM_PSNR_DB = 30;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** PSNR with Infinity (identical images) replaced by the cap, so CSV cells stay finite. */
export function cappedPsnr(a: Plane, b: Plane): number {
  const v = psnr(a.data, b.data);
  return Number.isFinite(v) ? v : PSNR_CAP_DB;
}

/** The range block of each leaf (the "aligned" fit follows the leaves). */
export function leafRects(leaves: readonly Transform[]): Rect[] {
  return leaves.map((t) => ({ x: t.rx, y: t.ry, w: t.size, h: t.size }));
}

/** Fixed grid of `cell` x `cell` shifted by (offset, offset); edge cells are clipped. */
export function shiftedGridRects(width: number, height: number, cell = 8, offset = 4): Rect[] {
  const bounds = (n: number): number[] => {
    const b = [0];
    for (let v = offset % cell === 0 ? cell : offset; v < n; v += cell) b.push(v);
    b.push(n);
    return b;
  };
  const xs = bounds(width);
  const ys = bounds(height);
  const rects: Rect[] = [];
  for (let j = 0; j + 1 < ys.length; j++) {
    for (let i = 0; i + 1 < xs.length; i++) {
      rects.push({ x: xs[i]!, y: ys[j]!, w: xs[i + 1]! - xs[i]!, h: ys[j + 1]! - ys[j]! });
    }
  }
  return rects;
}

/**
 * Per-rectangle least squares t ~ a*p + b in float64. A flat rectangle (zero
 * variance of p, relative to its energy) gets a = 0 and b = mean of t. The
 * result is not clamped (so exact targets outside [0, 255] are reproduced).
 */
export function fitPerLeaf(p: Plane, t: Plane, rects: readonly Rect[]): Plane {
  const out = makePlane(p.width, p.height);
  for (const r of rects) {
    let n = 0;
    let sp = 0;
    let st = 0;
    let spp = 0;
    let spt = 0;
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) {
        const pv = p.data[y * p.width + x]!;
        const tv = t.data[y * p.width + x]!;
        n++;
        sp += pv;
        st += tv;
        spp += pv * pv;
        spt += pv * tv;
      }
    }
    if (n === 0) continue;
    const den = n * spp - sp * sp;
    let a = 0;
    let b = st / n;
    if (den > 1e-12 * n * spp) {
      a = (n * spt - sp * st) / den;
      b = (st - a * sp) / n;
    }
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) out.data[y * p.width + x] = a * p.data[y * p.width + x]! + b;
    }
  }
  return out;
}

/** Solve A x = b (n x n, row-major) by Gaussian elimination with partial pivoting and a tiny ridge. */
function solve(A: Float64Array, b: Float64Array, n: number): Float64Array {
  let trace = 0;
  for (let i = 0; i < n; i++) trace += A[i * n + i]!;
  const ridge = 1e-12 * (trace / n) + 1e-300;
  const M = Float64Array.from(A);
  const x = Float64Array.from(b);
  for (let i = 0; i < n; i++) M[i * n + i]! += ridge;
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r * n + c]!) > Math.abs(M[piv * n + c]!)) piv = r;
    if (piv !== c) {
      for (let k = 0; k < n; k++) {
        const tmp = M[c * n + k]!;
        M[c * n + k] = M[piv * n + k]!;
        M[piv * n + k] = tmp;
      }
      const tb = x[c]!;
      x[c] = x[piv]!;
      x[piv] = tb;
    }
    const d = M[c * n + c]!;
    for (let r = c + 1; r < n; r++) {
      const f = M[r * n + c]! / d;
      if (f === 0) continue;
      for (let k = c; k < n; k++) M[r * n + k]! -= f * M[c * n + k]!;
      x[r]! -= f * x[c]!;
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    let acc = x[r]!;
    for (let k = r + 1; k < n; k++) acc -= M[r * n + k]! * x[k]!;
    x[r] = acc / M[r * n + r]!;
  }
  return x;
}

export interface ToneKernelFit {
  /** Curve values at the bin centres ((i + 0.5) * 256 / bins). */
  readonly curve: Float64Array;
  /** size x size, row-major, normalised to sum 1. */
  readonly kernel: Float64Array;
  readonly output: Plane;
}

export interface ToneKernelOptions {
  readonly bins?: number;
  readonly kernelSize?: number;
  readonly maxIterations?: number;
}

/**
 * Global piecewise-linear tone curve followed by a kernel, fitted jointly by
 * alternating least squares: curve with the kernel fixed (bins unknowns), then
 * kernel with the curve fixed (size^2 unknowns), both by normal equations.
 * The model is bilinear, so its scale is ambiguous; the kernel is normalised
 * to sum 1 and the curve absorbs the scale. Borders are edge-replicated.
 * Starts from the identity kernel. Output is not clamped.
 */
export function fitToneCurveKernel(p: Plane, t: Plane, opts: ToneKernelOptions = {}): ToneKernelFit {
  const bins = opts.bins ?? 32;
  const size = opts.kernelSize ?? 7;
  const maxIter = opts.maxIterations ?? 200;
  const { width: W, height: H } = p;
  const N = W * H;
  const half = (size - 1) / 2;
  const K = size * size;
  const binW = 256 / bins;

  // Piecewise-linear lookup: pixel -> lower bin and weight of the upper one.
  const lo = new Int32Array(N);
  const fr = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const u = Math.min(bins - 1, Math.max(0, p.data[i]! / binW - 0.5));
    const i0 = Math.min(bins - 2, Math.floor(u));
    lo[i] = i0;
    fr[i] = u - i0;
  }
  // Edge-replicated source index of tap k for every pixel.
  const tap = new Int32Array(N * K);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      for (let ky = 0; ky < size; ky++) {
        const sy = Math.min(H - 1, Math.max(0, y + ky - half));
        for (let kx = 0; kx < size; kx++) {
          const sx = Math.min(W - 1, Math.max(0, x + kx - half));
          tap[(y * W + x) * K + ky * size + kx] = sy * W + sx;
        }
      }
    }
  }

  const target = Float64Array.from(t.data);
  let kernel: Float64Array = new Float64Array(K);
  kernel[half * size + half] = 1;
  let curve: Float64Array = new Float64Array(bins);
  const c = new Float64Array(N);
  const out = new Float64Array(N);

  const evalCurve = (): void => {
    for (let i = 0; i < N; i++) c[i] = curve[lo[i]!]! * (1 - fr[i]!) + curve[lo[i]! + 1]! * fr[i]!;
  };
  const evalOut = (): number => {
    let sse = 0;
    for (let i = 0; i < N; i++) {
      let acc = 0;
      for (let k = 0; k < K; k++) acc += kernel[k]! * c[tap[i * K + k]!]!;
      out[i] = acc;
      const d = acc - target[i]!;
      sse += d * d;
    }
    return sse / N;
  };

  let prevMse = Infinity;
  for (let iter = 0; iter < maxIter; iter++) {
    // Curve step: design row of pixel i is g[b] = sum_k kernel[k] * hat_b(p[tap k]).
    const A = new Float64Array(bins * bins);
    const rhs = new Float64Array(bins);
    const g = new Float64Array(bins);
    for (let i = 0; i < N; i++) {
      g.fill(0);
      for (let k = 0; k < K; k++) {
        const w = kernel[k]!;
        if (w === 0) continue;
        const s = tap[i * K + k]!;
        g[lo[s]!]! += w * (1 - fr[s]!);
        g[lo[s]! + 1]! += w * fr[s]!;
      }
      const ti = target[i]!;
      for (let a = 0; a < bins; a++) {
        const ga = g[a]!;
        if (ga === 0) continue;
        rhs[a]! += ga * ti;
        for (let b = a; b < bins; b++) A[a * bins + b]! += ga * g[b]!;
      }
    }
    for (let a = 0; a < bins; a++) for (let b = 0; b < a; b++) A[a * bins + b] = A[b * bins + a]!;
    curve = solve(A, rhs, bins);
    evalCurve();

    // Kernel step: design row of pixel i is c[tap k].
    const B = new Float64Array(K * K);
    const rk = new Float64Array(K);
    const row = new Float64Array(K);
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < K; k++) row[k] = c[tap[i * K + k]!]!;
      const ti = target[i]!;
      for (let a = 0; a < K; a++) {
        const ra = row[a]!;
        rk[a]! += ra * ti;
        for (let b = a; b < K; b++) B[a * K + b]! += ra * row[b]!;
      }
    }
    for (let a = 0; a < K; a++) for (let b = 0; b < a; b++) B[a * K + b] = B[b * K + a]!;
    kernel = solve(B, rk, K);
    let sum = 0;
    for (let k = 0; k < K; k++) sum += kernel[k]!;
    if (Math.abs(sum) > 1e-9) {
      for (let k = 0; k < K; k++) kernel[k]! /= sum;
      for (let b = 0; b < bins; b++) curve[b]! *= sum;
      evalCurve();
    }
    const mse = evalOut();
    if (mse < 1e-14 || (Number.isFinite(prevMse) && prevMse - mse <= 1e-10 * prevMse)) break;
    prevMse = mse;
  }
  evalCurve();
  evalOut();
  const output = makePlane(W, H, Float32Array.from(out));
  return { curve, kernel, output };
}

export interface PhotoResult {
  readonly baselinePsnr: number;
  readonly competitorPsnr: number;
}

/** R13.6: "fractal-only" iff on every photo gain < 3 dB and competitor PSNR < 30 dB. */
export function claimVerdict(results: readonly PhotoResult[]): "fractal-only" | "filter-reproducible" {
  const ok = results.every(
    (r) => r.competitorPsnr - r.baselinePsnr < CLAIM_GAIN_DB && r.competitorPsnr < CLAIM_PSNR_DB,
  );
  return ok ? "fractal-only" : "filter-reproducible";
}

export const FILTER_CSV_COLUMNS = [
  "photo",
  "effect",
  "variant",
  "psnrBaseline",
  "psnrToneKernel",
  "psnrLeafAligned",
  "psnrLeafShifted",
  "bestCompetitor",
  "gainDb",
] as const;

export interface FilterRow {
  readonly photo: string;
  readonly effect: string;
  readonly variant: string;
  readonly psnrBaseline: number;
  readonly psnrToneKernel: number;
  readonly psnrLeafAligned: number;
  readonly psnrLeafShifted: number;
  readonly bestCompetitor: number;
  readonly gainDb: number;
}

function clampPlane(p: Plane): Plane {
  return makePlane(p.width, p.height, p.data.map(clamp255));
}

/**
 * Fit the three competitors to `target` from `baseline` and report PSNRs.
 * Competitor outputs are clamped to [0, 255], as a displayed image would be.
 * `leaves` give the aligned rectangles; the shifted grid is the fixed 8 x 8 / (4, 4) one.
 */
export function measureEffect(
  photo: string,
  effect: string,
  variant: string,
  baseline: Plane,
  target: Plane,
  leaves: readonly Transform[],
): FilterRow {
  const psnrBaseline = cappedPsnr(target, baseline);
  const psnrToneKernel = cappedPsnr(target, clampPlane(fitToneCurveKernel(baseline, target).output));
  const psnrLeafAligned = cappedPsnr(target, clampPlane(fitPerLeaf(baseline, target, leafRects(leaves))));
  const psnrLeafShifted = cappedPsnr(
    target,
    clampPlane(fitPerLeaf(baseline, target, shiftedGridRects(baseline.width, baseline.height))),
  );
  const bestCompetitor = Math.max(psnrToneKernel, psnrLeafAligned, psnrLeafShifted);
  return {
    photo,
    effect,
    variant,
    psnrBaseline,
    psnrToneKernel,
    psnrLeafAligned,
    psnrLeafShifted,
    bestCompetitor,
    gainDb: bestCompetitor - psnrBaseline,
  };
}

export function filterRowsToCsv(rows: readonly FilterRow[]): string {
  return toCsv(
    FILTER_CSV_COLUMNS,
    rows.map((r) => ({ ...r })),
  );
}
