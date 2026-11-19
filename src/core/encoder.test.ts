import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { makePlane, type Plane } from "./image";
import { encodeGrey, encodePlane, DEFAULT_ENCODE_PARAMS } from "./encoder";

/**
 * A fast-check arbitrary for a greyscale plane whose dimensions are multiples of
 * 8 and at least 16, so at least one 16x16 domain fits for 8x8 range encoding.
 */
function planeArb(): fc.Arbitrary<Plane> {
  return fc
    .tuple(fc.constantFrom(16, 24), fc.constantFrom(16, 24))
    .chain(([w, h]) =>
      fc
        .array(fc.integer({ min: 0, max: 255 }), { minLength: w * h, maxLength: w * h })
        .map((xs) => makePlane(w, h, Float32Array.from(xs))),
    );
}

describe("encodePlane", () => {
  it("produces one transform per 8x8 range block", () => {
    const plane = makePlane(16, 16, new Float32Array(256).fill(100));
    const ts = encodePlane(plane, 8);
    expect(ts.length).toBe((16 / 8) * (16 / 8)); // 4 blocks
    for (const t of ts) {
      expect(t.size).toBe(8);
      expect([0, 1, 2, 3, 4, 5, 6, 7]).toContain(t.iso);
    }
  });

  it("rejects images not a multiple of the range size", () => {
    expect(() => encodePlane(makePlane(12, 8), 8)).toThrow(RangeError);
  });

  it("rejects images too small for any domain to fit", () => {
    // 8x8 image with 8x8 ranges needs a 16x16 domain, which does not fit.
    expect(() => encodePlane(makePlane(8, 8), 8)).toThrow(/no domains fit/);
  });

  // R5.3 [P]: every transform satisfies |s| <= sMax < 1 (via the quantised code).
  it("[P] every transform's dequantised s satisfies |s| <= sMax", () => {
    const q = DEFAULT_ENCODE_PARAMS.quant;
    const levels = (1 << q.sBits) - 1;
    fc.assert(
      fc.property(planeArb(), (plane) => {
        const ts = encodePlane(plane, 8);
        for (const t of ts) {
          // dequantise sQ exactly as fit.ts does
          const s = (t.sQ / levels) * (2 * q.sMax) - q.sMax;
          expect(Math.abs(s)).toBeLessThanOrEqual(q.sMax + 1e-9);
          expect(t.sQ).toBeGreaterThanOrEqual(0);
          expect(t.sQ).toBeLessThanOrEqual(levels);
        }
      }),
    );
  });

  // Determinism: same input -> identical transforms (needed for the GPU oracle).
  it("[P] encoding is deterministic", () => {
    fc.assert(
      fc.property(planeArb(), (plane) => {
        const a = encodePlane(plane, 8);
        const b = encodePlane(plane, 8);
        expect(JSON.stringify(a)).toBe(JSON.stringify(b));
      }),
    );
  });

  it("breaks ties toward the lower (domain index, iso)", () => {
    // A constant plane: every domain is flat, every fit is identical (s=0,
    // o=const), so all candidates tie. The winner must be domain index 0, iso 0.
    const plane = makePlane(16, 16, new Float32Array(256).fill(128));
    const ts = encodePlane(plane, 8);
    for (const t of ts) {
      expect(t.dx).toBe(0);
      expect(t.dy).toBe(0);
      expect(t.iso).toBe(0);
    }
  });
});

describe("encodeGrey", () => {
  it("wraps a single channel of transforms with image metadata", () => {
    const plane = makePlane(16, 16, new Float32Array(256).fill(50));
    const enc = encodeGrey(plane);
    expect(enc.channels).toBe(1);
    expect(enc.width).toBe(16);
    expect(enc.height).toBe(16);
    expect(enc.transforms.length).toBe(1);
    expect(enc.transforms[0]!.length).toBe(4);
  });
});
