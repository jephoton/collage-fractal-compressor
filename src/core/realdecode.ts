/**
 * Real-valued CPU reference decoder (gpu-decoder spec, R1; design D1).
 *
 * A second, agent-written reference next to the author's `decode()` in
 * `decoder.ts`. It takes real-valued s and o (which `decode()` cannot, because it
 * always dequantises `sQ`/`oQ`), so the GPU decoder can be tested on inputs such
 * as the dream slider produces. It is written PER PIXEL, in the shape of the
 * shader: look up the pixel's transform, map the pixel through the isometry into
 * the shrunk domain, average the 2x2 source pixels of the PREVIOUS image, compute
 * s*v + o, clamp, store. Property 1 (realdecode.test.ts) proves it equals the
 * author's block-oriented `decode()` exactly on dequantised codes.
 *
 * Arithmetic points that are mirrored on purpose (design D1, decision 0006):
 *   - the 2x2 average is summed in f64 as ((p00 + p01) + p10) + p11, multiplied
 *     by 0.25 and rounded to f32 (`Math.fround`);
 *   - s*v + o is evaluated in f64, clamped with `clamp255`, stored as f32.
 *
 * Pure; imports only `fit.ts`, `isometry.ts`, `image.ts` and types.
 */

import type { Encoding } from "./encoder";
import { dequantiseO, dequantiseS } from "./fit";
import { clamp255, makePlane, type Plane } from "./image";
import { forwardMap, type Isometry } from "./isometry";

/** A range block's geometry (original-scale pixels) with real-valued s and o. */
export interface RealTransform {
  readonly rx: number;
  readonly ry: number;
  readonly size: number;
  readonly dx: number;
  readonly dy: number;
  readonly iso: Isometry;
  readonly s: number;
  readonly o: number;
}

/** Dequantise an encoding's transforms for one channel, preserving order (R1.1). */
export function toRealTransforms(encoding: Encoding, channel = 0): RealTransform[] {
  const list = encoding.transforms[channel];
  if (!list) throw new RangeError(`encoding has no channel ${channel}`);
  const q = encoding.params.quant;
  return list.map((t) => ({
    rx: t.rx,
    ry: t.ry,
    size: t.size,
    dx: t.dx,
    dy: t.dy,
    iso: t.iso,
    s: dequantiseS(t.sQ, q),
    o: dequantiseO(t.oQ, q),
  }));
}

function checkZoom(zoom: number): void {
  if (!Number.isInteger(zoom) || zoom < 1) {
    throw new RangeError(`zoom must be an integer >= 1, got ${zoom}`);
  }
}

function checkIterations(iterations: number): void {
  if (!Number.isInteger(iterations) || iterations < 0) {
    throw new RangeError(`iterations must be a non-negative integer, got ${iterations}`);
  }
}

/** Repeat each start pixel k x k times: out[y][x] = start[floor(y/k)][floor(x/k)]. */
export function enlarge(start: Plane, k: number): Plane {
  checkZoom(k);
  const w = start.width * k;
  const h = start.height * k;
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = Math.floor(y / k) * start.width;
    for (let x = 0; x < w; x++) data[y * w + x] = start.data[row + Math.floor(x / k)]!;
  }
  return makePlane(w, h, data);
}

/** Validate transforms against an image of (width, height) and return the pixel -> transform index map at zoom k. */
function indexMap(
  width: number,
  height: number,
  transforms: readonly RealTransform[],
  k: number,
): Int32Array {
  const w = width * k;
  const h = height * k;
  const owner = new Int32Array(w * h).fill(-1);
  transforms.forEach((t, idx) => {
    if (!Number.isInteger(t.size) || t.size < 1) {
      throw new RangeError(`transform ${idx}: size must be a positive integer, got ${t.size}`);
    }
    for (const [name, v] of [["rx", t.rx], ["ry", t.ry], ["dx", t.dx], ["dy", t.dy]] as const) {
      if (!Number.isInteger(v)) throw new RangeError(`transform ${idx}: ${name} must be an integer, got ${v}`);
    }
    if (!Number.isInteger(t.iso) || t.iso < 0 || t.iso > 7) {
      throw new RangeError(`transform ${idx}: iso must be an integer 0 to 7, got ${t.iso}`);
    }
    if (!Number.isFinite(t.s) || !Number.isFinite(t.o)) {
      throw new RangeError(`transform ${idx}: s and o must be finite, got s=${t.s}, o=${t.o}`);
    }
    if (t.dx < 0 || t.dy < 0 || t.dx + 2 * t.size > width || t.dy + 2 * t.size > height) {
      throw new RangeError(
        `transform ${idx}: domain rectangle (${t.dx}, ${t.dy}, edge ${2 * t.size}) leaves the ${width}x${height} image`,
      );
    }
    if (t.rx < 0 || t.ry < 0 || t.rx + t.size > width || t.ry + t.size > height) {
      throw new RangeError(
        `transform ${idx}: range block (${t.rx}, ${t.ry}, size ${t.size}) leaves the ${width}x${height} image`,
      );
    }
    const n = t.size * k;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const px = t.rx * k + x;
        const py = t.ry * k + y;
        const p = py * w + px;
        if (owner[p] !== -1) {
          throw new RangeError(`transforms overlap: pixel (${px}, ${py}) is covered twice`);
        }
        owner[p] = idx;
      }
    }
  });
  const gap = owner.indexOf(-1);
  if (gap !== -1) {
    throw new RangeError(`transforms leave pixel (${gap % w}, ${Math.floor(gap / w)}) uncovered`);
  }
  return owner;
}

/**
 * Continue decoding from a canvas that is already at canvas size
 * (width*zoom x height*zoom). Returns a new Plane; the input is not modified.
 */
export function decodeRealFrom(
  canvas: Plane,
  transforms: readonly RealTransform[],
  zoom: number,
  iterations: number,
): Plane {
  checkZoom(zoom);
  checkIterations(iterations);
  if (canvas.width % zoom !== 0 || canvas.height % zoom !== 0) {
    throw new RangeError(
      `canvas ${canvas.width}x${canvas.height} is not a multiple of zoom ${zoom}`,
    );
  }
  const k = zoom;
  const w = canvas.width;
  const h = canvas.height;
  const owner = indexMap(w / k, h / k, transforms, k);

  // Isometry index maps, one per (iso, zoomed size), shared by all blocks.
  const maps = new Map<number, Int32Array>();
  const mapFor = (iso: Isometry, n: number): Int32Array => {
    const key = iso * 100000 + n;
    let m = maps.get(key);
    if (!m) {
      m = forwardMap(iso, n);
      maps.set(key, m);
    }
    return m;
  };

  let prev = Float32Array.from(canvas.data);
  let next = new Float32Array(prev.length);
  for (let iter = 0; iter < iterations; iter++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const t = transforms[owner[y * w + x]!]!;
        const n = t.size * k;
        const local = (y - t.ry * k) * n + (x - t.rx * k);
        // Pixel of the shrunk (n x n) domain this range pixel reads.
        const src = mapFor(t.iso, n)[local]!;
        const sx = src % n;
        const sy = (src - sx) / n;
        // Its 2x2 source pixels in the previous image.
        const i00 = (t.dy * k + 2 * sy) * w + t.dx * k + 2 * sx;
        const sum = prev[i00]! + prev[i00 + 1]! + prev[i00 + w]! + prev[i00 + w + 1]!;
        const v = Math.fround(sum * 0.25);
        next[y * w + x] = clamp255(t.s * v + t.o);
      }
    }
    [prev, next] = [next, prev];
  }
  return makePlane(w, h, prev);
}

/**
 * Decode from a start Plane of the encoding's size: enlarge by pixel repeat,
 * then iterate (R1.2, R1.3).
 */
export function decodeReal(
  width: number,
  height: number,
  transforms: readonly RealTransform[],
  start: Plane,
  zoom: number,
  iterations: number,
): Plane {
  checkZoom(zoom);
  checkIterations(iterations);
  if (start.width !== width || start.height !== height) {
    throw new RangeError(
      `start is ${start.width}x${start.height} but the encoding is ${width}x${height}`,
    );
  }
  return decodeRealFrom(enlarge(start, zoom), transforms, zoom, iterations);
}
