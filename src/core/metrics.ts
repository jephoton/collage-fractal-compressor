/**
 * Image-quality metrics (core-codec spec, R6.4 support; brief §6.1).
 *
 * Only MSE and PSNR live here for now; Spearman correlation and local variance
 * arrive with the confidence-study spec. Pure functions over Float32Array planes
 * in [0, 255].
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
