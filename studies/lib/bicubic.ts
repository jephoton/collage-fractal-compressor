/**
 * Bicubic upscale by an integer factor k (confidence-study R2.3).
 *
 * The study's reference predictor: a standard upscaler to compare the fractal
 * zoom against, per block (design.md). Operates on a single image plane
 * (`src/core/image.ts` conventions: row-major Float32Array in [0, 255]).
 *
 * Uses cubic convolution (Keys, 1981) with a = -0.5, i.e. the Catmull-Rom
 * kernel, which is interpolating (passes through the samples) and C1. Sample
 * positions are centre-aligned: output pixel j maps to source coordinate
 * (j + 0.5) / k - 0.5. Source indices are clamped at the borders (edge-clamp),
 * and results are clamped back into [0, 255].
 *
 * Node script only (studies/); imports the Plane type from src/core (allowed:
 * studies -> src/core, never the reverse).
 */

import { makePlane, type Plane } from "../../src/core/image";

/** Catmull-Rom cubic convolution weight for offset t in [0, 2], a = -0.5. */
function cubicWeight(t: number): number {
  const a = -0.5;
  const x = Math.abs(t);
  if (x <= 1) {
    return (a + 2) * x * x * x - (a + 3) * x * x + 1;
  }
  if (x < 2) {
    return a * x * x * x - 5 * a * x * x + 8 * a * x - 4 * a;
  }
  return 0;
}

/** Clamp an integer index into [0, n - 1] (edge-clamp at borders). */
function clampIndex(i: number, n: number): number {
  if (i < 0) return 0;
  if (i >= n) return n - 1;
  return i;
}

/** Clamp a value into the [0, 255] plane range. */
function clamp255(v: number): number {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return v;
}

/**
 * Upscale `src` by integer factor `k` using separable Catmull-Rom cubic
 * convolution. Output size is (width*k) x (height*k). k must be an integer ≥ 1;
 * k = 1 returns a copy with identical samples (the kernel interpolates).
 */
export function bicubicUpscale(src: Plane, k: number): Plane {
  if (!Number.isInteger(k) || k < 1) {
    throw new RangeError(`bicubic factor k must be an integer >= 1, got ${k}`);
  }
  const { width: sw, height: sh, data } = src;
  const ow = sw * k;
  const oh = sh * k;

  // Pass 1: horizontal upscale into an intermediate plane (ow x sh).
  const tmp = new Float32Array(ow * sh);
  for (let y = 0; y < sh; y++) {
    const rowBase = y * sw;
    for (let ox = 0; ox < ow; ox++) {
      const sx = (ox + 0.5) / k - 0.5; // continuous source x
      const x0 = Math.floor(sx);
      const frac = sx - x0;
      let acc = 0;
      // Taps at x0-1, x0, x0+1, x0+2 with offsets (frac+1 .. frac-2).
      for (let m = -1; m <= 2; m++) {
        const w = cubicWeight(frac - m);
        const xi = clampIndex(x0 + m, sw);
        acc += w * data[rowBase + xi]!;
      }
      tmp[y * ow + ox] = acc;
    }
  }

  // Pass 2: vertical upscale into the final plane (ow x oh).
  const out = new Float32Array(ow * oh);
  for (let oy = 0; oy < oh; oy++) {
    const sy = (oy + 0.5) / k - 0.5;
    const y0 = Math.floor(sy);
    const frac = sy - y0;
    for (let ox = 0; ox < ow; ox++) {
      let acc = 0;
      for (let m = -1; m <= 2; m++) {
        const w = cubicWeight(frac - m);
        const yi = clampIndex(y0 + m, sh);
        acc += w * tmp[yi * ow + ox]!;
      }
      out[oy * ow + ox] = clamp255(acc);
    }
  }

  return makePlane(ow, oh, out);
}
