/**
 * Image-quality metrics (core-codec spec, R6.4 support; brief §6.1).
 *
 * MSE, PSNR and RMS from core-codec; Spearman rank correlation and local
 * variance added for the confidence-study spec (R3, R4). Pure functions over
 * Float32Array planes in [0, 255]; no DOM/GPU.
 */

/** Mean squared error between two equal-length planes. */
export function mse(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new RangeError(`length mismatch ${a.length} != ${b.length}`);
  if (a.length === 0) throw new RangeError("mse of empty arrays is undefined");
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i]! - b[i]!;
    sum += d * d;
  }
  return sum / a.length;
}

/**
 * Peak signal-to-noise ratio in dB, for 8-bit range (peak = 255).
 * Identical images give +Infinity (MSE 0).
 */
export function psnr(a: Float32Array, b: Float32Array, peak = 255): number {
  const e = mse(a, b);
  if (e === 0) return Infinity;
  return 10 * Math.log10((peak * peak) / e);
}

/** Root mean squared error (grey levels); used for per-block collage error. */
export function rms(a: Float32Array, b: Float32Array): number {
  return Math.sqrt(mse(a, b));
}
/**
 * Average ranks of the values in `xs` (1-based). Ties share the mean of the
 * ranks they would occupy, which is what standard Spearman uses (R4.4).
 */
function averageRanks(xs: ArrayLike<number>): Float64Array {
  const n = xs.length;
  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((i, j) => xs[i]! - xs[j]!);
  const ranks = new Float64Array(n);
  let i = 0;
  while (i < n) {
    // Group consecutive equal values; they span positions [i, j).
    let j = i + 1;
    while (j < n && xs[order[j]!]! === xs[order[i]!]!) j++;
    // Mean of 1-based ranks i+1 .. j, i.e. ((i+1) + j) / 2.
    const meanRank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) ranks[order[k]!] = meanRank;
    i = j;
  }
  return ranks;
}

/** Pearson correlation of two equal-length series (helper for Spearman). */
function pearson(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = a.length;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < n; i++) {
    sa += a[i]!;
    sb += b[i]!;
  }
  const ma = sa / n;
  const mb = sb / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - ma;
    const db = b[i]! - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  const denom = Math.sqrt(va * vb);
  // A constant series has zero variance; correlation is undefined, report 0.
  if (denom === 0) return 0;
  const r = cov / denom;
  // Clamp against floating-point drift so the result stays in [-1, 1] (R4.2).
  return r < -1 ? -1 : r > 1 ? 1 : r;
}

/**
 * Spearman rank correlation in [-1, 1] (R4.1, R4.2). Ranks each series with
 * average ranks for ties (R4.4), then takes the Pearson correlation of the
 * ranks. Distinct-valued series: 1 with itself, -1 with its reverse (R4.3).
 * Throws on length mismatch (R4.5). Empty input is undefined.
 */
export function spearman(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) throw new RangeError(`length mismatch ${a.length} != ${b.length}`);
  if (a.length === 0) throw new RangeError("spearman of empty arrays is undefined");
  return pearson(averageRanks(a), averageRanks(b));
}

/**
 * Population variance of a block (R3.1). Always ≥ 0, and exactly 0 when every
 * pixel is equal (R3.2). The confidence study's trivial baseline predictor:
 * textured (high-variance) blocks are harder for any zoom method (§5.5).
 */
export function localVariance(block: Float32Array): number {
  const n = block.length;
  if (n === 0) throw new RangeError("variance of empty block is undefined");
  let sum = 0;
  for (let i = 0; i < n; i++) sum += block[i]!;
  const mean = sum / n;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const d = block[i]! - mean;
    acc += d * d;
  }
  const v = acc / n;
  return v < 0 ? 0 : v; // guard against tiny negative float drift
}
