/**
 * Seeded bootstrap 95% confidence interval for a Spearman estimate
 * (confidence-study R5.1).
 *
 * A single Spearman number over a handful of images is noisy (design.md), so
 * the go/no-go compares intervals, not point estimates. We resample the paired
 * observations (blocks) with replacement many times, recompute Spearman on each
 * resample, and report the 2.5 / 97.5 percentiles as the interval.
 *
 * The resampling uses a small seeded PRNG (mulberry32) so a fixed seed gives
 * identical intervals across runs (study determinism, R1.4 / design.md). Node
 * script only; imports `spearman` from src/core (allowed direction).
 */

import { spearman } from "../../src/core/metrics";

/** Point estimate and 95% percentile confidence interval. */
export interface BootstrapResult {
  /** Spearman on the full (unresampled) data. */
  readonly estimate: number;
  /** 2.5th percentile of the resampled estimates. */
  readonly lo: number;
  /** 97.5th percentile of the resampled estimates. */
  readonly hi: number;
}

/**
 * mulberry32: a compact, fast 32-bit seeded PRNG. Deterministic for a given
 * seed, which is all the study needs (not cryptographic). Returns a function
 * yielding floats in [0, 1).
 */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return function next(): number {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Linear-interpolated percentile of a sorted ascending array, p in [0, 1]. */
function percentile(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 1) return sorted[0]!;
  const pos = p * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

/**
 * Bootstrap a 95% CI for Spearman(a, b). `a` and `b` are paired observations of
 * equal length. Each of `resamples` iterations draws `n` index positions with
 * replacement (keeping pairs together), computes Spearman on the resampled
 * series, and the CI is the 2.5 / 97.5 percentiles of those estimates. The
 * point `estimate` is Spearman on the original data. Deterministic for a fixed
 * `seed`.
 */
export function bootstrapSpearmanCI(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  options: { seed: number; resamples?: number },
): BootstrapResult {
  if (a.length !== b.length) {
    throw new RangeError(`length mismatch ${a.length} != ${b.length}`);
  }
  const n = a.length;
  if (n < 2) throw new RangeError("bootstrap needs at least 2 paired observations");
  const resamples = options.resamples ?? 1000;
  if (!Number.isInteger(resamples) || resamples < 1) {
    throw new RangeError(`resamples must be a positive integer, got ${resamples}`);
  }

  const estimate = spearman(a, b);
  const rng = mulberry32(options.seed);
  const estimates = new Array<number>(resamples);
  const ra = new Float64Array(n);
  const rb = new Float64Array(n);

  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n); // in [0, n-1]
      ra[i] = a[idx]!;
      rb[i] = b[idx]!;
    }
    estimates[r] = spearman(ra, rb);
  }

  estimates.sort((p, q) => p - q);
  const lo = percentile(estimates, 0.025);
  const hi = percentile(estimates, 0.975);
  return { estimate, lo, hi };
}
