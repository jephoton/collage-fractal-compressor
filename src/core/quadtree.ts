/**
 * CPU quadtree encoder (adaptive-blocks spec, R1, R2; design D1-D5, §5.1).
 *
 * A block of size s is fitted like any `encodePlane` block (best domain,
 * isometry, quantised s and o). If its collage RMS exceeds the threshold and
 * s > minRange, it is discarded and its four quadrants are encoded instead.
 * Each block's decision depends only on its own best fit (D1), so lowering the
 * threshold only adds splits, and minRange = maxRange = 8 reproduces
 * `encodePlane` exactly.
 *
 * This is the specification the GPU quadtree encoder is tested against.
 */

import type { Plane } from "./image";
import { downsample2x, makePlane } from "./image";
import { forwardMap, type Isometry } from "./isometry";
import { fit, type Moments } from "./fit";
import {
  DEFAULT_ENCODE_PARAMS,
  type EncodeParams,
  type Encoding,
  type Transform,
} from "./encoder";

export const QUADTREE_SIZES = [16, 8, 4] as const;

export interface QuadtreeParams extends EncodeParams {
  readonly minRange: 4 | 8; // 4 for the product
  readonly maxRange: 8 | 16; // 16 for the product
  /** Collage RMS in grey levels; Infinity = never split. */
  readonly splitThreshold: number;
}

/**
 * Split threshold 4 grey levels, level strides 16/8/4, chosen from the
 * `pnpm study:adaptive` sweep (decision 0008, Proposed). Re-check after the GPU
 * measurements (spec task 12).
 */
export const DEFAULT_QUADTREE_PARAMS: QuadtreeParams = {
  ...DEFAULT_ENCODE_PARAMS,
  minRange: 4,
  maxRange: 16,
  domainStride: 8,
  splitThreshold: 4,
};

/** Domain stride for blocks of size s (D3): `domainStride * s / 8`. */
export function strideAt(params: EncodeParams, size: number): number {
  return (params.domainStride * size) / 8;
}

/** Block sizes used, largest first, e.g. [16, 8, 4]. */
export function levelSizes(params: QuadtreeParams): number[] {
  const sizes: number[] = [];
  for (let s = params.maxRange; s >= params.minRange; s = s / 2) sizes.push(s);
  return sizes;
}

interface DomainEntry {
  readonly dx: number;
  readonly dy: number;
  /** The domain shrunk 2x to range size, row-major. */
  readonly shrunk: Float32Array;
  /** Sa, Saa depend only on the domain (isometries only permute). */
  readonly sa: number;
  readonly saa: number;
}

/** Domain pool and isometry maps for one block size. */
export interface PoolForSize {
  readonly size: number;
  readonly entries: readonly DomainEntry[];
  readonly isoMaps: readonly { readonly iso: Isometry; readonly map: Int32Array }[];
}

function extractBlock(plane: Plane, ox: number, oy: number, n: number): Float32Array {
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const row = (oy + y) * plane.width + ox;
    for (let x = 0; x < n; x++) out[y * n + x] = plane.data[row + x]!;
  }
  return out;
}

function buildPool(plane: Plane, size: number, stride: number): PoolForSize {
  const domSize = size * 2;
  const n = size * size;
  const entries: DomainEntry[] = [];
  // Raster order (dy outer, dx inner) defines the domain index used for ties.
  for (let dy = 0; dy + domSize <= plane.height; dy += stride) {
    for (let dx = 0; dx + domSize <= plane.width; dx += stride) {
      const big = makePlane(domSize, domSize, extractBlock(plane, dx, dy, domSize));
      const shrunk = downsample2x(big).data;
      let sa = 0, saa = 0;
      for (let i = 0; i < n; i++) {
        sa += shrunk[i]!;
        saa += shrunk[i]! * shrunk[i]!;
      }
      entries.push({ dx, dy, shrunk, sa, saa });
    }
  }
  const isoMaps = ([0, 1, 2, 3, 4, 5, 6, 7] as Isometry[]).map((iso) => ({
    iso,
    map: forwardMap(iso, size),
  }));
  return { size, entries, isoMaps };
}

// Pools memoised per plane, size and stride, so repeated bestFitBlock calls
// (tests, the GPU model) do not rebuild them. Keyed on the plane object.
const poolCache = new WeakMap<Plane, Map<string, PoolForSize>>();

/** The memoised domain pool for blocks of `size` in `plane` at `stride`. */
export function poolFor(plane: Plane, size: number, stride: number): PoolForSize {
  let byKey = poolCache.get(plane);
  if (!byKey) {
    byKey = new Map();
    poolCache.set(plane, byKey);
  }
  const key = `${size}:${stride}`;
  let pool = byKey.get(key);
  if (!pool) {
    pool = buildPool(plane, size, stride);
    byKey.set(key, pool);
  }
  return pool;
}

/**
 * Best (domain, iso, sQ, oQ) for one range block. Same loop body and tie rule as
 * `encodePlane`: domains in index order, isometries 0..7, replace only on a
 * STRICTLY smaller error, so the first candidate at the minimum wins. Moments are
 * accumulated in the same order, so results are bit-identical.
 */
export function bestFitBlock(
  plane: Plane,
  rx: number,
  ry: number,
  size: number,
  params: EncodeParams,
  pool?: PoolForSize,
): Transform {
  const p = pool ?? poolFor(plane, size, strideAt(params, size));
  if (p.entries.length === 0) {
    throw new RangeError(`no domains fit: image ${plane.width}x${plane.height}, domain ${size * 2}`);
  }
  const n = size * size;
  const b = extractBlock(plane, rx, ry, size);
  let sb = 0, sbb = 0;
  for (let i = 0; i < n; i++) {
    sb += b[i]!;
    sbb += b[i]! * b[i]!;
  }

  let best: Transform | null = null;
  let bestError = Infinity;
  for (const dom of p.entries) {
    for (const { iso, map } of p.isoMaps) {
      let sab = 0;
      for (let i = 0; i < n; i++) sab += dom.shrunk[map[i]!]! * b[i]!;
      const m: Moments = { n, sa: dom.sa, sb, saa: dom.saa, sbb, sab };
      const r = fit(m, params.quant);
      if (r.error < bestError) {
        bestError = r.error;
        best = {
          rx,
          ry,
          size,
          dx: dom.dx,
          dy: dom.dy,
          iso,
          sQ: r.sQ,
          oQ: r.oQ,
          collageRms: Math.sqrt(Math.max(0, r.error) / n),
        };
      }
    }
  }
  return best!;
}

/** The four quadrants of a block, in Z-order (TL, TR, BL, BR). */
export function quadrants(
  rx: number,
  ry: number,
  size: number,
): { rx: number; ry: number; size: number }[] {
  const h = size / 2;
  return [
    { rx, ry, size: h },
    { rx: rx + h, ry, size: h },
    { rx, ry: ry + h, size: h },
    { rx: rx + h, ry: ry + h, size: h },
  ];
}

/** Input rules of `encodeQuadtree` (R1.8, R1.9); throws RangeError. The GPU encoder reuses it. */
export function validate(plane: Plane, params: QuadtreeParams): void {
  const { minRange, maxRange, splitThreshold } = params;
  if (minRange > maxRange) {
    throw new RangeError(`minRange ${minRange} must not exceed maxRange ${maxRange}`);
  }
  if (Number.isNaN(splitThreshold) || splitThreshold < 0) {
    throw new RangeError(`splitThreshold must be >= 0 or Infinity, got ${splitThreshold}`);
  }
  for (const s of levelSizes(params)) {
    const stride = strideAt(params, s);
    if (!Number.isInteger(stride) || stride < 1) {
      throw new RangeError(`domain stride ${stride} at block size ${s} must be a positive integer`);
    }
  }
  const { width, height } = plane;
  if (width % maxRange !== 0 || height % maxRange !== 0) {
    throw new RangeError(
      `image ${width}x${height} must have sides that are a multiple of maxRange ${maxRange}`,
    );
  }
  if (width < 2 * maxRange || height < 2 * maxRange) {
    throw new RangeError(
      `image ${width}x${height} must be at least 2 * maxRange = ${2 * maxRange} on each side`,
    );
  }
}

/** Encode one greyscale plane with adaptive blocks. Deterministic. */
export function encodeQuadtree(
  plane: Plane,
  params: QuadtreeParams = DEFAULT_QUADTREE_PARAMS,
): Encoding {
  validate(plane, params);
  const leaves: Transform[] = [];

  const encodeBlock = (rx: number, ry: number, size: number): void => {
    const t = bestFitBlock(plane, rx, ry, size, params);
    if (t.collageRms > params.splitThreshold && size > params.minRange) {
      for (const q of quadrants(rx, ry, size)) encodeBlock(q.rx, q.ry, q.size);
    } else {
      leaves.push(t);
    }
  };

  for (let cy = 0; cy < plane.height; cy += params.maxRange) {
    for (let cx = 0; cx < plane.width; cx += params.maxRange) {
      encodeBlock(cx, cy, params.maxRange);
    }
  }

  return {
    width: plane.width,
    height: plane.height,
    channels: 1,
    params,
    transforms: [leaves],
  };
}

/** Interleave the low bits of x and y (x in even bits): Z-order index. */
function morton(x: number, y: number): number {
  let m = 0;
  for (let bit = 0; bit < 8; bit++) {
    m |= ((x >> bit) & 1) << (2 * bit);
    m |= ((y >> bit) & 1) << (2 * bit + 1);
  }
  return m;
}

/**
 * True when leaves are in canonical order: cells of `maxRange` in raster order,
 * Z-order inside each cell. Leaves tile, so the keys must be strictly increasing.
 */
export function isCanonicalOrder(
  transforms: readonly Transform[],
  params: QuadtreeParams,
  width: number,
): boolean {
  const cell = params.maxRange;
  const cellsPerRow = Math.floor(width / cell);
  let prev = -1;
  for (const t of transforms) {
    const cx = Math.floor(t.rx / cell);
    const cy = Math.floor(t.ry / cell);
    const key = (cy * cellsPerRow + cx) * 4096 + morton(t.rx - cx * cell, t.ry - cy * cell);
    if (key <= prev) return false;
    prev = key;
  }
  return true;
}
