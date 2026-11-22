import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  CASE_KINDS,
  EXACT_TIE_KINDS,
  SELFTEST_CASES,
  generateImage,
  type CaseKind,
} from "./selftest-cases";

const kindArb = fc.constantFrom<CaseKind>(...CASE_KINDS);

describe("selftest-cases", () => {
  // Feature: gpu-encoder, Property 15: Selftest images are deterministic and in range
  // **Validates: Requirements 13.6, 7.7**
  it("Property 15: generators are deterministic and pixels are in [0, 255]", () => {
    fc.assert(
      fc.property(
        kindArb,
        fc.integer({ min: 2, max: 8 }).map((k) => k * 8),
        fc.integer({ min: 2, max: 8 }).map((k) => k * 8),
        fc.integer({ min: 0, max: 2 ** 32 - 1 }),
        (kind, w, h, seed) => {
          const a = generateImage(kind, w, h, seed);
          const b = generateImage(kind, w, h, seed);
          expect(a.width).toBe(w);
          expect(a.height).toBe(h);
          expect(Array.from(a.data)).toEqual(Array.from(b.data));
          expect(Math.min(...a.data)).toBeGreaterThanOrEqual(0);
          expect(Math.max(...a.data)).toBeLessThanOrEqual(255);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("case list covers every R7.7 kind, sizes 32 to 256, and the 512 timing case", () => {
    const kinds = new Set(SELFTEST_CASES.map((c) => c.kind));
    for (const k of CASE_KINDS) expect(kinds.has(k)).toBe(true);
    for (const k of EXACT_TIE_KINDS) expect(kinds.has(k)).toBe(true);
    const sizes = SELFTEST_CASES.filter((c) => !c.timing).map((c) => c.width);
    expect(Math.min(...sizes)).toBe(32);
    expect(Math.max(...sizes)).toBe(256);
    const timing = SELFTEST_CASES.filter((c) => c.timing);
    expect(timing).toHaveLength(1);
    expect(timing[0]!.width).toBe(512);
    expect(timing[0]!.height).toBe(512);
    expect(new Set(SELFTEST_CASES.map((c) => c.name)).size).toBe(SELFTEST_CASES.length);
  });

  it("exact-tie kinds really are constant / period 8", () => {
    const c = generateImage("constant", 32, 32, 7);
    expect(new Set(c.data).size).toBe(1);
    const t = generateImage("tiled-8", 32, 32, 7);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        expect(t.data[y * 32 + x]).toBe(t.data[(y % 8) * 32 + (x % 8)]);
      }
    }
  });
});
