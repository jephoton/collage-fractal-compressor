/**
 * Plumbing tests for the ladder quality study (effects task 15.1): PSNR plumbing on a
 * tiny image and the CSV schema. No dependency on test-images.
 */

import { describe, it, expect } from "vitest";
import { makePlane, type Plane } from "../src/core/image";
import {
  LADDER_COLUMNS,
  LADDER_KS,
  downsampleBy,
  ladderRowsToCsv,
  ladderStudyForPhoto,
} from "./ladderstudy";

function synth(w: number, h: number): Plane {
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      d[y * w + x] = Math.max(0, Math.min(255, 128 + 70 * Math.sin(x / 5) * Math.cos(y / 7) + ((x * 7 + y * 3) % 13) * 2));
  return makePlane(w, h, d);
}

describe("downsampleBy", () => {
  it("box-averages k x k blocks", () => {
    const p = makePlane(4, 4, Float32Array.from({ length: 16 }, (_, i) => i));
    const s = downsampleBy(p, 4);
    expect(s.width).toBe(1);
    expect(s.data[0]).toBeCloseTo(7.5, 5);
  });
  it("rejects non powers of two", () => {
    expect(() => downsampleBy(synth(16, 16), 3)).toThrow(RangeError);
  });
});

describe("ladderStudyForPhoto", () => {
  const crop = synth(128, 128);
  const rows = ladderStudyForPhoto("tiny", crop, [2, 4]);

  it("gives one row per K with finite PSNRs", () => {
    expect(rows.map((r) => r.K)).toEqual([2, 4]);
    for (const r of rows) {
      for (const v of [r.psnrLadderVsIter, r.psnrLadderVsOrig, r.psnrIterVsOrig, r.psnrBicubicVsOrig]) {
        expect(Number.isNaN(v)).toBe(false);
        expect(v).toBeGreaterThan(5);
      }
      expect(r.smallSize).toBe(128 / r.K);
      expect(r.leaves).toBeGreaterThan(0);
    }
  });
});

describe("CSV schema", () => {
  it("has the pinned header and one line per row", () => {
    expect(LADDER_COLUMNS).toEqual([
      "photo", "K", "small_size", "leaves", "psnr_ladder_vs_iter",
      "psnr_ladder_vs_orig", "psnr_iter_vs_orig", "psnr_bicubic_vs_orig",
    ]);
    expect(LADDER_KS).toEqual([2, 4, 8]);
    const rows = ladderStudyForPhoto("tiny", synth(64, 64), [2]);
    const lines = ladderRowsToCsv(rows).trimEnd().split("\n");
    expect(lines[0]).toBe(LADDER_COLUMNS.join(","));
    expect(lines).toHaveLength(2);
    expect(lines[1]!.split(",")).toHaveLength(LADDER_COLUMNS.length);
  });
});

