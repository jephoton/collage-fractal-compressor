/**
 * Ladder quality study (effects spec, task 15.1; R9.2, R12.6, R15.3; feeds decision 0009).
 *
 * Per photo (greyscale 256x256 centre crop) and K in {2, 4, 8}: box-downsample the crop by K
 * (decision 0008 D14, the original is the photo), encode with the default quadtree, then
 * compare at scale K, against each other and against the original crop:
 *   ladder    ladderView at level log2(K) over the zoom-1 decode (12 iterations from mid-grey)
 *   iterated  decodeReal at zoom K (12 iterations from mid-grey)
 *   bicubic   bicubic enlargement of the downsampled photo
 * The finding is informational, not a gate. Node only; imports src/core and studies/lib.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { downsample2x, makePlane, type Plane } from "../src/core/image";
import { encodeQuadtree } from "../src/core/quadtree";
import { ladderView } from "../src/core/ladder";
import { decodeReal, toRealTransforms } from "../src/core/realdecode";
import { psnr } from "../src/core/metrics";
import { bicubicUpscale } from "./lib/bicubic";
import { toCsv } from "./lib/csv";

export const LADDER_KS = [2, 4, 8] as const;
export const LADDER_CSV_OUT = "studies/results/ladder.csv";
const DECODE_START = 128;
const DECODE_ITERS = 12;

export const LADDER_COLUMNS = [
  "photo",
  "K",
  "small_size",
  "leaves",
  "psnr_ladder_vs_iter",
  "psnr_ladder_vs_orig",
  "psnr_iter_vs_orig",
  "psnr_bicubic_vs_orig",
] as const;

export interface LadderRow {
  photo: string;
  K: number;
  smallSize: number;
  leaves: number;
  psnrLadderVsIter: number;
  psnrLadderVsOrig: number;
  psnrIterVsOrig: number;
  psnrBicubicVsOrig: number;
}

/** Box downsample by a power-of-two factor k (repeated 2x averaging). */
export function downsampleBy(plane: Plane, k: number): Plane {
  if (!Number.isInteger(k) || k < 1 || (k & (k - 1)) !== 0) {
    throw new RangeError(`downsample factor must be a power of two, got ${k}`);
  }
  let p = plane;
  for (let f = k; f > 1; f >>= 1) p = downsample2x(p);
  return p;
}

export function ladderStudyForPhoto(
  name: string,
  crop: Plane,
  ks: readonly number[] = LADDER_KS,
): LadderRow[] {
  return ks.map((K) => {
    const small = downsampleBy(crop, K);
    const enc = encodeQuadtree(small);
    const ts = toRealTransforms(enc);
    const { width, height } = enc;
    const start = makePlane(width, height, new Float32Array(width * height).fill(DECODE_START));
    const base = decodeReal(width, height, ts, start, 1, DECODE_ITERS);
    const L = Math.log2(K);
    // z64 = 64 K makes output pixel i read canvas pixel i (design D10): the whole canvas.
    const ladder = ladderView(base, ts, width, height, { L, ox: 0, oy: 0, outW: width * K, outH: height * K, z64: 64 * K });
    const iter = decodeReal(width, height, ts, start, K, DECODE_ITERS);
    const bic = bicubicUpscale(small, K);
    return {
      photo: name,
      K,
      smallSize: width,
      leaves: enc.transforms[0]!.length,
      psnrLadderVsIter: psnr(iter.data, ladder.data),
      psnrLadderVsOrig: psnr(crop.data, ladder.data),
      psnrIterVsOrig: psnr(crop.data, iter.data),
      psnrBicubicVsOrig: psnr(crop.data, bic.data),
    };
  });
}

const r4 = (v: number): number => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : v);

export function ladderRowsToCsv(rows: readonly LadderRow[]): string {
  return toCsv(
    LADDER_COLUMNS,
    rows.map((r) => ({
      photo: r.photo,
      K: r.K,
      small_size: r.smallSize,
      leaves: r.leaves,
      psnr_ladder_vs_iter: r4(r.psnrLadderVsIter),
      psnr_ladder_vs_orig: r4(r.psnrLadderVsOrig),
      psnr_iter_vs_orig: r4(r.psnrIterVsOrig),
      psnr_bicubic_vs_orig: r4(r.psnrBicubicVsOrig),
    })),
  );
}

export function writeLadderCsv(rows: readonly LadderRow[], path: string): string {
  const csv = ladderRowsToCsv(rows);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, csv, "utf8");
  return csv;
}
