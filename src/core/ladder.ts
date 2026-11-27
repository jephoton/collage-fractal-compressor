/**
 * The scale ladder (effects spec, design D1, D11, D12; R9).
 *
 * Zoom beyond what fits in memory is defined, not decoded to a fixed point. With M_k
 * the image at scale k, M_2k := W_2k(enlarge_2(M_k)): one application of every block map
 * at scale 2k to the pixel-repeated coarse image. The 2 x 2 box average of a
 * pixel-repeated image is the coarse pixel, so one fine pixel reads ONE coarse pixel:
 *
 *   M_2k(p) = clamp(s * M_k(dx*k + sx, dy*k + sy) + o)
 *   (sx, sy) = isoSourceCoord(iso, lx, ly, n),  n = size*2k,  (lx, ly) = p - (rx*2k, ry*2k)
 *
 * `ladderStep` is the full-canvas spec (tests only, small sizes). `ladderPixel` is the
 * pointwise spec the WGSL shader mirrors: walk down from level L to 1 finding the block
 * at each level, read the base pixel, fold up with `v = clamp(s*v + o)` per level (the
 * clamp is non-linear, so levels cannot be pre-composed). `ladderView` samples the
 * level-L canvas with integer-only arithmetic (design D10).
 *
 * Pure; imports only from src/core.
 */

import { clamp255, makePlane, type Plane } from "./image";
import type { Isometry } from "./isometry";
import type { RealTransform } from "./realdecode";

/** Base_Image zoom (design "viewport.ts", task 5). Kept local so this module stands alone. */
const BASE_ZOOM = 1;
/** Largest ladder level: scale BASE_ZOOM * 2^LEVEL_MAX = 1024 keeps coordinates far inside u32. */
const LEVEL_MAX = 10;

export interface LadderViewParams {
  readonly L: number;
  readonly ox: number;
  readonly oy: number;
  readonly outW: number;
  readonly outH: number;
  readonly z64: number;
  /**
   * 0 (default) or 1. With 1 the sampled level-canvas coordinate is `(origin + offset) >> 1`
   * per axis, so a plane at HALF the luma size (a 4:2:0 chroma plane) is read at the luma
   * window position (colour spec, design D3). `ox`, `oy` and `z64` stay in luma units.
   */
  readonly shift?: 0 | 1;
}

/** Same coordinate arms as `sourceCoord` in isometry.ts (kept private there). */
function isoSource(iso: Isometry, x: number, y: number, n: number): [number, number] {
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

function checkLevel(L: number): void {
  if (!Number.isInteger(L) || L < 0 || L > LEVEL_MAX) {
    throw new RangeError(`level L must be an integer from 0 to LEVEL_MAX = ${LEVEL_MAX}, got ${L}`);
  }
}

function checkBase(base: Plane, width: number, height: number): void {
  if (base.width !== width * BASE_ZOOM || base.height !== height * BASE_ZOOM) {
    throw new RangeError(
      `base plane is ${base.width}x${base.height} but must be ${width * BASE_ZOOM}x${height * BASE_ZOOM}`,
    );
  }
}

/**
 * One u32 per 4 x 4 cell (row-major, width/4 per row): the index of the transform whose
 * range block covers the cell. Requires origins and sizes that are multiples of 4 and
 * blocks that tile the image exactly (R9.7, R9.8).
 */
export function rangeCellMap(width: number, height: number, ts: readonly RealTransform[]): Uint32Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width % 4 !== 0 || height % 4 !== 0) {
    throw new RangeError(`image size ${width}x${height} must be a positive multiple of 4`);
  }
  // Check every block's alignment before any tiling work.
  ts.forEach((t, idx) => {
    for (const [name, v] of [["rx", t.rx], ["ry", t.ry], ["size", t.size]] as const) {
      if (!Number.isInteger(v) || v % 4 !== 0) {
        throw new RangeError(`transform ${idx}: ${name} must be a multiple of 4, got ${v}`);
      }
    }
    if (t.size <= 0) throw new RangeError(`transform ${idx}: size must be a multiple of 4 and positive, got ${t.size}`);
  });
  const cols = width / 4;
  const rows = height / 4;
  const map = new Uint32Array(cols * rows);
  const seen = new Uint8Array(cols * rows);
  ts.forEach((t, idx) => {
    if (t.rx < 0 || t.ry < 0 || t.rx + t.size > width || t.ry + t.size > height) {
      throw new RangeError(`transform ${idx}: range block (${t.rx}, ${t.ry}, size ${t.size}) does not tile the ${width}x${height} image (outside it)`);
    }
    for (let cy = t.ry / 4; cy < (t.ry + t.size) / 4; cy++) {
      for (let cx = t.rx / 4; cx < (t.rx + t.size) / 4; cx++) {
        const c = cy * cols + cx;
        if (seen[c]) throw new RangeError(`range blocks overlap at cell (${cx}, ${cy}): they must tile the image`);
        seen[c] = 1;
        map[c] = idx;
      }
    }
  });
  const gap = seen.indexOf(0);
  if (gap !== -1) {
    throw new RangeError(`range blocks do not cover the image: cell (${gap % cols}, ${Math.floor(gap / cols)}) is uncovered (must tile)`);
  }
  return map;
}

/** One ladder step: a coarse plane at scale k (whole multiple of the encoding size) to scale 2k. */
export function ladderStep(
  coarse: Plane,
  ts: readonly RealTransform[],
  width: number,
  height: number,
): Plane {
  const cellMap = rangeCellMap(width, height, ts);
  const k = coarse.width / width;
  if (!Number.isInteger(k) || k < 1 || coarse.height !== height * k) {
    throw new RangeError(
      `coarse plane ${coarse.width}x${coarse.height} is not a whole multiple k of the encoding size ${width}x${height}`,
    );
  }
  const K = 2 * k; // fine scale
  const w = width * K;
  const h = height * K;
  const cols = width / 4;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = ts[cellMap[Math.floor(y / (4 * K)) * cols + Math.floor(x / (4 * K))]!]!;
      const n = t.size * K;
      const [sx, sy] = isoSource(t.iso, x - t.rx * K, y - t.ry * K, n);
      const v = coarse.data[(t.dy * k + sy) * coarse.width + t.dx * k + sx]!;
      out[y * w + x] = Math.fround(clamp255(t.s * v + t.o));
    }
  }
  return makePlane(w, h, out);
}

/**
 * The value at pixel (x, y) of the level-L canvas (scale BASE_ZOOM * 2^L), computed from
 * one base read. L = 0 returns the base pixel.
 */
export function ladderPixel(
  base: Plane,
  ts: readonly RealTransform[],
  cellMap: Uint32Array,
  width: number,
  height: number,
  L: number,
  x: number,
  y: number,
): number {
  checkLevel(L);
  checkBase(base, width, height);
  const size = width * BASE_ZOOM * 2 ** L;
  const sizeY = height * BASE_ZOOM * 2 ** L;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= size || y >= sizeY) {
    throw new RangeError(`pixel (${x}, ${y}) is outside the level ${L} canvas ${size}x${sizeY}`);
  }
  const cols = width / 4;
  const ss: number[] = [];
  const os: number[] = [];
  let cx = x;
  let cy = y;
  for (let l = L; l >= 1; l--) {
    const K = BASE_ZOOM * 2 ** l; // fine scale of this step
    const k = K / 2;
    const t = ts[cellMap[Math.floor(cy / (4 * K)) * cols + Math.floor(cx / (4 * K))]!]!;
    const n = t.size * K;
    const [sx, sy] = isoSource(t.iso, cx - t.rx * K, cy - t.ry * K, n);
    ss.push(t.s);
    os.push(t.o);
    cx = t.dx * k + sx;
    cy = t.dy * k + sy;
  }
  let v = base.data[cy * base.width + cx]!;
  for (let i = ss.length - 1; i >= 0; i--) v = Math.fround(clamp255(ss[i]! * v + os[i]!));
  return v;
}

/**
 * An outW x outH window of the level-L canvas: output pixel i reads canvas pixel
 * ox + floor((2i + 1) * K * 32 / z64), K = BASE_ZOOM * 2^L (design D10).
 */
export function ladderView(
  base: Plane,
  ts: readonly RealTransform[],
  width: number,
  height: number,
  p: LadderViewParams,
): Plane {
  checkLevel(p.L);
  checkBase(base, width, height);
  if (!Number.isInteger(p.outW) || !Number.isInteger(p.outH) || p.outW < 1 || p.outH < 1) {
    throw new RangeError(`output size must be positive integers, got ${p.outW}x${p.outH}`);
  }
  if (!Number.isInteger(p.z64) || p.z64 < 1 || !Number.isInteger(p.ox) || !Number.isInteger(p.oy)) {
    throw new RangeError(`z64 must be a positive integer and the origin integer, got z64=${p.z64}, ox=${p.ox}, oy=${p.oy}`);
  }
  const shift = p.shift ?? 0;
  if (shift !== 0 && shift !== 1) throw new RangeError(`shift must be 0 or 1, got ${shift}`);
  const cellMap = rangeCellMap(width, height, ts);
  const K = BASE_ZOOM * 2 ** p.L;
  const off = (i: number): number => Math.floor(((2 * i + 1) * K * 32) / p.z64);
  // shift 1: floor(c / 2) of the luma coordinate c = origin + offset (exact for non-negative integers)
  const coord = (origin: number, i: number): number => (shift === 1 ? Math.floor((origin + off(i)) / 2) : origin + off(i));
  const out = new Float32Array(p.outW * p.outH);
  // Contract shared with ladder.wgsl: a sampled coordinate past the canvas edge clamps to
  // the last canvas pixel (a window may overhang by rounding or a large origin).
  const maxX = width * K - 1;
  const maxY = height * K - 1;
  for (let j = 0; j < p.outH; j++) {
    const sy = Math.min(coord(p.oy, j), maxY);
    for (let i = 0; i < p.outW; i++) {
      out[j * p.outW + i] = ladderPixel(base, ts, cellMap, width, height, p.L, Math.min(coord(p.ox, i), maxX), sy);
    }
  }
  return makePlane(p.outW, p.outH, out);
}
