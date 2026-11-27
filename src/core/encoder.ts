/**
 * CPU reference encoder and the shared data model (core-codec spec, R5;
 * brief §4, §6.2). This is the specification the GPU encoder is tested against.
 *
 * Greyscale, fixed 8x8 range blocks for this spec. Adaptive quadtree splitting
 * and colour arrive in the colour-quadtree spec; the types already carry the
 * fields those specs need.
 */

import type { Plane } from "./image";
import { downsample2x, makePlane } from "./image";
import { forwardMap, type Isometry } from "./isometry";
import { fit, DEFAULT_QUANT, type QuantParams, type Moments } from "./fit";

export type { Isometry } from "./isometry";

/** One range block's transform (brief §6.2). Encoded s/o are integer codes. */
export interface Transform {
  readonly rx: number;
  readonly ry: number;
  readonly size: number; // range block size (pixels, original scale)
  readonly dx: number;
  readonly dy: number; // domain origin (size = 2*size)
  readonly iso: Isometry;
  readonly sQ: number;
  readonly oQ: number;
  readonly collageRms: number; // per-block RMS collage error (for confidence)
}

export interface EncodeParams {
  readonly minRange: 4 | 8;
  readonly maxRange: 8 | 16;
  readonly domainStride: number;
  readonly quant: QuantParams;
  /** Quadtree split threshold (collage RMS, grey levels). Fixed-size encoders ignore it. */
  readonly splitThreshold?: number;
}

export interface Encoding {
  readonly width: number;
  readonly height: number;
  readonly channels: 1 | 3;
  readonly params: EncodeParams;
  /** One array of transforms per channel. */
  readonly transforms: Transform[][];
}

export const DEFAULT_ENCODE_PARAMS: EncodeParams = {
  minRange: 8,
  maxRange: 8,
  domainStride: 8,
  quant: DEFAULT_QUANT,
};

/** Extract an n x n block from a plane at (ox, oy) into a new array. */
function extractBlock(plane: Plane, ox: number, oy: number, n: number): Float32Array {
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const row = (oy + y) * plane.width + ox;
    for (let x = 0; x < n; x++) out[y * n + x] = plane.data[row + x]!;
  }
  return out;
}

interface DomainEntry {
  readonly dx: number;
  readonly dy: number;
  /** The domain shrunk 2x to range size, row-major. */
  readonly shrunk: Float32Array;
}

/** Enumerate the domain pool: 16x16 (2*range) blocks at `stride`, shrunk 2x. */
function buildDomainPool(plane: Plane, rangeSize: number, stride: number): DomainEntry[] {
  const domSize = rangeSize * 2;
  const pool: DomainEntry[] = [];
  // Raster order (dy outer, dx inner) defines the domain index used for ties.
  for (let dy = 0; dy + domSize <= plane.height; dy += stride) {
    for (let dx = 0; dx + domSize <= plane.width; dx += stride) {
      const big = makePlane(domSize, domSize, extractBlock(plane, dx, dy, domSize));
      pool.push({ dx, dy, shrunk: downsample2x(big).data });
    }
  }
  return pool;
}

/**
 * Encode a single greyscale plane with fixed `rangeSize` range blocks.
 *
 * For each range block, search every (domain, isometry) pair for the lowest
 * fit error. Ties are broken by taking the lower (domain index, iso): we scan
 * domains in index order and isometries 0..7, and only replace the current best
 * on a STRICTLY smaller error, so the first candidate at the minimum wins.
 */
export function encodePlane(
  plane: Plane,
  rangeSize: number,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
): Transform[] {
  const { width, height } = plane;
  if (width % rangeSize !== 0 || height % rangeSize !== 0) {
    throw new RangeError(`image ${width}x${height} is not a multiple of range size ${rangeSize}`);
  }
  const pool = buildDomainPool(plane, rangeSize, params.domainStride);
  if (pool.length === 0) {
    throw new RangeError(`no domains fit: image ${width}x${height}, domain ${rangeSize * 2}`);
  }

  // Precompute the 8 isometry maps once (they depend only on rangeSize).
  const isoMaps = ([0, 1, 2, 3, 4, 5, 6, 7] as Isometry[]).map((iso) => ({
    iso,
    map: forwardMap(iso, rangeSize),
  }));

  const transforms: Transform[] = [];
  const n = rangeSize * rangeSize;

  for (let ry = 0; ry < height; ry += rangeSize) {
    for (let rx = 0; rx < width; rx += rangeSize) {
      const b = extractBlock(plane, rx, ry, rangeSize);
      // Range moments Sb, Sbb depend only on b.
      let sb = 0, sbb = 0;
      for (let i = 0; i < n; i++) {
        sb += b[i]!;
        sbb += b[i]! * b[i]!;
      }

      let best: Transform | null = null;
      let bestError = Infinity;

      for (let di = 0; di < pool.length; di++) {
        const dom = pool[di]!;
        // Sa, Saa depend only on the domain (iso only permutes, so sums are invariant).
        let sa = 0, saa = 0;
        for (let i = 0; i < n; i++) {
          sa += dom.shrunk[i]!;
          saa += dom.shrunk[i]! * dom.shrunk[i]!;
        }
        for (const { iso, map } of isoMaps) {
          // Only Sab depends on the pairing + isometry.
          let sab = 0;
          for (let i = 0; i < n; i++) sab += dom.shrunk[map[i]!]! * b[i]!;
          const m: Moments = { n, sa, sb, saa, sbb, sab };
          const r = fit(m, params.quant);
          if (r.error < bestError) {
            bestError = r.error;
            best = {
              rx,
              ry,
              size: rangeSize,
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

      // best is non-null: pool is non-empty and every fit yields a finite error.
      transforms.push(best!);
    }
  }
  return transforms;
}

/** Encode a greyscale image into an Encoding (single channel). */
export function encodeGrey(
  plane: Plane,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
): Encoding {
  const rangeSize = params.minRange;
  const transforms = encodePlane(plane, rangeSize, params);
  return {
    width: plane.width,
    height: plane.height,
    channels: 1,
    params,
    transforms: [transforms],
  };
}

/** Aggregate RMS collage error over a plane's transforms (for confidence). */
export function meanCollageRms(transforms: Transform[]): number {
  if (transforms.length === 0) return 0;
  const sumSq = transforms.reduce((acc, t) => acc + t.collageRms * t.collageRms, 0);
  return Math.sqrt(sumSq / transforms.length);
}
