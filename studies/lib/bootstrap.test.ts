import { describe, it, expect } from "vitest";
import { spearman } from "../../src/core/metrics";
import { bootstrapByGroup, bootstrapSpearmanCI, mulberry32 } from "./bootstrap";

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

describe("bootstrapByGroup", () => {
  const groups = ["a", "a", "a", "b", "b", "c", "c", "c", "c", "d"];

  it("resamples whole groups: every drawn group appears with all its members", () => {
    const sizes = new Map<string, number>();
    for (const g of groups) sizes.set(g, (sizes.get(g) ?? 0) + 1);
    bootstrapByGroup(
      groups,
      (idx) => {
        const counts = new Map<string, number>();
        for (const i of idx) counts.set(groups[i]!, (counts.get(groups[i]!) ?? 0) + 1);
        for (const [g, c] of counts) expect(c % sizes.get(g)!).toBe(0);
        return [idx.length];
      },
      { seed: 3, resamples: 200 },
    );
  });

  it("uses all observations for the point estimates, one interval per statistic", () => {
    const r = bootstrapByGroup(groups, (idx) => [idx.length, -idx.length], { seed: 1, resamples: 100 });
    expect(r).toHaveLength(2);
    expect(r[0]!.estimate).toBe(groups.length);
    expect(r[1]!.estimate).toBe(-groups.length);
  });

  it("is deterministic for a fixed seed", () => {
    const stat = (idx: readonly number[]) => [idx.reduce((a, i) => a + i, 0) / idx.length];
    const a = bootstrapByGroup(groups, stat, { seed: 9, resamples: 300 });
    const b = bootstrapByGroup(groups, stat, { seed: 9, resamples: 300 });
    expect(b).toEqual(a);
  });

  it("gives wider intervals than block resampling when blocks within a group are alike", () => {
    // Six groups of 40 near-identical blocks: only six independent values.
    const rng = mulberry32(5);
    const g: string[] = [], x: number[] = [], y: number[] = [];
    for (let k = 0; k < 6; k++) {
      const gx = rng(), gy = gx + (rng() - 0.5);
      for (let i = 0; i < 40; i++) {
        g.push(`g${k}`);
        x.push(gx + 1e-3 * rng());
        y.push(gy + 1e-3 * rng());
      }
    }
    const blockCI = bootstrapSpearmanCI(x, y, { seed: 2, resamples: 500 });
    const [groupCI] = bootstrapByGroup(
      g,
      (idx) => [spearman(idx.map((i) => x[i]!), idx.map((i) => y[i]!))],
      { seed: 2, resamples: 500 },
    );
    expect(groupCI!.hi - groupCI!.lo).toBeGreaterThan(2 * (blockCI.hi - blockCI.lo));
  });

  it("throws with fewer than two groups or a bad resample count", () => {
    expect(() => bootstrapByGroup(["a", "a"], () => [0], { seed: 1 })).toThrow(RangeError);
    expect(() => bootstrapByGroup(groups, () => [0], { seed: 1, resamples: 0 })).toThrow(RangeError);
  });
});
