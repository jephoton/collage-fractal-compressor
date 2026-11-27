/**
 * Colour quality study (colour spec task 13.1, R10.3; method of decision 0008 D14).
 *
 * For each colour crop: box-downsample the RGBA by 2, split into Y, Cb, Cr (4:2:0), encode each
 * plane with the CPU quadtree (default parameters), decode each from mid-grey (12 iterations),
 * zoom 2 with the scale ladder through `colourWindow` (the same CPU reference the GPU colour path
 * is checked against), and compare with the original crop. Bicubic of each RGB channel is the
 * baseline. RGB PSNR is over the R, G and B samples; Y PSNR is over BT.601 luma of both images.
 *
 * A finding, not a gate. Node only; imports src/core and studies/lib.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { checkColourSize, colourWindow, rgbaToPlanes } from "../src/core/colour";
import { makePlane, rgbToYCbCr } from "../src/core/image";
import { psnr } from "../src/core/metrics";
import { encodeQuadtree } from "../src/core/quadtree";
import { decodeReal, toRealTransforms } from "../src/core/realdecode";
import { bicubicUpscale } from "./lib/bicubic";
import { toCsv } from "./lib/csv";

export const COLOUR_CSV_OUT = "studies/results/colour.csv";
export const COLOUR_PHOTOS = ["dresden-zwinger", "abergavenny", "apollo8-earthrise", "documerica-rowan"] as const;
export const COLOUR_CROP = 256;
const DECODE_START = 128;
const DECODE_ITERS = 12;

export const COLOUR_COLUMNS = [
  "photo",
  "size",
  "leaves_y",
  "leaves_cb",
  "leaves_cr",
  "psnr_rgb_ladder",
  "psnr_rgb_bicubic",
  "psnr_y_ladder",
  "psnr_y_bicubic",
] as const;

export interface ColourRow {
  photo: string;
  size: number;
  leavesY: number;
  leavesCb: number;
  leavesCr: number;
  psnrRgbLadder: number;
  psnrRgbBicubic: number;
  psnrYLadder: number;
  psnrYBicubic: number;
}

/** PSNR over the R, G and B samples of two RGBA images (alpha ignored). */
export function rgbPsnr(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length % 4 !== 0) throw new RangeError(`RGBA lengths differ or are not a multiple of 4: ${a.length}, ${b.length}`);
  const n = (a.length / 4) * 3;
  const x = new Float32Array(n);
  const y = new Float32Array(n);
  for (let i = 0, j = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++, j++) {
      x[j] = a[i + c]!;
      y[j] = b[i + c]!;
    }
  }
  return psnr(x, y);
}

function lumaOf(rgba: ArrayLike<number>): Float32Array {
  const out = new Float32Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y;
  return out;
}

/** PSNR of BT.601 luma of two RGBA images. */
export function lumaPsnr(a: ArrayLike<number>, b: ArrayLike<number>): number {
  return psnr(lumaOf(a), lumaOf(b));
}

/** 2 x 2 box average per RGB channel; alpha 255. */
export function downsampleRgba2x(rgba: ArrayLike<number>, width: number, height: number): Uint8ClampedArray {
  if (width % 2 !== 0 || height % 2 !== 0 || rgba.length !== width * height * 4) {
    throw new RangeError(`downsampleRgba2x needs an even size and matching data, got ${width}x${height}, length ${rgba.length}`);
  }
  const w = width / 2;
  const h = height / 2;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        const at = (dx: number, dy: number) => rgba[4 * ((2 * y + dy) * width + 2 * x + dx) + c]!;
        out[4 * (y * w + x) + c] = Math.round((at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1)) / 4);
      }
      out[4 * (y * w + x) + 3] = 255;
    }
  }
  return out;
}

/** Centre size x size crop of an RGBA image. */
export function cropRgba(rgba: ArrayLike<number>, width: number, height: number, size: number): Uint8ClampedArray {
  if (size > width || size > height) throw new RangeError(`crop ${size} is larger than the ${width}x${height} image`);
  const x0 = Math.floor((width - size) / 2);
  const y0 = Math.floor((height - size) / 2);
  const out = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      for (let c = 0; c < 4; c++) out[4 * (y * size + x) + c] = rgba[4 * ((y0 + y) * width + x0 + x) + c]!;
    }
  }
  return out;
}

/** Bicubic 2x of each RGB channel, back to RGBA. */
function bicubicRgba(rgba: Uint8ClampedArray, n: number): Uint8ClampedArray {
  const channels = [0, 1, 2].map((c) => {
    const p = makePlane(n, n, Float32Array.from({ length: n * n }, (_, i) => rgba[4 * i + c]!));
    return bicubicUpscale(p, 2);
  });
  const m = n * 2;
  const out = new Uint8ClampedArray(m * m * 4);
  for (let i = 0; i < m * m; i++) {
    for (let c = 0; c < 3; c++) out[4 * i + c] = Math.round(Math.min(255, Math.max(0, channels[c]!.data[i]!)));
    out[4 * i + 3] = 255;
  }
  return out;
}

/** One row: zoom 2 of the half-size image through the colour ladder, vs the original `crop` (size x size RGBA). */
export function colourStudyForPhoto(name: string, crop: Uint8ClampedArray, size: number): ColourRow {
  const small = size / 2;
  checkColourSize(small, small); // the encoded image must meet the colour size rule
  const planes = rgbaToPlanes(downsampleRgba2x(crop, size, size), small, small);
  const enc = { y: encodeQuadtree(planes.y), cb: encodeQuadtree(planes.cb), cr: encodeQuadtree(planes.cr) };
  const ts = { y: toRealTransforms(enc.y), cb: toRealTransforms(enc.cb), cr: toRealTransforms(enc.cr) };
  const decode = (k: "y" | "cb" | "cr") => {
    const { width, height } = enc[k];
    return decodeReal(width, height, ts[k], makePlane(width, height, new Float32Array(width * height).fill(DECODE_START)), 1, DECODE_ITERS);
  };
  const bases = { y: decode("y"), cb: decode("cb"), cr: decode("cr") };
  // Level 1, z64 = 128: output pixel i reads level-1 canvas pixel i, i.e. the whole 2x canvas.
  const zoomed = colourWindow({ bases, ts, view: { L: 1, ox: 0, oy: 0, outW: size, outH: size, z64: 128 } });
  const bic = bicubicRgba(downsampleRgba2x(crop, size, size), small);
  return {
    photo: name,
    size,
    leavesY: ts.y.length,
    leavesCb: ts.cb.length,
    leavesCr: ts.cr.length,
    psnrRgbLadder: rgbPsnr(crop, zoomed),
    psnrRgbBicubic: rgbPsnr(crop, bic),
    psnrYLadder: lumaPsnr(crop, zoomed),
    psnrYBicubic: lumaPsnr(crop, bic),
  };
}

export function colourRowsToCsv(rows: readonly ColourRow[]): string {
  return toCsv(
    COLOUR_COLUMNS,
    rows.map((r) => ({
      photo: r.photo,
      size: r.size,
      leaves_y: r.leavesY,
      leaves_cb: r.leavesCb,
      leaves_cr: r.leavesCr,
      psnr_rgb_ladder: r.psnrRgbLadder,
      psnr_rgb_bicubic: r.psnrRgbBicubic,
      psnr_y_ladder: r.psnrYLadder,
      psnr_y_bicubic: r.psnrYBicubic,
    })),
  );
}

export function writeColourCsv(rows: readonly ColourRow[], path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  const csv = colourRowsToCsv(rows);
  writeFileSync(path, csv);
  return csv;
}
