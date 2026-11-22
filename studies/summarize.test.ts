import { describe, it, expect } from "vitest";
import type { EncodeParams } from "../src/core/encoder";
import { DEFAULT_ENCODE_PARAMS } from "../src/core/encoder";
import type { StudyResult, StudyRow, StudySkip, StudyMeta } from "./confidence";
import {
  summarizeStudy,
  verdictFromCIs,
  MIN_BLOCKS_FOR_BOOTSTRAP,
  SUMMARY_BOOTSTRAP_SEED,
  SUMMARY_BOOTSTRAP_RESAMPLES,
} from "./summarize";
import type { BootstrapResult } from "./lib/bootstrap";
import { spearman } from "../src/core/metrics";

// --- Synthetic StudyResult builders (no real pipeline/decoder dependency) ---

function row(overrides: Partial<StudyRow>): StudyRow {
  return {
    image: "synthetic.png",
    k: 2,
    blockIndex: 0,
    x: 0,
    y: 0,
    collageRms: 0,
    localVariance: 0,
    trueRms: 0,
    bicubicRms: 0,
    startValue: 128,
    iterations: 12,
    ...overrides,
  };
}

function meta(overrides: Partial<StudyMeta> = {}): StudyMeta {
  return {
    images: ["synthetic.png"],
    factors: [2],
    startValue: 128,
    iterations: 12,
    params: DEFAULT_ENCODE_PARAMS as EncodeParams,
    ...overrides,
  };
}

function result(rows: StudyRow[], skips: StudySkip[] = [], m: Partial<StudyMeta> = {}): StudyResult {
  return { rows, meta: meta(m), skips, empty: rows.length === 0 };
}

/** Spread fixture blocks over five images so whole-image resampling applies. */
const imageFor = (i: number) => `img-${i % 5}.png`;

/**
 * Build n rows at a single k where collage ranks true error well and variance
 * poorly, so collage's CI should sit above variance's (a "go"). collage == true
 * (perfect rank), variance is scrambled.
 */
function goRows(k: number, n: number): StudyRow[] {
  const scrambled = (i: number) => (i * 7 + 3) % n; // deterministic permutation-ish
  return Array.from({ length: n }, (_, i) =>
    row({ k, image: imageFor(i), blockIndex: i, collageRms: i, trueRms: i, localVariance: scrambled(i) }),
  );
}

/**
 * Build n rows where collage and variance both rank true error equally well
 * (both == true), so their CIs coincide — not a go.
 */
function tieRows(k: number, n: number): StudyRow[] {
  return Array.from({ length: n }, (_, i) =>
    row({ k, image: imageFor(i), blockIndex: i, collageRms: i, trueRms: i, localVariance: i }),
  );
}

describe("verdictFromCIs (R5.2 go/no-go rule)", () => {
  const ci = (lo: number, hi: number): BootstrapResult => ({ estimate: (lo + hi) / 2, lo, hi });

  it("returns go when the collage interval sits entirely above variance", () => {
    const v = verdictFromCIs(ci(0.6, 0.9), ci(0.1, 0.4));
    expect(v.verdict).toBe("go");
    expect(v.sentence).toMatch(/GO/);
  });

  it("returns no-go when the intervals overlap", () => {
    const v = verdictFromCIs(ci(0.4, 0.8), ci(0.3, 0.5));
    expect(v.verdict).toBe("no-go");
    expect(v.sentence).toMatch(/NO-GO/);
  });

  it("returns no-go when collage sits below variance", () => {
    const v = verdictFromCIs(ci(0.1, 0.3), ci(0.5, 0.9));
    expect(v.verdict).toBe("no-go");
  });

  it("treats a boundary touch (collage.lo == variance.hi) as no-go (strictly above required)", () => {
    const v = verdictFromCIs(ci(0.5, 0.9), ci(0.2, 0.5));
    expect(v.verdict).toBe("no-go");
  });

  it("returns undetermined when either CI is null (too few blocks)", () => {
    expect(verdictFromCIs(null, ci(0.1, 0.4)).verdict).toBe("undetermined");
    expect(verdictFromCIs(ci(0.6, 0.9), null).verdict).toBe("undetermined");
    expect(verdictFromCIs(null, null).verdict).toBe("undetermined");
  });
});

describe("summarizeStudy structure (R5.1, R5.3)", () => {
  it("computes per-k CIs and echoes the image set, blocks, k, and determinism settings", () => {
    const rows = goRows(2, 20);
    const s = summarizeStudy(result(rows));

    expect(s.factors).toEqual([2]);
    expect(s.images).toEqual(["synthetic.png"]);
    expect(s.totalBlocks).toBe(20);
    expect(s.startValue).toBe(128);
    expect(s.iterations).toBe(12);
    expect(s.bootstrapSeed).toBe(SUMMARY_BOOTSTRAP_SEED);
    expect(s.bootstrapResamples).toBe(SUMMARY_BOOTSTRAP_RESAMPLES);

    expect(s.perK).toHaveLength(1);
    const k2 = s.perK[0]!;
    expect(k2.k).toBe(2);
    expect(k2.blocks).toBe(20);
    expect(k2.collage).not.toBeNull();
    expect(k2.variance).not.toBeNull();
    // Collage perfectly ranks true error here: estimate 1.
    expect(k2.collage!.estimate).toBeCloseTo(1, 12);

    // The report is self-describing (R5.3).
    expect(s.report).toMatch(/Confidence study summary/);
    expect(s.report).toMatch(/Images: synthetic\.png/);
    expect(s.report).toMatch(/k values: 2/);
    expect(s.report).toMatch(/Total blocks measured: 20/);
    expect(s.report).toMatch(/start=128/);
    expect(s.report).toMatch(/iterations=12/);
    expect(s.report).toMatch(new RegExp(`seed=${SUMMARY_BOOTSTRAP_SEED}`));
  });

  it("reaches a GO on clearly-separated predictors and a non-go on a tie", () => {
    const go = summarizeStudy(result(goRows(2, 30)));
    expect(go.perK[0]!.verdict).toBe("go");
    expect(go.verdict).toBe("go");
    expect(go.report).toMatch(/GO/);
    expect(go.report).toMatch(/ship the confidence heat-map/);

    const tie = summarizeStudy(result(tieRows(2, 30)));
    expect(tie.perK[0]!.verdict).toBe("no-go");
    expect(tie.verdict).toBe("no-go");
  });

  it("handles multiple k values and folds per-k verdicts conservatively", () => {
    const rows = [...goRows(2, 20), ...tieRows(4, 20)];
    const s = summarizeStudy(result(rows, [], { factors: [2, 4] }));
    expect(s.perK.map((p) => p.k)).toEqual([2, 4]);
    expect(s.perK[0]!.verdict).toBe("go");
    expect(s.perK[1]!.verdict).toBe("no-go");
    // Any no-go blocks the overall go (conservative).
    expect(s.verdict).toBe("no-go");
  });

  it("reports 'too few blocks' instead of bootstrapping when under the minimum", () => {
    const rows = goRows(2, MIN_BLOCKS_FOR_BOOTSTRAP - 1); // 1 block
    const s = summarizeStudy(result(rows));
    const k2 = s.perK[0]!;
    expect(k2.collage).toBeNull();
    expect(k2.variance).toBeNull();
    expect(k2.verdict).toBe("undetermined");
    expect(k2.sentence).toMatch(/too few|need at least/i);
    // One row means the study is not "empty" but still undecided overall.
    expect(s.verdict).toBe("undetermined");
  });
});

describe("summarizeStudy image-level resampling", () => {
  it("is undetermined with a single image, however many blocks it has", () => {
    const rows = goRows(2, 30).map((r) => ({ ...r, image: "only.png" }));
    const k2 = summarizeStudy(result(rows)).perK[0]!;
    expect(k2.verdict).toBe("undetermined");
    expect(k2.images).toBe(1);
    expect(k2.sentence).toMatch(/2 to resample whole images/);
  });

  it("reports the paired gap and per-image wins", () => {
    const rows = goRows(2, 30);
    const s = summarizeStudy(result(rows));
    const k2 = s.perK[0]!;
    expect(k2.images).toBe(5);
    // Recount wins independently: per image, collage Spearman > variance Spearman.
    let wins = 0;
    for (const name of new Set(rows.map((r) => r.image))) {
      const mine = rows.filter((r) => r.image === name);
      const t = mine.map((r) => r.trueRms);
      if (spearman(mine.map((r) => r.collageRms), t) > spearman(mine.map((r) => r.localVariance), t)) wins++;
    }
    expect(k2.imageWins).toBe(wins);
    expect(k2.gap!.estimate).toBeCloseTo(k2.collage!.estimate - k2.variance!.estimate, 12);
    expect(k2.gap!.lo).toBeGreaterThan(0);
    expect(s.report).toMatch(/gap \(collage - variance\)/);
    expect(s.report).toMatch(new RegExp(`collage better on ${wins} of 5 images`));
    expect(s.report).toMatch(/resampling whole images/);
  });
});

describe("summarizeStudy no-data case (degenerate, must not crash)", () => {
  it("explains a pending-decoder skip and leaves go/no-go undetermined", () => {
    const skips: StudySkip[] = [
      { image: "a.png", k: 2, reason: "zoom-2 decode is pending the author's decoder work", pendingDecoder: true },
      { image: "a.png", k: 4, reason: "zoom-4 decode is pending the author's decoder work", pendingDecoder: true },
    ];
    const s = summarizeStudy(result([], skips, { images: [], factors: [2, 4] }));
    expect(s.verdict).toBe("undetermined");
    expect(s.totalBlocks).toBe(0);
    expect(s.report).toMatch(/UNDETERMINED/);
    expect(s.report).toMatch(/zoom>1 decoder is still pending/);
    expect(s.report).toMatch(/pipeline is/);
    expect(s.report).toMatch(/Images: \(none produced data\)/);
  });

  it("lists non-pending skip reasons when they are not all the pending decoder", () => {
    const skips: StudySkip[] = [
      { image: "small.png", k: 2, reason: "downsampled size 10x10 is not a multiple of range size 8", pendingDecoder: false },
    ];
    const s = summarizeStudy(result([], skips, { images: [], factors: [2] }));
    expect(s.verdict).toBe("undetermined");
    expect(s.report).toMatch(/not a multiple of range size/);
  });

  it("handles an empty study with no skips at all without crashing", () => {
    const s = summarizeStudy(result([], [], { images: [], factors: [2, 4] }));
    expect(s.verdict).toBe("undetermined");
    expect(s.report).toMatch(/No per-block measurements/);
    expect(s.report).toMatch(/check that test-images/);
  });
});

describe("summarizeStudy determinism (R1.4)", () => {
  it("produces an identical report string for the same input", () => {
    const rows = goRows(2, 25);
    const a = summarizeStudy(result(rows));
    const b = summarizeStudy(result(rows));
    expect(b.report).toBe(a.report);
    expect(b.perK[0]!.collage!.lo).toBe(a.perK[0]!.collage!.lo);
    expect(b.perK[0]!.collage!.hi).toBe(a.perK[0]!.collage!.hi);
    expect(b.verdict).toBe(a.verdict);
  });
});
