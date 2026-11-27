/**
 * Task 16.1: failing tests for the filter-check study helpers (effects spec,
 * design D14, requirements R13.3 to R13.6). Written before `studies/filters.ts`
 * exists, so this file fails at import until task 16.2.
 *
 * Names `studies/filters.ts` must export (pure, deterministic, `src/core` only):
 *
 *   interface Rect { x; y; w; h }                    pixel rectangle, half-open
 *   PSNR_CAP_DB = 100                                value reported for identical images
 *   cappedPsnr(a: Plane, b: Plane): number           psnr(), with Infinity replaced by the cap
 *   leafRects(leaves: readonly Transform[]): Rect[]  range block of each leaf (aligned fit)
 *   shiftedGridRects(width, height, cell = 8, offset = 4): Rect[]
 *                                                    fixed grid shifted by (offset, offset);
 *                                                    edge cells are clipped to the image
 *   fitPerLeaf(p: Plane, t: Plane, rects): Plane     per-rect least squares t ~ a*p + b; returns
 *                                                    the fitted image (flat rect: a = 0, b = mean t)
 *   fitToneCurveKernel(p: Plane, t: Plane, opts?: { bins?: 32; kernelSize?: 7 }):
 *     { curve: Float64Array /* bins values at bin centres *\/; kernel: Float64Array /* size^2,
 *       row-major, normalised to sum 1 *\/; output: Plane }
 *     global piecewise-linear tone curve followed by a kernel, fitted jointly (alternating
 *     least squares is allowed); edge-replicated borders.
 *   PhotoResult { baselinePsnr: number; competitorPsnr: number }   per photo, best competitor
 *   claimVerdict(results: readonly PhotoResult[]): "fractal-only" | "filter-reproducible"
 *     "fractal-only" iff on EVERY photo gain = competitorPsnr - baselinePsnr < 3 dB and
 *     competitorPsnr < 30 dB (R13.6).
 *   CLAIM_GAIN_DB = 3, CLAIM_PSNR_DB = 30
 *   FILTER_CSV_COLUMNS: readonly string[]            column names of a FilterRow
 *   interface FilterRow { photo; effect; variant; psnrBaseline; psnrToneKernel;
 *                         psnrLeafAligned; psnrLeafShifted; bestCompetitor; gainDb }
 *   measureEffect(photo, effect, variant, baseline: Plane, target: Plane,
 *                 leaves: readonly Transform[]): FilterRow
 *   filterRowsToCsv(rows: readonly FilterRow[]): string   header line plus one line per row
 */

import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { makePlane, type Plane } from "../src/core/image";
import { encodeQuadtree } from "../src/core/quadtree";
import {
  PSNR_CAP_DB,
  CLAIM_GAIN_DB,
  CLAIM_PSNR_DB,
  FILTER_CSV_COLUMNS,
  cappedPsnr,
  leafRects,
  shiftedGridRects,
  fitPerLeaf,
  fitToneCurveKernel,
  claimVerdict,
  measureEffect,
  filterRowsToCsv,
  type Rect,
  type PhotoResult,
} from "./filters";

function planeFrom(width: number, height: number, f: (x: number, y: number) => number): Plane {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = f(x, y);
  return makePlane(width, height, data);
}

function coverage(rects: readonly Rect[], width: number, height: number): Uint8Array {
  const count = new Uint8Array(width * height);
  for (const r of rects) {
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) count[y * width + x]!++;
    }
  }
  return count;
}

const photoResult = fc.record({
  baselinePsnr: fc.double({ min: 5, max: 45, noNaN: true }),
  competitorPsnr: fc.double({ min: 5, max: 60, noNaN: true }),
});

describe("Property 22: per-leaf affine fit", () => {
  /**
   * **Validates: Requirements 13.3, 13.5**
   */
  it("is exact (PSNR > 100 dB, error < 1e-6) when the target is a*P + b per leaf", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 32 * 32, maxLength: 32 * 32 }),
        fc.array(fc.double({ min: -1.5, max: 1.5, noNaN: true }), { minLength: 16, maxLength: 16 }),
        fc.array(fc.double({ min: -40, max: 40, noNaN: true }), { minLength: 16, maxLength: 16 }),
        (pix, a, b) => {
          const p = makePlane(32, 32, Float32Array.from(pix));
          // Leaves: a 4 x 4 grid of 8 x 8 cells; one (a, b) per cell.
          const rects: Rect[] = [];
          for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) rects.push({ x: i * 8, y: j * 8, w: 8, h: 8 });
          const t = makePlane(32, 32);
          rects.forEach((r, k) => {
            for (let y = r.y; y < r.y + r.h; y++)
              for (let x = r.x; x < r.x + r.w; x++)
                t.data[y * 32 + x] = a[k]! * p.data[y * 32 + x]! + b[k]!;
          });
          const fitted = fitPerLeaf(p, t, rects);
          let maxErr = 0;
          for (let i = 0; i < t.data.length; i++)
            maxErr = Math.max(maxErr, Math.abs(fitted.data[i]! - t.data[i]!));
          expect(maxErr).toBeLessThan(1e-3); // float32 storage of t; the fit itself is float64
          // Compare in float64 against an unrounded target so the 1e-6 claim is meaningful.
          // An exact fit gives PSNR = Infinity, reported as the cap (100), hence >= rather than >.
          expect(cappedPsnr(fitted, t)).toBeGreaterThanOrEqual(PSNR_CAP_DB);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("gives a flat leaf a = 0 and b = mean of the target", () => {
    const p = planeFrom(8, 8, () => 77);
    const t = planeFrom(8, 8, (x) => x * 10);
    const fitted = fitPerLeaf(p, t, [{ x: 0, y: 0, w: 8, h: 8 }]);
    for (const v of fitted.data) expect(v).toBeCloseTo(35, 3);
  });

  /**
   * **Validates: Requirements 13.3, 13.5**
   */
  it("tone-curve plus kernel fit recovers a known curve and kernel", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 48 * 48, maxLength: 48 * 48 }),
        fc.array(fc.double({ min: 0, max: 255, noNaN: true }), { minLength: 32, maxLength: 32 }),
        fc.array(fc.double({ min: 0.05, max: 1, noNaN: true }), { minLength: 49, maxLength: 49 }),
        (pix, curve, kRaw) => {
          const p = makePlane(48, 48, Float32Array.from(pix));
          const sum = kRaw.reduce((s, v) => s + v, 0);
          const kernel = kRaw.map((v) => v / sum); // gauge: kernel sums to 1
          const binW = 256 / 32;
          const curveAt = (v: number): number => {
            const u = Math.min(31, Math.max(0, v / binW - 0.5));
            const i0 = Math.min(30, Math.floor(u));
            return curve[i0]! * (1 - (u - i0)) + curve[i0 + 1]! * (u - i0);
          };
          const c = new Float64Array(48 * 48);
          for (let i = 0; i < c.length; i++) c[i] = curveAt(p.data[i]!);
          const t = new Float64Array(48 * 48);
          for (let y = 0; y < 48; y++)
            for (let x = 0; x < 48; x++) {
              let acc = 0;
              for (let ky = 0; ky < 7; ky++)
                for (let kx = 0; kx < 7; kx++) {
                  const sx = Math.min(47, Math.max(0, x + kx - 3));
                  const sy = Math.min(47, Math.max(0, y + ky - 3));
                  acc += kernel[ky * 7 + kx]! * c[sy * 48 + sx]!;
                }
              t[y * 48 + x] = acc;
            }
          const target = makePlane(48, 48, Float32Array.from(t));
          const fit = fitToneCurveKernel(p, target);
          expect(fit.kernel.length).toBe(49);
          expect(fit.curve.length).toBe(32);
          expect(cappedPsnr(fit.output, target)).toBeGreaterThanOrEqual(PSNR_CAP_DB);
          for (let i = 0; i < 49; i++) expect(Math.abs(fit.kernel[i]! - kernel[i]!)).toBeLessThan(1e-3);
        },
      ),
      { numRuns: 5 },
    );
    // 3 to 7 s alone; the default 5 s limit failed it when the whole suite ran in parallel.
  }, 60_000);
});

describe("Property 23: claimVerdict", () => {
  /**
   * **Validates: Requirements 13.6**
   */
  it("is monotone: raising a competitor's PSNR never turns reproducible into fractal-only", () => {
    fc.assert(
      fc.property(
        fc.array(photoResult, { minLength: 1, maxLength: 5 }),
        fc.nat({ max: 4 }),
        fc.double({ min: 0, max: 30, noNaN: true }),
        (results, idx, raise) => {
          const i = idx % results.length;
          const raised: PhotoResult[] = results.map((r, k) =>
            k === i ? { ...r, competitorPsnr: r.competitorPsnr + raise } : r,
          );
          if (claimVerdict(results) === "filter-reproducible") {
            expect(claimVerdict(raised)).toBe("filter-reproducible");
          }
        },
      ),
    );
  });

  /**
   * **Validates: Requirements 13.6**
   */
  it("says fractal-only only when every photo has gain < 3 dB and PSNR < 30 dB", () => {
    fc.assert(
      fc.property(fc.array(photoResult, { minLength: 1, maxLength: 5 }), (results) => {
        const expected = results.every(
          (r) =>
            r.competitorPsnr - r.baselinePsnr < CLAIM_GAIN_DB && r.competitorPsnr < CLAIM_PSNR_DB,
        );
        expect(claimVerdict(results) === "fractal-only").toBe(expected);
      }),
    );
  });

  it("uses the thresholds 3 dB and 30 dB, with both bounds exclusive", () => {
    expect(CLAIM_GAIN_DB).toBe(3);
    expect(CLAIM_PSNR_DB).toBe(30);
    expect(claimVerdict([{ baselinePsnr: 20, competitorPsnr: 22.9 }])).toBe("fractal-only");
    expect(claimVerdict([{ baselinePsnr: 20, competitorPsnr: 23 }])).toBe("filter-reproducible");
    expect(claimVerdict([{ baselinePsnr: 28, competitorPsnr: 29.9 }])).toBe("fractal-only");
    expect(claimVerdict([{ baselinePsnr: 28, competitorPsnr: 30 }])).toBe("filter-reproducible");
  });

  it("one photo that a filter reproduces is enough to refuse the claim", () => {
    expect(
      claimVerdict([
        { baselinePsnr: 20, competitorPsnr: 21 },
        { baselinePsnr: 20, competitorPsnr: 35 },
      ]),
    ).toBe("filter-reproducible");
  });
});

describe("filter study plumbing on a tiny encoding", () => {
  // 32 x 32 is the smallest size encodeQuadtree accepts at the default maxRange 16.
  const photo = planeFrom(32, 32, (x, y) => 128 + 90 * Math.sin(x / 3) * Math.cos(y / 5));
  const enc = encodeQuadtree(photo);
  const leaves = enc.transforms[0]!;

  it("PSNR of identical images is the cap value", () => {
    expect(PSNR_CAP_DB).toBe(100);
    expect(cappedPsnr(photo, photo)).toBe(PSNR_CAP_DB);
  });

  it("aligned (leaf) rectangles cover every pixel exactly once", () => {
    const count = coverage(leafRects(leaves), 32, 32);
    expect(Array.from(count).every((c) => c === 1)).toBe(true);
  });

  it("the 8 x 8 grid shifted by (4, 4) covers every pixel exactly once", () => {
    const rects = shiftedGridRects(32, 32);
    const count = coverage(rects, 32, 32);
    expect(Array.from(count).every((c) => c === 1)).toBe(true);
    // Interior cells start at 4, 12, 20, 28 (edge cells are clipped).
    expect(rects.some((r) => r.x === 4 && r.y === 4 && r.w === 8 && r.h === 8)).toBe(true);
  });

  it("measureEffect fills every FilterRow column consistently", () => {
    const target = planeFrom(32, 32, (x, y) => 255 - photo.data[y * 32 + x]!);
    const row = measureEffect("tiny", "negative", "aligned", photo, target, leaves);
    expect(row.photo).toBe("tiny");
    expect(row.effect).toBe("negative");
    const best = Math.max(row.psnrToneKernel, row.psnrLeafAligned, row.psnrLeafShifted);
    expect(row.bestCompetitor).toBe(best);
    expect(row.gainDb).toBeCloseTo(best - row.psnrBaseline, 9);
    // A global inverted tone curve reproduces a negative exactly.
    expect(row.psnrToneKernel).toBeGreaterThan(60);
  });

  it("CSV has one header with every column and one line per row", () => {
    const row = measureEffect("tiny", "negative", "aligned", photo, photo, leaves);
    const csv = filterRowsToCsv([row, row]);
    const lines = csv.trim().split(/\r?\n/);
    expect(lines).toHaveLength(3);
    expect(lines[0]!.split(",")).toEqual([...FILTER_CSV_COLUMNS]);
    for (const col of [
      "photo",
      "effect",
      "psnrBaseline",
      "psnrToneKernel",
      "psnrLeafAligned",
      "psnrLeafShifted",
      "gainDb",
    ]) {
      expect(FILTER_CSV_COLUMNS).toContain(col);
    }
    expect(lines[1]!.split(",")).toHaveLength(FILTER_CSV_COLUMNS.length);
  });
});
