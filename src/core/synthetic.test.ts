import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { syntheticEncoding } from "./synthetic";

const dim = fc.constantFrom(16, 32, 48);
const seedArb = fc.integer({ min: 0, max: 0x7fffffff });

describe("syntheticEncoding", () => {
  // Feature: gpu-decoder, Property 5: Synthetic encodings are valid, tile the image and are deterministic
  // **Validates: Requirements 2.1, 2.2**
  it("[P] Property 5: valid, tiling, deterministic, mixed when forced", () => {
    fc.assert(
      fc.property(dim, dim, seedArb, fc.boolean(), (w, h, seed, forceMixed) => {
        const enc = syntheticEncoding(w, h, seed, { forceMixed });
        const q = enc.params.quant;
        const cover = new Uint8Array(w * h);
        for (const t of enc.transforms[0]!) {
          expect([4, 8, 16]).toContain(t.size);
          expect(t.dx).toBeGreaterThanOrEqual(0);
          expect(t.dy).toBeGreaterThanOrEqual(0);
          expect(t.dx + 2 * t.size).toBeLessThanOrEqual(w);
          expect(t.dy + 2 * t.size).toBeLessThanOrEqual(h);
          expect(t.iso).toBeGreaterThanOrEqual(0);
          expect(t.iso).toBeLessThanOrEqual(7);
          expect(t.sQ).toBeGreaterThanOrEqual(0);
          expect(t.sQ).toBeLessThanOrEqual((1 << q.sBits) - 1);
          expect(t.oQ).toBeGreaterThanOrEqual(0);
          expect(t.oQ).toBeLessThanOrEqual((1 << q.oBits) - 1);
          for (let y = 0; y < t.size; y++) {
            for (let x = 0; x < t.size; x++) cover[(t.ry + y) * w + t.rx + x]!++;
          }
        }
        expect(cover.every((c) => c === 1)).toBe(true);
        expect(syntheticEncoding(w, h, seed, { forceMixed })).toEqual(enc);
        if (forceMixed && w >= 32 && h >= 32) {
          expect(new Set(enc.transforms[0]!.map((t) => t.size)).size).toBeGreaterThan(1);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("rejects sizes that are not a multiple of 16", () => {
    expect(() => syntheticEncoding(20, 16, 1)).toThrow(RangeError);
    expect(() => syntheticEncoding(16, 0, 1)).toThrow(RangeError);
  });

  it("a 16x16 image never uses a 16 block (no room for its domain)", () => {
    for (let seed = 0; seed < 50; seed++) {
      const sizes = syntheticEncoding(16, 16, seed).transforms[0]!.map((t) => t.size);
      expect(sizes).not.toContain(16);
    }
  });
});

describe("selftest decode inputs", () => {
  // Shader review (gpu-decoder task 8): a wrong isometry arm in decode.wgsl must not
  // pass unnoticed, so the 64x64 mixed encoding used by /selftest (seed 3201) must
  // contain every isometry 0..7.
  it("the seed-3201 64x64 mixed encoding uses all 8 isometries", () => {
    const enc = syntheticEncoding(64, 64, 3201, { forceMixed: true });
    const isos = new Set(enc.transforms[0]!.map((t) => t.iso));
    expect([...isos].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});

import { syntheticColour } from "./synthetic";
import { isGreyscale } from "./colour";

describe("syntheticColour (colour spec task 5.1, R8.4)", () => {
  it("is deterministic, has the right size and alpha 255", () => {
    const a = syntheticColour(32, 64, 7);
    const b = syntheticColour(32, 64, 7);
    expect(a.length).toBe(32 * 64 * 4);
    expect(Array.from(a)).toEqual(Array.from(b));
    for (let i = 3; i < a.length; i += 4) expect(a[i]).toBe(255);
  });

  it("different seeds give different images", () => {
    expect(Array.from(syntheticColour(32, 32, 1))).not.toEqual(Array.from(syntheticColour(32, 32, 2)));
  });

  it("is a colour image (not greyscale even with tolerance 8) with both smooth and saturated regions", () => {
    for (const seed of [1, 2, 3, 99]) {
      const img = syntheticColour(64, 64, seed);
      expect(isGreyscale(img, 8)).toBe(false);
      let maxSpread = 0;
      for (let i = 0; i < img.length; i += 4) maxSpread = Math.max(maxSpread, Math.abs(img[i]! - img[i + 2]!));
      expect(maxSpread).toBeGreaterThan(100); // strongly saturated pixels exist
    }
  });

  it("throws RangeError for a size that is not a positive even integer", () => {
    expect(() => syntheticColour(31, 32, 1)).toThrow(RangeError);
    expect(() => syntheticColour(32, 0, 1)).toThrow(RangeError);
    expect(() => syntheticColour(32.5, 32, 1)).toThrow(RangeError);
  });
});
