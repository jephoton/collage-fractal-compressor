import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { makePlane, type Plane } from "../core/image";
import { mulberry32 } from "../core/synthetic";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree } from "../core/quadtree";
import { decodeReal, toRealTransforms } from "../core/realdecode";
import { buildRangeMap, validateTransforms } from "./decodelayout";

function noisePlane(w: number, h: number, seed: number): Plane {
  const rnd = mulberry32(seed);
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = Math.min(255, ((x * 3 + y * 2) % 200) + rnd() * 55);
  return makePlane(w, h, d);
}

function constant(w: number, h: number, v: number): Plane {
  return makePlane(w, h, new Float32Array(w * h).fill(v));
}

describe("quadtree encodings and the decode layout", () => {
  it("Feature: adaptive-blocks, Property 7: mixed-size encodings are accepted and contract", () => {
    // **Validates: Requirements 3.1, 3.2**
    fc.assert(
      fc.property(
        fc.constantFrom(32, 48),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 2 }),
        (size, seed, n, k) => {
          const params = { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: 3 };
          const enc = encodeQuadtree(noisePlane(size, size, seed), params);
          const ts = toRealTransforms(enc);
          validateTransforms(size, size, ts);
          const map = buildRangeMap(size, size, ts, k);
          expect(map.length).toBe(size * k * size * k);
          const a = decodeReal(size, size, ts, constant(size, size, 0), k, n);
          const b = decodeReal(size, size, ts, constant(size, size, 255), k, n);
          let maxDiff = 0;
          for (let i = 0; i < a.data.length; i++) maxDiff = Math.max(maxDiff, Math.abs(a.data[i]! - b.data[i]!));
          expect(maxDiff).toBeLessThanOrEqual(params.quant.sMax ** n * 255 + 1e-3);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("a noisy image produces more than one block size", () => {
    const enc = encodeQuadtree(halfNoise(32, 32, 5), { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: 3 });
    const sizes = new Set(enc.transforms[0]!.map((t) => t.size));
    expect(sizes.size).toBeGreaterThan(1);
  });
});

function halfNoise(w: number, h: number, seed: number): Plane {
  const rnd = mulberry32(seed);
  return makePlane(w, h, Float32Array.from({ length: w * h }, (_, i) => (i % w < w / 2 ? 100 : rnd() * 255)));
}
