import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { planesToRgba, rgbaToPlanes } from "./colour";
import { makePlane, type Plane } from "./image";
import { iterateColour, iterateGrey } from "./iterate";
import { decodeReal, toRealTransforms, type RealTransform } from "./realdecode";
import { mulberry32, syntheticColour, syntheticEncoding } from "./synthetic";

// product-ui task 2.1 (R5.2, R5.6; design D6): the "How it works" iterates.

const seedArb = fc.integer({ min: 0, max: 0x7fffffff });

function realTs(w: number, h: number, seed: number): RealTransform[] {
  const rnd = mulberry32(seed ^ 0x5bd1e995);
  return toRealTransforms(syntheticEncoding(w, h, seed, { forceMixed: true })).map((t) => ({ ...t, s: (rnd() * 2 - 1) * 0.9, o: rnd() * 128 }));
}

function randomPlane(w: number, h: number, seed: number): Plane {
  const rnd = mulberry32(seed);
  return makePlane(w, h, Float32Array.from({ length: w * h }, () => Math.fround(rnd() * 255)));
}

describe("iterateGrey", () => {
  // Feature: product-ui, Property 5: drawer iterates are the reference decode (grey)
  // **Validates: Requirements 5.2, 5.6**
  it("[P] Property 5 (grey): n + 1 iterates, iterate 0 is the start, iterate k equals decodeReal after k", () => {
    fc.assert(
      fc.property(fc.constantFrom(16, 32, 48), fc.constantFrom(16, 32), seedArb, fc.integer({ min: 0, max: 16 }), (w, h, seed, n) => {
        const ts = realTs(w, h, seed);
        const start = randomPlane(w, h, seed + 1);
        const its = iterateGrey(w, h, ts, start, n);
        expect(its).toHaveLength(n + 1);
        expect(Array.from(its[0]!.data)).toEqual(Array.from(start.data));
        for (const k of [0, Math.floor(n / 2), n]) {
          expect(Array.from(its[k]!.data)).toEqual(Array.from(decodeReal(w, h, ts, start, 1, k).data));
        }
      }),
      { numRuns: 25 },
    );
  });

  it("throws RangeError for a start of the wrong size or a negative n", () => {
    const ts = realTs(16, 16, 1);
    expect(() => iterateGrey(16, 16, ts, randomPlane(32, 16, 1), 2)).toThrow(RangeError);
    expect(() => iterateGrey(16, 16, ts, randomPlane(16, 16, 1), -1)).toThrow(RangeError);
  });
});

describe("iterateColour", () => {
  // Feature: product-ui, Property 5: drawer iterates are the reference decode (colour)
  // **Validates: Requirements 5.2, 5.6**
  it("[P] Property 5 (colour): RGBA iterates equal planesToRgba of decodeReal per plane", () => {
    fc.assert(
      fc.property(fc.constantFrom(32, 64), seedArb, fc.integer({ min: 0, max: 8 }), (n, seed, iters) => {
        const ts = { y: realTs(n, n, seed), cb: realTs(n / 2, n / 2, seed + 1), cr: realTs(n / 2, n / 2, seed + 2) };
        const start = rgbaToPlanes(syntheticColour(n, n, seed + 3), n, n);
        const its = iterateColour(ts, start, iters);
        expect(its).toHaveLength(iters + 1);
        expect(Array.from(its[0]!)).toEqual(Array.from(planesToRgba(start)));
        const k = iters;
        const ref = planesToRgba({
          y: decodeReal(n, n, ts.y, start.y, 1, k),
          cb: decodeReal(n / 2, n / 2, ts.cb, start.cb, 1, k),
          cr: decodeReal(n / 2, n / 2, ts.cr, start.cr, 1, k),
        });
        expect(Array.from(its[k]!)).toEqual(Array.from(ref));
      }),
      { numRuns: 15 },
    );
  });
});
