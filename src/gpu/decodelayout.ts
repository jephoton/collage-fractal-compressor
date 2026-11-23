/**
 * Pure host helpers for the GPU decoder (gpu-decoder spec, R3 to R6; design D2 to D4, D9, D11).
 * No WebGPU globals (types only); importable in Node. Imports `src/core` and `buffers.ts` types only.
 *
 * Byte layouts here are the contract with decode.wgsl (author-owned): change one, change both.
 *   DecodeParams  uniform, 16 B : canvasW, canvasH, zoom, transformCount   (u32 x 4)
 *   Transform     storage, 24 B : rx, ry, size, dx, dy, iso                (u32 x 6, original-image units)
 *   so            storage,  8 B : s, o                                     (f32 x 2, vec2<f32>)
 *   rangeMap      storage,  4 B per canvas pixel: transform index          (u32)
 */

import type { Encoding } from "../core/encoder";
import { toRealTransforms, type RealTransform } from "../core/realdecode";
import type { Isometry } from "../core/isometry";
import type { Limits } from "./buffers";

/** Workgroup edge of decode.wgsl (`@workgroup_size(8, 8, 1)`). */
export const DECODE_WG = 8;
/** GPU-vs-CPU decode tolerance in grey levels. Do not loosen to make a case pass. */
export const DECODE_TOL = 1;
/** Value the host pre-fills into `next`; outside [0, 255], so an unwritten pixel is detectable. */
export const UNWRITTEN = -1;

/** Bytes per element of the buffers. */
export const TRANSFORM_BYTES = 24;
export const SO_BYTES = 8;
export const PARAMS_BYTES = 16;

export type Geometry = Omit<RealTransform, "s" | "o">;

function checkZoom(zoom: number): void {
  if (!Number.isInteger(zoom) || zoom < 1) {
    throw new RangeError(`zoom must be an integer >= 1, got ${zoom}`);
  }
}

/** Canvas size: the encoding size times the zoom (R3.1). */
export function canvasSize(width: number, height: number, zoom: number): { width: number; height: number } {
  checkZoom(zoom);
  return { width: width * zoom, height: height * zoom };
}

/**
 * Throws a RangeError naming the problem for: range block or domain rectangle
 * outside the image, non-integer geometry, iso outside 0 to 7, non-finite s or o,
 * |s| > 1 (R8.8). |s| <= sMax is not enforced (design D13).
 */
export function validateTransforms(width: number, height: number, transforms: readonly RealTransform[]): void {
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
    if (Math.abs(t.s) > 1) {
      throw new RangeError(`transform ${idx}: |s| must be <= 1, got ${t.s}`);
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
  });
}

/**
 * Transform index per canvas pixel (row-major, canvas = size x zoom). Throws a
 * RangeError naming the first pixel that is covered twice (in transform order)
 * or, if none, the first uncovered pixel in raster order (R3.3).
 */
export function buildRangeMap(
  width: number,
  height: number,
  transforms: readonly RealTransform[],
  k: number,
): Uint32Array {
  const { width: w, height: h } = canvasSize(width, height, k);
  validateTransforms(width, height, transforms);
  const map = new Uint32Array(w * h);
  const seen = new Uint8Array(w * h);
  transforms.forEach((t, idx) => {
    const n = t.size * k;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const px = t.rx * k + x;
        const py = t.ry * k + y;
        const p = py * w + px;
        if (seen[p]) throw new RangeError(`transforms overlap: pixel (${px}, ${py}) is covered twice`);
        seen[p] = 1;
        map[p] = idx;
      }
    }
  });
  const gap = seen.indexOf(0);
  if (gap !== -1) throw new RangeError(`transforms leave pixel (${gap % w}, ${Math.floor(gap / w)}) uncovered`);
  return map;
}

// ---------------------------------------------------------------- packing

/** 6 u32 per transform: rx, ry, size, dx, dy, iso (24 B). */
export function packTransforms(ts: readonly Geometry[]): Uint32Array {
  const w = new Uint32Array(ts.length * 6);
  ts.forEach((t, i) => {
    w[6 * i] = t.rx;
    w[6 * i + 1] = t.ry;
    w[6 * i + 2] = t.size;
    w[6 * i + 3] = t.dx;
    w[6 * i + 4] = t.dy;
    w[6 * i + 5] = t.iso;
  });
  return w;
}

export function unpackTransforms(w: Uint32Array): Geometry[] {
  if (w.length % 6 !== 0) throw new RangeError(`transform words must be a multiple of 6, got ${w.length}`);
  const out: Geometry[] = [];
  for (let i = 0; i < w.length; i += 6) {
    out.push({ rx: w[i]!, ry: w[i + 1]!, size: w[i + 2]!, dx: w[i + 3]!, dy: w[i + 4]!, iso: w[i + 5]! as Isometry });
  }
  return out;
}

/** 2 f32 per transform: s, o (8 B). */
export function packSO(ts: readonly Pick<RealTransform, "s" | "o">[]): Float32Array {
  const f = new Float32Array(ts.length * 2);
  ts.forEach((t, i) => {
    f[2 * i] = t.s;
    f[2 * i + 1] = t.o;
  });
  return f;
}

export function unpackSO(f: Float32Array): { s: number; o: number }[] {
  if (f.length % 2 !== 0) throw new RangeError(`s/o floats must be a multiple of 2, got ${f.length}`);
  const out: { s: number; o: number }[] = [];
  for (let i = 0; i < f.length; i += 2) out.push({ s: f[i]!, o: f[i + 1]! });
  return out;
}

/** Packed s/o of an encoding's dequantised codes (R3.6). */
export function soFromCodes(encoding: Encoding, channel = 0): Float32Array {
  return packSO(toRealTransforms(encoding, channel));
}

// ---------------------------------------------------------------- isometry

/**
 * Source coordinate [sx, sy] in the n x n shrunk domain read by output pixel
 * (x, y) of an n x n range block (n = size * zoom). Mirror of the private
 * `sourceCoord` in src/core/isometry.ts; Property 8 proves it equals `forwardMap`.
 */
export function isoSourceCoord(iso: Isometry, x: number, y: number, n: number): [number, number] {
  const m = n - 1;
  switch (iso) {
    case 0: return [x, y];
    case 1: return [y, m - x];
    case 2: return [m - x, m - y];
    case 3: return [m - y, x];
    case 4: return [m - x, y];
    case 5: return [x, m - y];
    case 6: return [y, x];
    case 7: return [m - y, m - x];
  }
}

// ---------------------------------------------------------------- params

export interface DecodeParams {
  readonly canvasW: number;
  readonly canvasH: number;
  readonly zoom: number;
  readonly transformCount: number;
}

/** Word order: canvasW, canvasH, zoom, transformCount (16 B). */
export function packDecodeParams(p: DecodeParams): Uint32Array {
  checkZoom(p.zoom);
  for (const [name, v] of [["canvasW", p.canvasW], ["canvasH", p.canvasH], ["transformCount", p.transformCount]] as const) {
    if (!Number.isInteger(v) || v < 1) throw new RangeError(`${name} must be an integer >= 1, got ${v}`);
  }
  return new Uint32Array([p.canvasW, p.canvasH, p.zoom, p.transformCount]);
}

export function unpackDecodeParams(w: Uint32Array): DecodeParams {
  if (w.length !== 4) throw new RangeError(`DecodeParams needs 4 words, got ${w.length}`);
  return { canvasW: w[0]!, canvasH: w[1]!, zoom: w[2]!, transformCount: w[3]! };
}

// ---------------------------------------------------------------- limits

/** Storage buffers bound by decode.wgsl (bindings 1 to 5). */
export const DECODE_STORAGE_BUFFERS = 5;

/** Limits needed for a canvas and transform count. Monotone in each argument (Property 10). */
export function requiredDecodeLimits(canvasW: number, canvasH: number, count: number): Record<string, number> {
  const big = Math.max(16, canvasW * canvasH * 4, count * TRANSFORM_BYTES);
  return {
    maxStorageBuffersPerShaderStage: DECODE_STORAGE_BUFFERS,
    maxStorageBufferBindingSize: big,
    maxBufferSize: big,
    maxComputeInvocationsPerWorkgroup: DECODE_WG * DECODE_WG,
    maxComputeWorkgroupsPerDimension: Math.ceil(Math.max(canvasW, canvasH) / DECODE_WG),
  };
}

/** Re-exported for callers that pair this with `checkLimits`. */
export type DecodeLimits = Limits;

// ---------------------------------------------------------------- capture plan

export interface CaptureSlot {
  /** Iterate number counted from the last reset (0 = the start image). */
  readonly iteration: number;
  /** Byte offset of this iterate in the one staging buffer. */
  readonly offset: number;
}

export interface CapturePlan {
  readonly slots: readonly CaptureSlot[];
  readonly totalBytes: number;
}

/** Sort and de-duplicate requested iterates; offsets are `index * bytesPerImage` (R6). */
export function planCaptures(iterations: readonly number[], bytesPerImage: number): CapturePlan {
  if (!Number.isInteger(bytesPerImage) || bytesPerImage < 1) {
    throw new RangeError(`bytesPerImage must be a positive integer, got ${bytesPerImage}`);
  }
  for (const it of iterations) {
    if (!Number.isInteger(it) || it < 0) throw new RangeError(`iterate numbers must be non-negative integers, got ${it}`);
  }
  const kept = [...new Set(iterations)].sort((a, b) => a - b);
  return {
    slots: kept.map((iteration, i) => ({ iteration, offset: i * bytesPerImage })),
    totalBytes: kept.length * bytesPerImage,
  };
}
