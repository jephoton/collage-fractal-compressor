/**
 * Overlapped grids, CPU specification (adaptive-blocks spec, R5 to R7;
 * design D9, D10, §4.2, §5.3).
 *
 * Four quadtree encodings of the same photo on block grids shifted by half the
 * largest block (8 px). Each is decoded separately and the four canvases are
 * blended per pixel with tent weights, so block edges of one grid fall in the
 * middle of the blocks of another and the visible grid mostly disappears.
 *
 * Geometry (D9): grid g with shift L = (Lx, Ly) encodes R_g of size
 * (W+pad) x (H+pad), R_g(x, y) = P(clamp(x - Lx), clamp(y - Ly)) (edge
 * replication). Photo pixel (px, py) lives at (px + Lx, py + Ly) in R_g, and at
 * zoom k at ((px + Lx) * k, ...) on that grid's canvas, so cropping a canvas
 * at (Lx*k, Ly*k) with size W*k x H*k gives the photo canvas.
 *
 * Pure; imports only from `src/core`.
 */

import type { Encoding } from "./encoder";
import { makePlane, type Plane } from "./image";
import { decodeReal, toRealTransforms } from "./realdecode";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree, type QuadtreeParams } from "./quadtree";

/** Grid shifts (Lx, Ly): half of the largest block (16), D9. */
export const OVERLAP_SHIFTS: readonly [number, number][] = [
  [0, 0],
  [8, 0],
  [0, 8],
  [8, 8],
];

/** Padding added to each side of a shifted plane: the largest block size. */
export function overlapPad(params: QuadtreeParams): number {
  return params.maxRange;
}

function checkPhoto(photo: Plane): void {
  if (photo.width % 16 !== 0 || photo.height % 16 !== 0) {
    throw new RangeError(
      `photo ${photo.width}x${photo.height} must have sides that are a multiple of 16 for overlapped grids`,
    );
  }
}

/** R_g: the photo placed at (Lx, Ly) in a (W+pad) x (H+pad) plane, edges replicated. */
export function shiftedPlane(photo: Plane, shift: readonly [number, number], pad: number): Plane {
  const w = photo.width + pad;
  const h = photo.height + pad;
  const data = new Float32Array(w * h);
  const [lx, ly] = shift;
  for (let y = 0; y < h; y++) {
    const sy = Math.min(Math.max(y - ly, 0), photo.height - 1);
    for (let x = 0; x < w; x++) {
      const sx = Math.min(Math.max(x - lx, 0), photo.width - 1);
      data[y * w + x] = photo.data[sy * photo.width + sx]!;
    }
  }
  return makePlane(w, h, data);
}

/** Crop a canvas at (ox, oy) to w x h. */
export function cropPlane(src: Plane, ox: number, oy: number, w: number, h: number): Plane {
  if (ox < 0 || oy < 0 || ox + w > src.width || oy + h > src.height) {
    throw new RangeError(`crop (${ox}, ${oy}, ${w}x${h}) leaves the ${src.width}x${src.height} plane`);
  }
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = (oy + y) * src.width + ox;
    data.set(src.data.subarray(row, row + w), y * w);
  }
  return makePlane(w, h, data);
}

export interface OverlappedEncoding {
  /** Photo size. */
  readonly width: number;
  readonly height: number;
  readonly pad: number;
  readonly shifts: readonly [number, number][];
  /** One encoding per shift, on the padded planes. */
  readonly grids: readonly Encoding[];
}

/** Four `encodeQuadtree` calls on the shifted planes. Deterministic. */
export function encodeOverlapped(
  photo: Plane,
  params: QuadtreeParams = DEFAULT_QUADTREE_PARAMS,
): OverlappedEncoding {
  checkPhoto(photo);
  const pad = overlapPad(params);
  const grids = OVERLAP_SHIFTS.map((s) => encodeQuadtree(shiftedPlane(photo, s, pad), params));
  return { width: photo.width, height: photo.height, pad, shifts: OVERLAP_SHIFTS, grids };
}

/** 1D tent: p in [0, n), result in (0, 1]; peaks at the centre (D10). */
function tent1d(p: number, n: number): number {
  return Math.min(p + 0.5, n - p - 0.5) / (n / 2);
}

/**
 * Per-pixel tent weight of the leaf covering each pixel of the grid's canvas
 * (width (W+pad)*k), row-major, each in (0, 1].
 */
export function tentWeights(grid: Encoding, k: number): Float32Array {
  const w = grid.width * k;
  const h = grid.height * k;
  const out = new Float32Array(w * h);
  for (const t of grid.transforms[0]!) {
    const n = t.size * k;
    for (let v = 0; v < n; v++) {
      const wy = tent1d(v, n);
      const row = (t.ry * k + v) * w + t.rx * k;
      for (let u = 0; u < n; u++) out[row + u] = tent1d(u, n) * wy;
    }
  }
  return out;
}

function cropWeights(enc: OverlappedEncoding, g: number, k: number, full: Float32Array): Float32Array {
  const grid = enc.grids[g]!;
  const [lx, ly] = enc.shifts[g]!;
  const gw = grid.width * k;
  const w = enc.width * k;
  const h = enc.height * k;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = (y + ly * k) * gw + lx * k;
    out.set(full.subarray(row, row + w), y * w);
  }
  return out;
}

/** Unnormalised tent weights of the four grids, cropped to the photo canvas (W*k x H*k). */
export function rawBlendWeights(enc: OverlappedEncoding, k: number): Float32Array[] {
  return enc.grids.map((grid, g) => cropWeights(enc, g, k, tentWeights(grid, k)));
}

/** Normalised weights of the four grids on the photo canvas; they sum to 1 per pixel (D10). */
export function blendWeights(enc: OverlappedEncoding, k: number): Float32Array[] {
  const raw = rawBlendWeights(enc, k);
  const n = raw[0]!.length;
  const out = raw.map(() => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const r of raw) sum += r[i]!;
    for (let g = 0; g < raw.length; g++) out[g]![i] = raw[g]![i]! / sum;
  }
  return out;
}

/** Σ_g weights[g] · planes[g]; planes are already-cropped canvases. */
export function blendPlanes(planes: readonly Plane[], weights: readonly Float32Array[]): Plane {
  if (planes.length !== weights.length || planes.length === 0) {
    throw new RangeError(`need one weight array per plane, got ${planes.length} planes, ${weights.length} weights`);
  }
  const { width, height } = planes[0]!;
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) {
    let acc = 0;
    for (let g = 0; g < planes.length; g++) acc += weights[g]![i]! * planes[g]!.data[i]!;
    data[i] = acc;
  }
  return makePlane(width, height, data);
}

/**
 * CPU reference: decode each grid with `decodeReal` from the shifted start
 * (default mid-grey 128), crop at (L*k) to W*k x H*k, blend. With zero
 * iterations the result is the blended enlarged start, i.e. the enlarged start
 * itself (R7.3).
 */
export function decodeOverlapped(
  enc: OverlappedEncoding,
  k: number,
  iterations: number,
  start?: Plane,
): Plane {
  const photoStart = start ?? makePlane(enc.width, enc.height, new Float32Array(enc.width * enc.height).fill(128));
  if (photoStart.width !== enc.width || photoStart.height !== enc.height) {
    throw new RangeError(
      `start is ${photoStart.width}x${photoStart.height} but the photo is ${enc.width}x${enc.height}`,
    );
  }
  const canvases = enc.grids.map((grid, g) => {
    const [lx, ly] = enc.shifts[g]!;
    const s = shiftedPlane(photoStart, enc.shifts[g]!, enc.pad);
    const full = decodeReal(grid.width, grid.height, toRealTransforms(grid), s, k, iterations);
    return cropPlane(full, lx * k, ly * k, enc.width * k, enc.height * k);
  });
  return blendPlanes(canvases, blendWeights(enc, k));
}
