/**
 * Adaptive-blocks quality study (spec adaptive-blocks, task 3; R4, R14.6;
 * decision 0008). Pure pipeline, no filesystem writes except through
 * `writeAdaptiveCsv`. The CLI is `studies/adaptive-run.ts` (`pnpm study:adaptive`).
 *
 * Per photo (greyscale 256x256 centre crop):
 *   zoom 1: encode, decodeReal from mid-grey (12 iterations), PSNR vs the crop.
 *   zoom 2: box-downsample the crop to 128x128, encode, decode at zoom 2, PSNR
 *           vs the 256 crop (the original). Zoom 2 invents detail; bicubic
 *           enlargement of the same 128 image is reported next to it (R4.5).
 *
 * Variants: fixed 8x8, quadtree at several thresholds (default level strides
 * 16/8/4, and a coarser level-4 stride of 8, Q1), quadtree + overlap at chosen
 * candidates (named photos only), bicubic at zoom 2.
 *
 * Quadtree fits are independent per block (design D1), so a per-plane cache of
 * `bestFitBlock` results is shared across thresholds. The cache stores the time
 * each fit took, and a variant's "encode seconds" is the sum over the fits it
 * needs (parent blocks that get split included), i.e. the cost of encoding that
 * variant alone, excluding domain-pool construction. Overlap rows are timed
 * directly (wall clock of `encodeOverlapped`).
 *
 * Node script only (studies/); imports only from src/core and studies/lib.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { downsample2x, makePlane, type Plane } from "../src/core/image";
import { encodeGrey, DEFAULT_ENCODE_PARAMS, type Encoding, type Transform } from "../src/core/encoder";
import {
  bestFitBlock,
  poolFor,
  quadrants,
  strideAt,
  DEFAULT_QUADTREE_PARAMS,
  type QuadtreeParams,
} from "../src/core/quadtree";
import { encodeOverlapped, decodeOverlapped } from "../src/core/overlap";
import { decodeReal, toRealTransforms } from "../src/core/realdecode";
import { psnr } from "../src/core/metrics";
import { bicubicUpscale } from "./lib/bicubic";
import { toCsv, type CsvRow } from "./lib/csv";

export const STUDY_CROP = 256;
export const DECODE_START = 128;
export const DECODE_ITERS = 12;
export const THRESHOLDS = [2, 3, 4, 6, 8, 12] as const;

/** R14.1 photos (always) and extra study photos (up to five). */
export const NAMED_PHOTOS = ["tetons-snake-river", "dresden-zwinger", "hine-scout-troop"] as const;
export const EXTRA_PHOTOS = [
  "abergavenny",
  "migrant-mother",
  "mulberry-street",
  "battle-mountain",
  "glacier-leaves",
] as const;

export const CSV_OUT = "studies/results/adaptive.csv";
export const ADAPTIVE_COLUMNS = [
  "photo",
  "variant",
  "threshold",
  "stride",
  "leaves_16",
  "leaves_8",
  "leaves_4",
  "leaves_total",
  "leaves_total_z2",
  "psnr_z1",
  "psnr_z2",
  "encode_s_z1",
  "encode_s_z2",
] as const;

/** Greyscale square centre crop; null when the plane is smaller than `size`. */
export function centreCrop(plane: Plane, size: number): Plane | null {
  if (plane.width < size || plane.height < size) return null;
  const ox = Math.floor((plane.width - size) / 2);
  const oy = Math.floor((plane.height - size) / 2);
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const row = (oy + y) * plane.width + ox;
    out.set(plane.data.subarray(row, row + size), y * size);
  }
  return makePlane(size, size, out);
}

/** Leaves per block size (16, 8, 4) of one transform list. */
export function leafCounts(ts: readonly Transform[]): { 16: number; 8: number; 4: number; total: number } {
  const c = { 16: 0, 8: 0, 4: 0, total: ts.length };
  for (const t of ts) if (t.size === 16 || t.size === 8 || t.size === 4) c[t.size]++;
  return c;
}

/** Per-plane cache of block fits, with the milliseconds each fit took. */
export type FitCache = Map<string, { t: Transform; ms: number }>;

/** Domain stride per block size; the default is `strideAt` (16/8/4 at stride 8). */
export type StrideRule = (size: number) => number;

export interface CachedEncode {
  readonly encoding: Encoding;
  /** Sum of fit times of every block fit this encode needs, in seconds. */
  readonly seconds: number;
}

/**
 * Quadtree encode with the same recursion and split rule as `encodeQuadtree`
 * (D2), but with a per-size stride rule and cached block fits. With the default
 * stride rule the result equals `encodeQuadtree` (tested).
 */
export function encodeQuadtreeCached(
  plane: Plane,
  params: QuadtreeParams,
  cache: FitCache,
  strideFor: StrideRule = (s) => strideAt(params, s),
): CachedEncode {
  const leaves: Transform[] = [];
  let ms = 0;
  const fit = (rx: number, ry: number, size: number): Transform => {
    const stride = strideFor(size);
    const key = `${size}:${stride}:${rx}:${ry}`;
    let hit = cache.get(key);
    if (!hit) {
      const pool = poolFor(plane, size, stride);
      const t0 = performance.now();
      const t = bestFitBlock(plane, rx, ry, size, params, pool);
      hit = { t, ms: performance.now() - t0 };
      cache.set(key, hit);
    }
    ms += hit.ms;
    return hit.t;
  };
  const block = (rx: number, ry: number, size: number): void => {
    const t = fit(rx, ry, size);
    if (t.collageRms > params.splitThreshold && size > params.minRange) {
      for (const q of quadrants(rx, ry, size)) block(q.rx, q.ry, q.size);
    } else {
      leaves.push(t);
    }
  };
  for (let cy = 0; cy < plane.height; cy += params.maxRange) {
    for (let cx = 0; cx < plane.width; cx += params.maxRange) block(cx, cy, params.maxRange);
  }
  return {
    encoding: { width: plane.width, height: plane.height, channels: 1, params, transforms: [leaves] },
    seconds: ms / 1000,
  };
}

/** Decode an encoding from mid-grey at zoom k and return the PSNR against `reference`. */
export function decodedPsnr(enc: Encoding, k: number, reference: Plane): number {
  const start = makePlane(enc.width, enc.height, new Float32Array(enc.width * enc.height).fill(DECODE_START));
  const out = decodeReal(enc.width, enc.height, toRealTransforms(enc), start, k, DECODE_ITERS);
  return psnr(reference.data, out.data);
}

export interface AdaptiveRow {
  photo: string;
  variant: string;
  threshold: number | "";
  stride: string;
  leaves: { 16: number; 8: number; 4: number; total: number } | null;
  leavesTotalZ2: number | "";
  psnrZ1: number | "";
  psnrZ2: number | "";
  encodeSZ1: number | "";
  encodeSZ2: number | "";
}

const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;
const r3 = (v: number): number => Math.round(v * 1e3) / 1e3;

export function rowToCsv(r: AdaptiveRow): CsvRow {
  return {
    photo: r.photo,
    variant: r.variant,
    threshold: r.threshold,
    stride: r.stride,
    leaves_16: r.leaves?.[16] ?? "",
    leaves_8: r.leaves?.[8] ?? "",
    leaves_4: r.leaves?.[4] ?? "",
    leaves_total: r.leaves?.total ?? "",
    leaves_total_z2: r.leavesTotalZ2,
    psnr_z1: r.psnrZ1 === "" ? "" : r4(r.psnrZ1),
    psnr_z2: r.psnrZ2 === "" ? "" : r4(r.psnrZ2),
    encode_s_z1: r.encodeSZ1 === "" ? "" : r3(r.encodeSZ1),
    encode_s_z2: r.encodeSZ2 === "" ? "" : r3(r.encodeSZ2),
  };
}

export function adaptiveRowsToCsv(rows: readonly AdaptiveRow[]): string {
  return toCsv(ADAPTIVE_COLUMNS, rows.map(rowToCsv));
}

export function writeAdaptiveCsv(rows: readonly AdaptiveRow[], path: string): string {
  const csv = adaptiveRowsToCsv(rows);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, csv, "utf8");
  return csv;
}

function strideLabel(params: QuadtreeParams, strideFor: StrideRule): string {
  return params.maxRange === 16
    ? [16, 8, 4].map((s) => strideFor(s)).join("/")
    : String(strideFor(8));
}

/** Level-4 domain stride of 8 (Q1); levels 16 and 8 keep the default rule. */
export const level4Stride8 = (params: QuadtreeParams): StrideRule => (s) =>
  s === 4 ? 8 : strideAt(params, s);

const isOverlapPhoto = (name: string): boolean => (NAMED_PHOTOS as readonly string[]).includes(name);

export interface StudyOptions {
  readonly thresholds?: readonly number[];
  /** Picks the thresholds that also get overlap rows, given the quadtree rows so far. */
  readonly overlapThresholds?: (rows: readonly AdaptiveRow[]) => number[];
  readonly log?: (msg: string) => void;
}

/** Suggest the knee of a PSNR-vs-leaf-count curve (see `kneeIndex`). */
export function kneeIndex(leaves: readonly number[], psnrs: readonly number[]): number {
  if (leaves.length !== psnrs.length || leaves.length === 0) throw new RangeError("need equal, non-empty arrays");
  const lo = Math.min(...leaves), hi = Math.max(...leaves);
  const plo = Math.min(...psnrs), phi = Math.max(...psnrs);
  if (hi === lo || phi === plo) return 0;
  let best = 0, bestD = -Infinity;
  for (let i = 0; i < leaves.length; i++) {
    // After min-max normalisation the chord of the curve is y = x; the knee is
    // the point furthest above it.
    const d = (psnrs[i]! - plo) / (phi - plo) - (leaves[i]! - lo) / (hi - lo);
    if (d > bestD) { bestD = d; best = i; }
  }
  return best;
}

/** Mean total leaves and mean zoom-1 PSNR per threshold across photos, default strides. */
export function meanCurve(
  rows: readonly AdaptiveRow[],
  variant = "quadtree",
): { threshold: number; leaves: number; psnrZ1: number; psnrZ2: number }[] {
  const by = new Map<number, AdaptiveRow[]>();
  for (const r of rows) if (r.variant === variant && r.threshold !== "") {
    const l = by.get(r.threshold) ?? [];
    l.push(r);
    by.set(r.threshold, l);
  }
  const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
  return [...by.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([threshold, rs]) => ({
      threshold,
      leaves: mean(rs.map((r) => r.leaves!.total)),
      psnrZ1: mean(rs.map((r) => r.psnrZ1 as number)),
      psnrZ2: mean(rs.map((r) => r.psnrZ2 as number)),
    }));
}

export function runAdaptiveStudy(
  photos: readonly { name: string; crop: Plane }[],
  opts: StudyOptions = {},
): AdaptiveRow[] {
  const thresholds = opts.thresholds ?? THRESHOLDS;
  const log = opts.log ?? (() => {});
  const rows: AdaptiveRow[] = [];
  const caches = new Map<string, { z1: FitCache; z2: FitCache; small: Plane }>();

  for (const { name, crop } of photos) {
    const small = downsample2x(crop);
    const cache = { z1: new Map() as FitCache, z2: new Map() as FitCache, small };
    caches.set(name, cache);
    log(`${name}: fixed 8x8`);

    // Fixed 8x8 baseline.
    {
      let t0 = performance.now();
      const e1 = encodeGrey(crop, DEFAULT_ENCODE_PARAMS);
      const s1 = (performance.now() - t0) / 1000;
      t0 = performance.now();
      const e2 = encodeGrey(small, DEFAULT_ENCODE_PARAMS);
      const s2 = (performance.now() - t0) / 1000;
      rows.push({
        photo: name, variant: "fixed-8x8", threshold: "", stride: String(DEFAULT_ENCODE_PARAMS.domainStride),
        leaves: leafCounts(e1.transforms[0]!), leavesTotalZ2: e2.transforms[0]!.length,
        psnrZ1: decodedPsnr(e1, 1, crop), psnrZ2: decodedPsnr(e2, 2, crop),
        encodeSZ1: s1, encodeSZ2: s2,
      });
    }

    // Bicubic enlargement of the 128 image (zoom 2 only).
    rows.push({
      photo: name, variant: "bicubic", threshold: "", stride: "", leaves: null, leavesTotalZ2: "",
      psnrZ1: "", psnrZ2: psnr(crop.data, bicubicUpscale(small, 2).data), encodeSZ1: "", encodeSZ2: "",
    });

    for (const [variant, rule] of [
      ["quadtree", (p: QuadtreeParams): StrideRule => (s) => strideAt(p, s)],
      ["quadtree-l4s8", level4Stride8],
    ] as const) {
      for (const th of thresholds) {
        const params: QuadtreeParams = { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: th };
        const strideFor = rule(params);
        log(`${name}: ${variant} threshold ${th}`);
        const a = encodeQuadtreeCached(crop, params, cache.z1, strideFor);
        const b = encodeQuadtreeCached(small, params, cache.z2, strideFor);
        rows.push({
          photo: name, variant, threshold: th, stride: strideLabel(params, strideFor),
          leaves: leafCounts(a.encoding.transforms[0]!), leavesTotalZ2: b.encoding.transforms[0]!.length,
          psnrZ1: decodedPsnr(a.encoding, 1, crop), psnrZ2: decodedPsnr(b.encoding, 2, crop),
          encodeSZ1: a.seconds, encodeSZ2: b.seconds,
        });
      }
    }
  }

  const overlapTh = opts.overlapThresholds ? opts.overlapThresholds(rows) : [];
  for (const { name, crop } of photos) {
    if (!isOverlapPhoto(name)) continue;
    const small = caches.get(name)!.small;
    for (const th of overlapTh) {
      const params: QuadtreeParams = { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: th };
      log(`${name}: quadtree+overlap threshold ${th}`);
      let t0 = performance.now();
      const o1 = encodeOverlapped(crop, params);
      const s1 = (performance.now() - t0) / 1000;
      t0 = performance.now();
      const o2 = encodeOverlapped(small, params);
      const s2 = (performance.now() - t0) / 1000;
      const sum = { 16: 0, 8: 0, 4: 0, total: 0 };
      for (const g of o1.grids) {
        const c = leafCounts(g.transforms[0]!);
        sum[16] += c[16]; sum[8] += c[8]; sum[4] += c[4]; sum.total += c.total;
      }
      const z2 = o2.grids.reduce((n, g) => n + g.transforms[0]!.length, 0);
      rows.push({
        photo: name, variant: "quadtree+overlap", threshold: th, stride: strideLabel(params, (s) => strideAt(params, s)),
        leaves: sum, leavesTotalZ2: z2,
        psnrZ1: psnr(crop.data, decodeOverlapped(o1, 1, DECODE_ITERS).data),
        psnrZ2: psnr(crop.data, decodeOverlapped(o2, 2, DECODE_ITERS).data),
        encodeSZ1: s1, encodeSZ2: s2,
      });
    }
  }
  return rows;
}
