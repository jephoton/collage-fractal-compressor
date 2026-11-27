/**
 * Plumbing tests for the colour quality study (colour spec task 13.1, R10.3): RGB PSNR on tiny
 * images, the RGBA box downsample, the CSV schema and one tiny end-to-end row. No dependency on
 * test-images (synthetic RGBA only).
 */
import { describe, expect, it } from "vitest";
import { syntheticColour } from "../src/core/synthetic";
import {
  COLOUR_COLUMNS,
  colourRowsToCsv,
  colourStudyForPhoto,
  cropRgba,
  downsampleRgba2x,
  lumaPsnr,
  rgbPsnr,
} from "./colourstudy";

describe("rgbPsnr", () => {
  it("is Infinity for identical RGB and ignores alpha", () => {
    const a = Uint8ClampedArray.from([10, 20, 30, 255, 40, 50, 60, 255]);
    const b = Uint8ClampedArray.from([10, 20, 30, 0, 40, 50, 60, 7]);
    expect(rgbPsnr(a, b)).toBe(Infinity);
  });

  it("matches 10 log10(255^2 / MSE) over the R, G and B samples", () => {
    // One channel off by 3 in one of two pixels: MSE = 9 / 6 = 1.5
    const a = Uint8ClampedArray.from([10, 20, 30, 255, 40, 50, 60, 255]);
    const b = Uint8ClampedArray.from([13, 20, 30, 255, 40, 50, 60, 255]);
    expect(rgbPsnr(a, b)).toBeCloseTo(10 * Math.log10((255 * 255) / 1.5), 9);
  });

  it("throws RangeError for different lengths", () => {
    expect(() => rgbPsnr(new Uint8ClampedArray(8), new Uint8ClampedArray(4))).toThrow(RangeError);
  });
});

describe("lumaPsnr", () => {
  it("is Infinity for identical images and finite otherwise", () => {
    const a = syntheticColour(8, 8, 1);
    expect(lumaPsnr(a, a)).toBe(Infinity);
    expect(Number.isFinite(lumaPsnr(a, syntheticColour(8, 8, 2)))).toBe(true);
  });
});

describe("downsampleRgba2x and cropRgba", () => {
  it("averages each 2 x 2 block per channel and keeps alpha 255", () => {
    const rgba = Uint8ClampedArray.from([
      0, 0, 0, 255, 4, 8, 12, 255,
      8, 16, 24, 255, 12, 24, 36, 255,
    ]);
    const s = downsampleRgba2x(rgba, 2, 2);
    expect(Array.from(s)).toEqual([6, 12, 18, 255]);
  });

  it("cropRgba takes the centre square", () => {
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < 16; i++) rgba.set([i, i, i, 255], 4 * i);
    const c = cropRgba(rgba, 4, 4, 2);
    expect(Array.from(c).filter((_, i) => i % 4 === 0)).toEqual([5, 6, 9, 10]);
  });

  it("rejects odd sizes and crops larger than the image", () => {
    expect(() => downsampleRgba2x(new Uint8ClampedArray(3 * 2 * 4), 3, 2)).toThrow(RangeError);
    expect(() => cropRgba(new Uint8ClampedArray(4 * 4 * 4), 4, 4, 8)).toThrow(RangeError);
  });
});

describe("colourStudyForPhoto", () => {
  // 128 crop -> 64 encoded image -> 32 chroma planes, the smallest the colour size rule allows.
  const rgba = syntheticColour(128, 128, 3);
  const row = colourStudyForPhoto("tiny", rgba, 128);

  it("fills every column with finite PSNRs and leaf counts for the three planes", () => {
    expect(row.photo).toBe("tiny");
    expect(row.size).toBe(128);
    for (const k of ["psnrRgbLadder", "psnrRgbBicubic", "psnrYLadder", "psnrYBicubic"] as const) {
      expect(Number.isFinite(row[k]), k).toBe(true);
      expect(row[k], k).toBeGreaterThan(10);
    }
    for (const k of ["leavesY", "leavesCb", "leavesCr"] as const) expect(row[k], k).toBeGreaterThan(0);
  });

  it("CSV has one header with every column and one line per row", () => {
    const csv = colourRowsToCsv([row, row]);
    const lines = csv.trim().split(/\r?\n/);
    expect(lines).toHaveLength(3);
    expect(lines[0]!.split(",")).toEqual([...COLOUR_COLUMNS]);
    expect(lines[1]!.split(",")).toHaveLength(COLOUR_COLUMNS.length);
  });

  it("throws RangeError for a size that breaks the colour size rule (encoded image below 64)", () => {
    expect(() => colourStudyForPhoto("bad", syntheticColour(64, 64, 1), 64)).toThrow(RangeError);
  });
});
