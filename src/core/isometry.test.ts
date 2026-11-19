import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  ISOMETRIES,
  forwardMap,
  inverseMap,
  applyMap,
  applyIsometry,
  type Isometry,
} from "./isometry";

/** A fast-check arbitrary for an n x n block of pixel values in [0, 255]. */
function blockArb(n: number) {
  return fc
    .array(fc.integer({ min: 0, max: 255 }), { minLength: n * n, maxLength: n * n })
    .map((xs) => Float32Array.from(xs));
}

const isoArb = fc.constantFrom<Isometry>(...ISOMETRIES);
const sizeArb = fc.constantFrom(1, 2, 3, 4, 8);

describe("isometry index maps", () => {
  it("identity is the identity map", () => {
    const m = forwardMap(0, 4);
    expect(Array.from(m)).toEqual(Array.from({ length: 16 }, (_, i) => i));
  });

  it("rot90 cw moves top-left to top-right on a 2x2", () => {
    // block = [a b; c d] indices [0 1; 2 3]
    // rot90 cw: [c a; d b] => out[0]=c(2), out[1]=a(0), out[2]=d(3), out[3]=b(1)
    const m = forwardMap(1, 2);
    expect(Array.from(m)).toEqual([2, 0, 3, 1]);
  });

  // R3.2 [P]: applying i then inverse(i) returns the original block.
  it("[P] round-trip: inverse(i) undoes i for any block", () => {
    fc.assert(
      fc.property(sizeArb, isoArb, (n, iso) => {
        return fc.assert(
          fc.property(blockArb(n), (block) => {
            const fwd = applyIsometry(iso, block, n);
            const back = applyMap(fwd, inverseMap(iso, n));
            expect(Array.from(back)).toEqual(Array.from(block));
          }),
        );
      }),
    );
  });

  it("[P] round-trip (direct): forward then inverse map composes to identity", () => {
    fc.assert(
      fc.property(sizeArb, isoArb, (n, iso) => {
        const fwd = forwardMap(iso, n);
        const inv = inverseMap(iso, n);
        for (let i = 0; i < fwd.length; i++) {
          // inv[fwd[i]] === i
          expect(inv[fwd[i]!]).toBe(i);
        }
      }),
    );
  });

  // R3.3 [P]: the 8 isometries are pairwise distinct as index maps.
  it("[P] the 8 isometries are pairwise distinct on blocks of size >= 2", () => {
    fc.assert(
      fc.property(fc.constantFrom(2, 3, 4, 8), (n) => {
        const maps = ISOMETRIES.map((iso) => forwardMap(iso, n).join(","));
        const unique = new Set(maps);
        expect(unique.size).toBe(8);
      }),
    );
  });

  it("every map is a permutation (bijection) of [0, n*n)", () => {
    for (const n of [1, 2, 3, 4, 8]) {
      for (const iso of ISOMETRIES) {
        const m = forwardMap(iso, n);
        const seen = new Set(m);
        expect(seen.size).toBe(n * n);
        for (const v of m) expect(v).toBeGreaterThanOrEqual(0);
        for (const v of m) expect(v).toBeLessThan(n * n);
      }
    }
  });

  it("rejects invalid block sizes", () => {
    expect(() => forwardMap(0, 0)).toThrow(RangeError);
    expect(() => forwardMap(0, -1)).toThrow(RangeError);
  });
});
