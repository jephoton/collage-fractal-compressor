import { describe, it, expect } from "vitest";
import { makePlane, type Plane } from "../src/core/image";
import {
  downsampleByK,
  measureImageK,
  runStudy,
  loadStudyImages,
  STUDY_FACTORS,
  DECODE_START_VALUE,
  DECODE_ITERATIONS,
  type NamedImage,
} from "./confidence";

/** A deterministic gradient plane of the given size (values in [0, 255]). */
function gradient(width: number, height: number): Plane {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data[y * width + x] = ((x + y) % 256);
    }
  }
  return makePlane(width, height, data);
}

describe("downsampleByK", () => {
  it("halves once for k=2 and twice for k=4", () => {
    const src = gradient(16, 16);
    const two = downsampleByK(src, 2);
    const four = downsampleByK(src, 4);
    expect("plane" in two && two.plane.width).toBe(8);
    expect("plane" in four && four.plane.width).toBe(4);
  });

  it("rejects non-power-of-two factors with a reason", () => {
    const r = downsampleByK(gradient(16, 16), 3);
    expect("reason" in r).toBe(true);
  });

  it("reports a reason when dimensions are not even at a halving step", () => {
    // 6 -> 3 (odd): the second k=4 halving sees an odd input and bails out.
    const r = downsampleByK(gradient(6, 6), 4);
    expect("reason" in r).toBe(true);
    if ("reason" in r) expect(r.reason).toMatch(/not even/);
  });
});

describe("measureImageK skip paths (R1.3)", () => {
  it("skips when the downsampled size is not a multiple of the range size", () => {
    // 20x20 -> k=2 -> 10x10, not a multiple of 8.
    const img: NamedImage = { name: "odd.png", plane: gradient(20, 20) };
    const r = measureImageK(img, 2);
    expect("skip" in r).toBe(true);
    if ("skip" in r) {
      expect(r.skip.reason).toMatch(/multiple of range size/);
      expect(r.skip.pendingDecoder).toBe(false);
    }
  });

  it("skips incompatible downsample dimensions without crashing", () => {
    const img: NamedImage = { name: "odd2.png", plane: gradient(12, 12) };
    const r = measureImageK(img, 4);
    expect("skip" in r).toBe(true);
    if ("skip" in r) expect(r.skip.pendingDecoder).toBe(false);
  });
});

describe("measureImageK decode guard (author-owned zoom>1)", () => {
  it("guards a throwing zoom>1 decode as a pendingDecoder skip, not a crash", () => {
    // 32x32 -> k=2 -> 16x16: a valid multiple of 8 with a non-empty domain pool,
    // so the pipeline reaches the decode call. decode currently throws for
    // zoom>1 (author-owned), which must surface as a clean pendingDecoder skip.
    const img: NamedImage = { name: "ok.png", plane: gradient(32, 32) };
    const r = measureImageK(img, 2);
    expect("skip" in r).toBe(true);
    if ("skip" in r) {
      expect(r.skip.pendingDecoder).toBe(true);
      expect(r.skip.reason).toMatch(/pending the author's decoder/);
    }
  });
});

describe("runStudy", () => {
  it("is empty and records skips when no (image, k) yields rows (R6.3 upstream)", () => {
    // 64x64: k=2 -> 32x32 and k=4 -> 16x16 both tile cleanly with an 8px range
    // and a 16px domain pool, so both reach the (pending zoom>1) decode call.
    const images: NamedImage[] = [{ name: "ok.png", plane: gradient(64, 64) }];
    const result = runStudy(images);
    expect(result.empty).toBe(true);
    expect(result.rows).toHaveLength(0);
    expect(result.skips).toHaveLength(STUDY_FACTORS.length);
    expect(result.skips.every((s) => s.pendingDecoder)).toBe(true);
    // Determinism settings are recorded in the metadata (R1.4).
    expect(result.meta.startValue).toBe(DECODE_START_VALUE);
    expect(result.meta.iterations).toBe(DECODE_ITERATIONS);
    expect(result.meta.factors).toEqual(STUDY_FACTORS);
  });

  it("is deterministic: two runs on the same inputs produce identical output", () => {
    const images: NamedImage[] = [{ name: "a.png", plane: gradient(32, 32) }];
    const a = runStudy(images);
    const b = runStudy(images);
    expect(a.rows).toEqual(b.rows);
    expect(a.skips).toEqual(b.skips);
  });
});

describe("loadStudyImages", () => {
  it("returns no images and reports a reason for an empty/missing directory (R6.3)", () => {
    const skips: Array<[string, string]> = [];
    const images = loadStudyImages(
      "studies/__does_not_exist__",
      (name, reason) => skips.push([name, reason]),
    );
    expect(images).toHaveLength(0);
    expect(skips.length).toBeGreaterThan(0);
  });
});
