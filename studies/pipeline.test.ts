/**
 * Task 8: synthetic-image pipeline test (confidence-study R1.2, R2.1).
 *
 * A fast end-to-end run of the study pipeline on a tiny in-memory image, with no
 * dependency on the test-images dataset and no long `pnpm study` run:
 * encode -> decode at zoom k -> measure -> row -> CSV -> summary.
 *
 * confidence.test.ts covers the skip reasons and determinism; this file covers
 * the full path to rows, the CSV and the summary.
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
} from "./confidence";
import { summarizeStudy } from "./summarize";

/**
 * A tiny synthetic image: a diagonal ramp with a ripple so blocks differ.
 * 64x64 tiles cleanly at both study factors: k=2 -> 32x32, k=4 -> 16x16, each a
 * multiple of the 8px range size with a non-empty 16px domain pool.
 */
function syntheticImage(width = 64, height = 64): Plane {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const ramp = ((x + y) * 255) / (width + height - 2);
      const ripple = 16 * Math.sin((x / width) * Math.PI * 2);
      data[y * width + x] = Math.max(0, Math.min(255, ramp + ripple));
    }
  }
  return makePlane(width, height, data);
}

const image: NamedImage = { name: "synthetic.png", plane: syntheticImage() };

describe("synthetic pipeline: encode -> decode -> measure -> row (R1.2, R2.1)", () => {
  it("produces one finite, well-formed row per range block at k=2", () => {
    const r = measureImageK(image, 2);
    expect("rows" in r).toBe(true);
    if (!("rows" in r)) return;

    // 64 -> 32 at k=2: a 4x4 grid of 8px range blocks, each 16x16 on the original.
    expect(r.rows).toHaveLength(16);
    r.rows.forEach((row, i) => {
      expect(row.image).toBe("synthetic.png");
      expect(row.k).toBe(2);
      expect(row.blockIndex).toBe(i);
      expect(row.x % 16).toBe(0);
      expect(row.y % 16).toBe(0);
      expect(row.startValue).toBe(DECODE_START_VALUE);
      expect(row.iterations).toBe(DECODE_ITERATIONS);
      for (const v of [row.collageRms, row.localVariance, row.trueRms, row.bicubicRms]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
    });
  });

  it("zoom error is bounded on a smooth image (sanity check on the zoom-k decode)", () => {
    // A smooth ramp is easy for every method. A broken zoom-k decode (misplaced
    // blocks, unscaled domains, NaNs) gives errors of tens of grey levels.
    const r = measureImageK(image, 2);
    if (!("rows" in r)) throw new Error("expected rows");
    const worst = Math.max(...r.rows.map((row) => row.trueRms));
    expect(worst).toBeLessThan(20);
  });
});

describe("synthetic pipeline: rows -> CSV -> summary (R2.1, R5)", () => {
  const result = runStudy([image]);

  it("measures both factors with no skips", () => {
    expect(result.empty).toBe(false);
    expect(result.skips).toHaveLength(0);
    expect(result.rows.filter((r) => r.k === 2)).toHaveLength(16);
    expect(result.rows.filter((r) => r.k === 4)).toHaveLength(4);
  });

  it("serialises rows to CSV with the fixed header and one line per row (R2.1, R2.4)", () => {
    const lines = studyRowsToCsv(result.rows).trimEnd().split("\n");
    expect(lines[0]).toBe(CSV_COLUMNS.join(","));
    expect(lines).toHaveLength(result.rows.length + 1);
    for (const line of lines.slice(1)) {
      expect(line.split(",")).toHaveLength(CSV_COLUMNS.length);
    }
  });

  it("writes the CSV to disk deterministically (same rows -> identical bytes)", () => {
    // A temp path, not the git-tracked studies/results dir.
    const path = join(tmpdir(), "collage-pipeline-test.csv");
    try {
      const a = writeStudyCsv(result.rows, path);
      const b = writeStudyCsv(runStudy([image]).rows, path);
      expect(b).toBe(a);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("summarises the run into a self-describing report with a valid verdict (R5.1-R5.3)", () => {
    const summary = summarizeStudy(result);
    expect(summary.report).toContain("Confidence study summary");
    expect(summary.report).toContain("synthetic.png");
    expect(summary.report).toContain("k values: 2, 4");
    expect(summary.totalBlocks).toBe(result.rows.length);
    expect(["go", "no-go", "undetermined"]).toContain(summary.verdict);
    expect(summary.perK.map((s) => s.blocks)).toEqual([16, 4]);
  });
});
