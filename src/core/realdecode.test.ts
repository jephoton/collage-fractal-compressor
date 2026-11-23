import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { makePlane, type Plane } from "./image";
import { encodeGrey } from "./encoder";
import { decode } from "./decoder";
import { dequantiseO, dequantiseS } from "./fit";
import {
  decodeReal,
  decodeRealFrom,
  enlarge,
  toRealTransforms,
  type RealTransform,
} from "./realdecode";
import { mulberry32, syntheticEncoding } from "./synthetic";

/** decode() is author-owned; detect a stub like decoder.test.ts does. */
function decoderImplemented(): boolean {
  const enc = encodeGrey(makePlane(16, 16, new Float32Array(256).fill(128)));
  try {
    decode(enc, makePlane(16, 16), 1, 1);
    return true;
  } catch (e) {
    return !(e instanceof Error && e.message.includes("not implemented"));
  }
}
const IMPLEMENTED = decoderImplemented();
const itImpl = IMPLEMENTED ? it : it.skip;

const dim = fc.constantFrom(16, 32, 48);
const seedArb = fc.integer({ min: 0, max: 0x7fffffff });
const zoomArb = fc.integer({ min: 1, max: 4 });
const iterArb = fc.integer({ min: 0, max: 5 });

function randomPlane(w: number, h: number, seed: number, integers = false): Plane {
  const rnd = mulberry32(seed);
  const data = new Float32Array(w * h);
  for (let i = 0; i < data.length; i++) data[i] = integers ? Math.floor(rnd() * 256) : rnd() * 255;
  return makePlane(w, h, data);
}

/** Synthetic geometry with random real s in [-sRange, sRange] and o in [-300, 300]. */
function realTransforms(w: number, h: number, seed: number, sRange: number): RealTransform[] {
  const rnd = mulberry32(seed ^ 0x9e3779b9);
  return toRealTransforms(syntheticEncoding(w, h, seed, { forceMixed: true })).map((t) => ({
    ...t,
    s: (rnd() * 2 - 1) * sRange,
    o: (rnd() * 2 - 1) * 300,
  }));
}

function maxAbsDiff(a: Plane, b: Plane): number {
  let m = 0;
  for (let i = 0; i < a.data.length; i++) m = Math.max(m, Math.abs(a.data[i]! - b.data[i]!));
  return m;
}

describe("realdecode vs the author's decode()", () => {
  it("status: Property 1 runs only once decode() is implemented", () => {
    expect(typeof IMPLEMENTED).toBe("boolean");
  });

  // Feature: gpu-decoder, Property 1: The real-valued decode equals the author's decode on dequantised codes
  // **Validates: Requirements 1.4, 1.2, 2.3**
  itImpl("[P] Property 1: decodeReal equals decode() exactly on dequantised codes", () => {
    fc.assert(
      fc.property(dim, dim, seedArb, zoomArb, iterArb, fc.boolean(), (w, h, seed, k, iters, intStart) => {
        const enc = syntheticEncoding(w, h, seed, { forceMixed: true });
        const start = randomPlane(w, h, seed + 1, intStart);
        const expected = decode(enc, start, k, iters);
        const actual = decodeReal(w, h, toRealTransforms(enc), start, k, iters);
        expect(actual.width).toBe(expected.width);
        expect(actual.height).toBe(expected.height);
        expect(maxAbsDiff(actual, expected)).toBe(0);
      }),
      { numRuns: 100 },
    );
  }, 60_000);
});

describe("decodeRealFrom properties", () => {
  // Feature: gpu-decoder, Property 2: Iterations compose (warm start on the CPU)
  // **Validates: Requirements 1.5, 11.1**
  it("[P] Property 2: iterations compose exactly", () => {
    fc.assert(
      fc.property(dim, dim, seedArb, zoomArb, fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), (w, h, seed, k, a, b) => {
        const ts = realTransforms(w, h, seed, 1.5);
        const canvas = randomPlane(w * k, h * k, seed + 2);
        const split = decodeRealFrom(decodeRealFrom(canvas, ts, k, a), ts, k, b);
        const whole = decodeRealFrom(canvas, ts, k, a + b);
        expect(maxAbsDiff(split, whole)).toBe(0);
      }),
      { numRuns: 100 },
    );
  }, 60_000);

  // Feature: gpu-decoder, Property 3: Output range, zero-iteration identity and the enlarge relation
  // **Validates: Requirements 1.2, 1.3, 1.6**
  it("[P] Property 3: range, identity at 0 iterations, enlarge relation", () => {
    fc.assert(
      fc.property(dim, dim, seedArb, zoomArb, iterArb, (w, h, seed, k, iters) => {
        const ts = realTransforms(w, h, seed, 2); // includes |s| > sMax
        const start = randomPlane(w, h, seed + 3);
        const big = enlarge(start, k);
        for (let y = 0; y < big.height; y += 5) {
          for (let x = 0; x < big.width; x += 3) {
            if (big.data[y * big.width + x] !== start.data[Math.floor(y / k) * w + Math.floor(x / k)]) {
              throw new Error(`enlarge mismatch at (${x}, ${y})`);
            }
          }
        }
        const out = decodeRealFrom(big, ts, k, iters);
        let inRange = true;
        for (const v of out.data) if (!(v >= 0 && v <= 255)) inRange = false;
        expect(inRange).toBe(true);
        expect(maxAbsDiff(decodeRealFrom(big, ts, k, 0), big)).toBe(0);
        expect(maxAbsDiff(decodeReal(w, h, ts, start, k, iters), out)).toBe(0);
      }),
      { numRuns: 100 },
    );
  }, 60_000);

  // Feature: gpu-decoder, Property 4: One real-valued iteration is a contraction
  // **Validates: Requirements 1.7**
  it("[P] Property 4: one iteration contracts by sMax (s pushed towards sMax)", () => {
    fc.assert(
      fc.property(
        dim, dim, seedArb, zoomArb,
        fc.double({ min: 0.5, max: 0.999, noNaN: true }),
        fc.boolean(),
        (w, h, seed, k, sMax, pushed) => {
          const rnd = mulberry32(seed ^ 0x51ed270b);
          const ts = realTransforms(w, h, seed, 1).map((t) => ({
            ...t,
            s: pushed ? (rnd() < 0.5 ? -sMax : sMax) * (0.95 + 0.05 * rnd()) : t.s * sMax,
          }));
          const f = randomPlane(w * k, h * k, seed + 4);
          const g = randomPlane(w * k, h * k, seed + 5);
          const wf = decodeRealFrom(f, ts, k, 1);
          const wg = decodeRealFrom(g, ts, k, 1);
          expect(maxAbsDiff(wf, wg)).toBeLessThanOrEqual(sMax * maxAbsDiff(f, g) + 1e-3);
        },
      ),
      { numRuns: 100 },
    );
  }, 60_000);
});

describe("toRealTransforms", () => {
  it("dequantises s and o and preserves order and geometry", () => {
    const enc = syntheticEncoding(32, 32, 7, { forceMixed: true });
    const real = toRealTransforms(enc);
    const q = enc.params.quant;
    expect(real).toHaveLength(enc.transforms[0]!.length);
    enc.transforms[0]!.forEach((t, i) => {
      expect(real[i]).toEqual({
        rx: t.rx, ry: t.ry, size: t.size, dx: t.dx, dy: t.dy, iso: t.iso,
        s: dequantiseS(t.sQ, q), o: dequantiseO(t.oQ, q),
      });
    });
  });

  it("throws for a channel the encoding does not have", () => {
    expect(() => toRealTransforms(syntheticEncoding(16, 16, 1), 1)).toThrow(RangeError);
  });
});

describe("RangeErrors (R1.8)", () => {
  const w = 16;
  const h = 16;
  const ts = toRealTransforms(syntheticEncoding(w, h, 3));
  const start = randomPlane(w, h, 1);
  const run = (t: RealTransform[] = ts, k = 1, n = 1, s: Plane = start) => decodeReal(w, h, t, s, k, n);

  it("accepts the valid case", () => {
    expect(() => run()).not.toThrow();
  });
  it("rejects a bad zoom", () => {
    expect(() => run(ts, 0)).toThrow(/zoom/);
    expect(() => run(ts, 1.5)).toThrow(/zoom/);
    expect(() => run(ts, -2)).toThrow(/zoom/);
  });
  it("rejects bad iterations", () => {
    expect(() => run(ts, 1, -1)).toThrow(/iterations/);
    expect(() => run(ts, 1, 0.5)).toThrow(/iterations/);
  });
  it("rejects a start of the wrong size", () => {
    expect(() => run(ts, 1, 1, randomPlane(32, 16, 1))).toThrow(/start/);
  });
  it("rejects a gap and an overlap in the tiling", () => {
    expect(() => run(ts.slice(1))).toThrow(/uncovered/);
    expect(() => run([...ts, ts[0]!])).toThrow(/covered twice/);
  });
  it("rejects a domain outside the image", () => {
    expect(() => run(ts.map((t, i) => (i === 0 ? { ...t, dx: w - t.size } : t)))).toThrow(/domain/);
  });
  it("rejects iso outside 0-7", () => {
    expect(() => run(ts.map((t, i) => (i === 0 ? { ...t, iso: 8 as never } : t)))).toThrow(/iso/);
  });
  it("rejects non-finite s or o", () => {
    expect(() => run(ts.map((t, i) => (i === 0 ? { ...t, s: NaN } : t)))).toThrow(/finite/);
    expect(() => run(ts.map((t, i) => (i === 0 ? { ...t, o: Infinity } : t)))).toThrow(/finite/);
  });
  it("decodeRealFrom rejects a canvas that is not a multiple of the zoom", () => {
    expect(() => decodeRealFrom(randomPlane(15, 16, 1), ts, 2, 1)).toThrow(RangeError);
  });
});

describe("decodeReal worked example", () => {
  it("2x2 image of four size-1 blocks, each averaging the whole image: 0.5 * 25 + 10", () => {
    const one: RealTransform = { rx: 0, ry: 0, size: 1, dx: 0, dy: 0, iso: 0, s: 0.5, o: 10 };
    const four: RealTransform[] = [0, 1, 2, 3].map((i) => ({ ...one, rx: i % 2, ry: i >> 1 }));
    // A size-1 block's domain is 2x2, i.e. the whole 2x2 image; its mean is 25.
    const start = makePlane(2, 2, Float32Array.from([10, 20, 30, 40]));
    const out = decodeReal(2, 2, four, start, 1, 1);
    expect(Array.from(out.data)).toEqual([22.5, 22.5, 22.5, 22.5]);
  });
});