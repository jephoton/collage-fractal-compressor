/**
 * Decode iterates for the "How it works" drawer on the CPU path (product-ui R5.2, R5.6; design D6).
 *
 * Iterate k is the image after k applications of every block map to the start image, exactly
 * `decodeReal` after k iterations: each step continues from the previous iterate with one more
 * `decodeRealFrom` iteration, so n iterates cost n decode iterations, not n²/2. Pure.
 */
import { planesToRgba, type ColourPlanes } from "./colour";
import type { Plane } from "./image";
import { decodeRealFrom, type RealTransform } from "./realdecode";

function checkN(n: number): void {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`n must be a non-negative integer, got ${n}`);
}

/** n + 1 planes: the start, then after 1, 2, ..., n iterations. */
export function iterateGrey(width: number, height: number, ts: readonly RealTransform[], start: Plane, n: number): Plane[] {
  checkN(n);
  if (start.width !== width || start.height !== height) {
    throw new RangeError(`start is ${start.width}x${start.height} but the encoding is ${width}x${height}`);
  }
  const out: Plane[] = [start];
  let cur = start;
  for (let k = 1; k <= n; k++) {
    cur = decodeRealFrom(cur, ts, 1, 1);
    out.push(cur);
  }
  return out;
}

/** n + 1 RGBA images: each plane iterated as in `iterateGrey`, then `planesToRgba`. */
export function iterateColour(
  ts: { readonly y: readonly RealTransform[]; readonly cb: readonly RealTransform[]; readonly cr: readonly RealTransform[] },
  start: ColourPlanes,
  n: number,
): Uint8ClampedArray[] {
  checkN(n);
  const y = iterateGrey(start.y.width, start.y.height, ts.y, start.y, n);
  const cb = iterateGrey(start.cb.width, start.cb.height, ts.cb, start.cb, n);
  const cr = iterateGrey(start.cr.width, start.cr.height, ts.cr, start.cr, n);
  return y.map((_, k) => planesToRgba({ y: y[k]!, cb: cb[k]!, cr: cr[k]! }));
}
