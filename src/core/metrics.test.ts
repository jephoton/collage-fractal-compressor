import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { mse, psnr, rms, spearman, localVariance } from "./metrics";

describe("metrics", () => {
  it("mse is 0 for identical arrays", () => {
    const a = Float32Array.from([1, 2, 3, 4]);
    expect(mse(a, a.slice())).toBe(0);
  });

  it("mse computes the mean of squared differences", () => {
    const a = Float32Array.from([0, 0, 0, 0]);
    const b = Float32Array.from([2, 2, 2, 2]);
    expect(mse(a, b)).toBe(4); // each diff 2 -> 4
    expect(rms(a, b)).toBe(2);
  });

  it("psnr is Infinity for identical images and a fixed value otherwise", () => {
    const a = Float32Array.from([10, 20, 30, 40]);
    expect(psnr(a, a.slice())).toBe(Infinity);
    // MSE = 4 (from above), PSNR = 10 log10(255^2 / 4)
    const b = Float32Array.from([12, 22, 32, 42]);
    const expected = 10 * Math.log10((255 * 255) / 4);
    expect(psnr(a, b)).toBeCloseTo(expected, 6);
  });

  it("rejects mismatched or empty inputs", () => {
    expect(() => mse(Float32Array.from([1]), Float32Array.from([1, 2]))).toThrow(RangeError);
    expect(() => mse(new Float32Array(0), new Float32Array(0))).toThrow(RangeError);
  });
});

describe("spearman", () => {
  it("matches a hand-computed example with ties (R4.4)", () => {
    // a has a tie at the two 20s -> ranks [1, 2.5, 2.5, 4]; b -> ranks [1, 3, 2, 4].
    // Pearson of those ranks = 4.5 / sqrt(22.5) = 3 / sqrt(10) = 0.9486833...
    const a = [10, 20, 20, 40];
    const b = [1, 3, 2, 4];
    expect(spearman(a, b)).toBeCloseTo(3 / Math.sqrt(10), 10);
  });

  it("is 1 for a monotone-increasing relationship and -1 for monotone-decreasing", () => {
    const a = [1, 2, 3, 4, 5];
    expect(spearman(a, [2, 4, 6, 8, 10])).toBeCloseTo(1, 10); // any increasing map
    expect(spearman(a, [50, 40, 30, 20, 10])).toBeCloseTo(-1, 10);
  });

  it("is 0 when a series is constant (variance undefined -> reported 0)", () => {
    expect(spearman([1, 2, 3], [7, 7, 7])).toBe(0);
  });

  it("throws on length mismatch (R4.5)", () => {
    expect(() => spearman([1, 2], [1, 2, 3])).toThrow(RangeError);
    expect(() => spearman([], [])).toThrow(RangeError);
  });

  it("[P] lies in [-1, 1] for any two equal-length arrays (R4.2)", () => {
    const pair = fc
      .integer({ min: 1, max: 30 })
      .chain((n) =>
        fc.tuple(
          fc.array(fc.double({ min: -1e6, max: 1e6, noNaN: true }), {
            minLength: n,
            maxLength: n,
          }),
          fc.array(fc.double({ min: -1e6, max: 1e6, noNaN: true }), {
            minLength: n,
            maxLength: n,
          }),
        ),
      );
    fc.assert(
      fc.property(pair, ([a, b]) => {
        const r = spearman(a, b);
        expect(r).toBeGreaterThanOrEqual(-1);
        expect(r).toBeLessThanOrEqual(1);
      }),
    );
  });

  it("[P] equals 1 vs self and -1 vs reverse for distinct values (R4.3)", () => {
    // Strictly increasing, numerically distinct values. Spearman with self = 1
    // for any ordering, but "= -1 with the reverse" only holds when the series
    // is monotone (reversing a sorted series gives the opposite ranking; an
    // arbitrary permutation reversed does not). So the generator sorts first.
    const sortedDistinct = fc
      .uniqueArray(fc.integer({ min: -100_000, max: 100_000 }), { minLength: 2, maxLength: 40 })
      .map((xs) => xs.map((x) => x * 0.25).sort((p, q) => p - q));
    fc.assert(
      fc.property(sortedDistinct, (a) => {
        expect(spearman(a, a.slice())).toBeCloseTo(1, 10);
        expect(spearman(a, a.slice().reverse())).toBeCloseTo(-1, 10);
      }),
    );
  });
});

describe("localVariance", () => {
  it("computes population variance of a block", () => {
    // values [0, 2, 4, 6]: mean 3, squared devs 9+1+1+9 = 20, /4 = 5.
    expect(localVariance(Float32Array.from([0, 2, 4, 6]))).toBeCloseTo(5, 10);
  });

  it("is 0 for a constant block", () => {
    expect(localVariance(Float32Array.from([128, 128, 128, 128, 128]))).toBe(0);
  });

  it("throws on an empty block", () => {
    expect(() => localVariance(new Float32Array(0))).toThrow(RangeError);
  });

  it("[P] is >= 0 and == 0 exactly when all pixels are equal (R3.2)", () => {
    // Values are quarter-grey-levels in [0, 255] (the real image domain). This
    // keeps spacing well above float64 underflow, so "not all equal" implies a
    // strictly positive variance (denormal inputs like 5e-324 underflow to 0
    // and are not meaningful pixel values).
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1020 }), { minLength: 1, maxLength: 64 }),
        (ints) => {
          const xs = ints.map((x) => x * 0.25);
          const block = Float32Array.from(xs);
          const v = localVariance(block);
          expect(v).toBeGreaterThanOrEqual(0);
          const allEqual = xs.every((x) => x === xs[0]);
          if (allEqual) {
            expect(v).toBe(0);
          } else {
            expect(v).toBeGreaterThan(0);
          }
        },
      ),
    );
  });
});
