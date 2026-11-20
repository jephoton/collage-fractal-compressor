import { describe, it, expect } from "vitest";
import { spearman } from "../../src/core/metrics";
import { bootstrapSpearmanCI, mulberry32 } from "./bootstrap";

describe("mulberry32", () => {
  it("is deterministic for a fixed seed and varies with the seed", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const c = mulberry32(43);
    const seqA = [a(), a(), a()];
    const seqB = [b(), b(), b()];
    expect(seqB).toEqual(seqA);
    expect([c(), c(), c()]).not.toEqual(seqA);
  });

  it("yields floats in [0, 1)", () => {
    const rng = mulberry32(7);
    for (let i = 0; i < 1000; i++) {
      const x = rng();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
});

describe("bootstrapSpearmanCI", () => {
  // A monotone-but-noisy relationship so Spearman is high but not exactly 1,
  // giving a non-degenerate interval.
  const a = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const b = [1, 3, 2, 4, 6, 5, 7, 9, 8, 10, 12, 11];

  it("point estimate equals Spearman on the full data", () => {
    const r = bootstrapSpearmanCI(a, b, { seed: 1, resamples: 200 });
    expect(r.estimate).toBeCloseTo(spearman(a, b), 12);
  });

  it("is deterministic for a fixed seed (same inputs+seed -> same lo/hi)", () => {
    const r1 = bootstrapSpearmanCI(a, b, { seed: 12345, resamples: 500 });
    const r2 = bootstrapSpearmanCI(a, b, { seed: 12345, resamples: 500 });
    expect(r2.lo).toBe(r1.lo);
    expect(r2.hi).toBe(r1.hi);
    expect(r2.estimate).toBe(r1.estimate);
  });

  it("different seeds generally give different intervals", () => {
    const r1 = bootstrapSpearmanCI(a, b, { seed: 1, resamples: 500 });
    const r2 = bootstrapSpearmanCI(a, b, { seed: 999, resamples: 500 });
    expect(r1.lo === r2.lo && r1.hi === r2.hi).toBe(false);
  });

  it("the CI brackets the point estimate (lo <= estimate <= hi)", () => {
    const r = bootstrapSpearmanCI(a, b, { seed: 2024, resamples: 1000 });
    expect(r.lo).toBeLessThanOrEqual(r.estimate);
    expect(r.estimate).toBeLessThanOrEqual(r.hi);
    expect(r.lo).toBeLessThanOrEqual(r.hi);
    // All estimates live in Spearman's range.
    expect(r.lo).toBeGreaterThanOrEqual(-1);
    expect(r.hi).toBeLessThanOrEqual(1);
  });

  it("throws on length mismatch or too few observations", () => {
    expect(() => bootstrapSpearmanCI([1, 2, 3], [1, 2], { seed: 1 })).toThrow(RangeError);
    expect(() => bootstrapSpearmanCI([1], [1], { seed: 1 })).toThrow(RangeError);
  });

  it("rejects a non-positive resample count", () => {
    expect(() => bootstrapSpearmanCI(a, b, { seed: 1, resamples: 0 })).toThrow(RangeError);
  });
});
