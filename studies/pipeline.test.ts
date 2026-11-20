/**
 * Task 8 — synthetic-image pipeline test (confidence-study R1.2, R2.1).
 *
 * A fast end-to-end exercise of the study pipeline on a tiny in-memory image,
 * with NO dependency on the test-images dataset and no long `pnpm study` run.
 * It covers the full wiring in two halves:
 *
 *   encode → decode (reached)            — proven here against the real codec;
 *   measure → row → CSV → summary        — proven here on constructed rows.
 *
 * Why two halves? `src/core/decoder.ts` is AUTHOR-OWNED (learning track L2) and
 * currently throws for zoom > 1. The study measures k ∈ {2, 4}, so with today's
 * decoder every (image, k) is a `pendingDecoder` skip and NO real rows are
 * produced. Asserting real rows exist would therefore fail until the author
 * implements zoom > 1. So:
 *   - we assert the pipeline reaches the (pending) decode step on a synthetic
 *     image — this proves encode succeeded and the pipeline is wired through
 *     to decode (R1.2);
 *   - we exercise the measure → row → CSV → summary half directly on
 *     constructed StudyRow[], independent of the author decoder (R2.1, R5);
 *   - the true encode→decode→measure-row assertion lives in a documented
 *     `it.skip` that becomes real coverage with a one-line edit once zoom > 1
 *     lands (see L2_READY below).
 *
 * This file deliberately does NOT re-assert what confidence.test.ts already
 * covers (the measureImageK skip reasons, runStudy emptiness/determinism); it
 * adds the CSV/summary half and the gated end-to-end row test.
 */

import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { makePlane, type Plane } from "../src/core/image";
import {
  measureImageK,
  runStudy,
  studyRowsToCsv,
  writeStudyCsv,
  CSV_COLUMNS,
  DECODE_START_VALUE,
  DECODE_ITERATIONS,
  type NamedImage,
  type StudyRow,
} from "./confidence";
import { summarizeStudy } from "./summarize";

/**
 * Flip to `true` once the author implements zoom > 1 in src/core/decoder.ts
 * (learning track L2). The gated `it` below then runs the real
 * encode→decode→measure→row assertion with no other change needed.
 */
const L2_READY = false;

/**
 * A tiny synthetic image: a smooth diagonal gradient with a little structure.
 * 32×32 tiles cleanly through the study: k=2 → 16×16 (a multiple of the 8px
 * range size, and ≥ 16 so the 16px domain pool is non-empty). Values stay in
 * [0, 255].
 */
function syntheticImage(width = 32, height = 32): Plane {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Diagonal ramp plus a gentle ripple so blocks are not all identical.
      const ramp = ((x + y) * 255) / (width + height - 2);
      const ripple = 16 * Math.sin((x / width) * Math.PI * 2);
      data[y * width + x] = Math.max(0, Math.min(255, ramp + ripple));
    }
  }
  return makePlane(width, height, data);
}

/**
 * Build a StudyRow as a successful measurement would, standing in for the
 * (currently pending) decode half so the measure→row→CSV→summary path can be
 * tested now. `collageRms` is made to track `trueRms` so a go-ish verdict is
 * plausible, but the summary assertions below only require a well-formed report
 * and a valid verdict, not a specific outcome.
 */
function syntheticRow(k: number, blockIndex: number): StudyRow {
  const trueRms = 1 + blockIndex;
  return {
    image: "synthetic.png",
    k,
    blockIndex,
    x: (blockIndex % 2) * 8 * k,
    y: Math.floor(blockIndex / 2) * 8 * k,
    collageRms: trueRms * 0.9,
    localVariance: 100 - blockIndex,
    trueRms,
    bicubicRms: trueRms * 1.1,
    startValue: DECODE_START_VALUE,
    iterations: DECODE_ITERATIONS,
  };
}

describe("synthetic pipeline: encode→decode reached (R1.2)", () => {
  it("runs end-to-end on a tiny synthetic image and reaches the decode step", () => {
    // encode must succeed and the pipeline must get as far as calling decode;
    // with the author-owned zoom>1 decoder still throwing, that surfaces as a
    // pendingDecoder skip (not a crash). This proves the encode→decode wiring.
    const image: NamedImage = { name: "synthetic.png", plane: syntheticImage() };
    const r = measureImageK(image, 2);

    expect("skip" in r).toBe(true);
    if ("skip" in r) {
      expect(r.skip.pendingDecoder).toBe(true);
      expect(r.skip.reason).toMatch(/pending the author's decoder/i);
    }
  });

  it("runStudy over the synthetic image stays wired and self-describing", () => {
    const images: NamedImage[] = [{ name: "synthetic.png", plane: syntheticImage() }];
    const result = runStudy(images);

    // No rows yet (pending decoder), but the run did not crash and recorded the
    // determinism metadata that will annotate real rows once zoom>1 lands.
    // (For 32×32: k=2 → 16×16 reaches the pending decode; k=4 → 8×8 is too
    // small for the 16px domain pool and is a clean dimension skip. So at least
    // one skip is pendingDecoder, proving decode was reached, and none crash.)
    expect(result.empty).toBe(true);
    expect(result.skips.some((s) => s.pendingDecoder)).toBe(true);
    expect(result.meta.startValue).toBe(DECODE_START_VALUE);
    expect(result.meta.iterations).toBe(DECODE_ITERATIONS);
  });
});

describe("synthetic pipeline: measure→row→CSV→summary (R2.1, R5)", () => {
  // Enough rows per k that the summary can bootstrap an interval
  // (MIN_BLOCKS_FOR_BOOTSTRAP = 2); 4 blocks per k is comfortable.
  const rows: StudyRow[] = [2, 4].flatMap((k) =>
    [0, 1, 2, 3].map((b) => syntheticRow(k, b)),
  );

  it("serialises rows to CSV with the fixed header and one line per row (R2.1, R2.4)", () => {
    const csv = studyRowsToCsv(rows);
    const lines = csv.trimEnd().split("\n");

    // Header is exactly CSV_COLUMNS, in order.
    expect(lines[0]).toBe(CSV_COLUMNS.join(","));
    // One data line per row.
    expect(lines).toHaveLength(rows.length + 1);
    // Each data line has one field per column.
    for (const line of lines.slice(1)) {
      expect(line.split(",")).toHaveLength(CSV_COLUMNS.length);
    }
  });

  it("writes the CSV to disk deterministically (same rows → identical bytes)", () => {
    // Write to a temp path, not the git-tracked studies/results dir.
    const path = join(tmpdir(), "collage-pipeline-test.csv");
    try {
      const a = writeStudyCsv(rows, path);
      const b = writeStudyCsv(rows, path);
      expect(a).toBe(b);
      expect(a).toBe(studyRowsToCsv(rows));
      expect(a.split("\n")[0]).toBe(CSV_COLUMNS.join(","));
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("summarises constructed rows into a report with a valid verdict (R5.1–R5.3)", () => {
    const summary = summarizeStudy({
      rows,
      meta: {
        images: ["synthetic.png"],
        factors: [2, 4],
        startValue: DECODE_START_VALUE,
        iterations: DECODE_ITERATIONS,
        params: runStudy([]).meta.params, // reuse the default EncodeParams
      },
      skips: [],
      empty: false,
    });

    // Non-empty, self-describing report (R5.3) with a resolvable verdict (R5.2).
    expect(summary.report).toContain("Confidence study summary");
    expect(summary.report).toContain("synthetic.png");
    expect(summary.report).toContain("k values: 2, 4");
    expect(summary.totalBlocks).toBe(rows.length);
    expect(["go", "no-go", "undetermined"]).toContain(summary.verdict);
    // One per-k summary per factor, each reporting its block count.
    expect(summary.perK).toHaveLength(2);
    for (const s of summary.perK) expect(s.blocks).toBe(rows.length / 2);
  });
});

describe("synthetic pipeline: true end-to-end row (gated on author zoom>1, L2)", () => {
  // Becomes real coverage once the author implements zoom > 1 in
  // src/core/decoder.ts (learning track L2): set L2_READY = true above. Until
  // then this is skipped, because the decoder throws for k > 1 and every
  // (image, k) is a pendingDecoder skip.
  it.skipIf(!L2_READY)(
    "produces real per-block rows from encode→decode→measure (R1.2, R2.1)",
    () => {
      const image: NamedImage = { name: "synthetic.png", plane: syntheticImage() };
      const r = measureImageK(image, 2);

      // TODO(L2): once zoom>1 lands this must return rows, one per range block,
      // each carrying the R2.1 columns and the recorded determinism settings.
      expect("rows" in r).toBe(true);
      if ("rows" in r) {
        expect(r.rows.length).toBeGreaterThan(0);
        const row = r.rows[0]!;
        expect(row.image).toBe("synthetic.png");
        expect(row.k).toBe(2);
        expect(row.startValue).toBe(DECODE_START_VALUE);
        expect(row.iterations).toBe(DECODE_ITERATIONS);
        expect(Number.isFinite(row.trueRms)).toBe(true);
        expect(Number.isFinite(row.collageRms)).toBe(true);
        expect(Number.isFinite(row.localVariance)).toBe(true);
        expect(Number.isFinite(row.bicubicRms)).toBe(true);
      }
    },
  );
});
