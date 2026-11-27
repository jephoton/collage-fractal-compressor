import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { makePlane, downsample2x, type Plane } from "./image";
import { encodeGrey, encodePlane, DEFAULT_ENCODE_PARAMS, type Transform } from "./encoder";
import { dequantiseO, dequantiseS, DEFAULT_QUANT } from "./fit";
import { forwardMap } from "./isometry";
import { decodeReal, toRealTransforms } from "./realdecode";
import { psnr } from "./metrics";
import { mulberry32 } from "./synthetic";
import {
  DEFAULT_QUADTREE_PARAMS,
  bestFitBlock,
  encodeQuadtree,
  isCanonicalOrder,
  levelSizes,
  quadrants,
  strideAt,
  type QuadtreeParams,
} from "./quadtree";

// --- generators -----------------------------------------------------------

/** Seeded plane mixing noise, a gradient and flat patches, so some blocks split and some do not. */
function seededPlane(w: number, h: number, seed: number, kind: number): Plane {
  const rnd = mulberry32(seed);
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v: number;
      if (kind === 0) v = rnd() * 255; // noise
      else if (kind === 1) v = (x * 3 + y * 2) % 256 + rnd() * 6; // gradient + light noise
      else v = (x >> 4) % 2 === (y >> 4) % 2 ? 60 + rnd() * 3 : 40 + (x % 7) * 20; // flat / textured cells
      data[y * w + x] = Math.min(255, Math.max(0, v));
    }
  }
  return makePlane(w, h, data);
}

const thresholdArb = fc.constantFrom(0, 1, 3, 6, 12, 30, 80, Infinity);

const caseArb: fc.Arbitrary<{ plane: Plane; params: QuadtreeParams }> = fc
  .record({
    minRange: fc.constantFrom<4 | 8>(4, 8),
    maxRange: fc.constantFrom<8 | 16>(8, 16),
    w: fc.constantFrom(32, 48, 64),
    h: fc.constantFrom(32, 48, 64),
    seed: fc.integer({ min: 0, max: 1_000_000 }),
    kind: fc.integer({ min: 0, max: 2 }),
    threshold: thresholdArb,
  })
  .map(({ minRange, maxRange, w, h, seed, kind, threshold }) => ({
    plane: seededPlane(w, h, seed, kind),
    params: {
      ...DEFAULT_ENCODE_PARAMS,
      minRange: Math.min(minRange, maxRange) as 4 | 8,
      maxRange,
      domainStride: 8,
      splitThreshold: threshold,
    },
  }));

const runs = { numRuns: 100 };

/** Shrunk, isometry-permuted domain pixels and range pixels for a leaf, from the plane. */
function leafPixels(plane: Plane, t: Transform): { a: Float32Array; b: Float32Array } {
  const n = t.size;
  const dom = new Float32Array(4 * n * n);
  for (let y = 0; y < 2 * n; y++) {
    for (let x = 0; x < 2 * n; x++) dom[y * 2 * n + x] = plane.data[(t.dy + y) * plane.width + t.dx + x]!;
  }
  const shrunk = downsample2x(makePlane(2 * n, 2 * n, dom)).data;
  const map = forwardMap(t.iso, n);
  const a = new Float32Array(n * n);
  const b = new Float32Array(n * n);
  for (let i = 0; i < n * n; i++) {
    a[i] = shrunk[map[i]!]!;
    b[i] = plane.data[(t.ry + Math.floor(i / n)) * plane.width + t.rx + (i % n)]!;
  }
  return { a, b };
}

// --- properties -----------------------------------------------------------

describe("encodeQuadtree properties", () => {
  // Feature: adaptive-blocks, Property 1: Leaves tile the image in canonical order
  // **Validates: Requirements 1.5, 2.1, 2.8**
  it("[P1] leaves tile the image, aligned, domains inside, canonical order", () => {
    fc.assert(
      fc.property(caseArb, ({ plane, params }) => {
        const enc = encodeQuadtree(plane, params);
        const ts = enc.transforms[0]!;
        const cover = new Uint8Array(plane.width * plane.height);
        for (const t of ts) {
          expect(t.size).toBeGreaterThanOrEqual(params.minRange);
          expect(t.size).toBeLessThanOrEqual(params.maxRange);
          expect(Number.isInteger(Math.log2(t.size))).toBe(true);
          expect(t.rx % t.size).toBe(0);
          expect(t.ry % t.size).toBe(0);
          expect(t.dx).toBeGreaterThanOrEqual(0);
          expect(t.dy).toBeGreaterThanOrEqual(0);
          expect(t.dx + 2 * t.size).toBeLessThanOrEqual(plane.width);
          expect(t.dy + 2 * t.size).toBeLessThanOrEqual(plane.height);
          for (let y = t.ry; y < t.ry + t.size; y++) {
            for (let x = t.rx; x < t.rx + t.size; x++) cover[y * plane.width + x]!++;
          }
        }
        expect(cover.every((c) => c === 1)).toBe(true);
        expect(isCanonicalOrder(ts, params, plane.width)).toBe(true);
      }),
      runs,
    );
  });

  // Feature: adaptive-blocks, Property 2: The split rule
  // **Validates: Requirements 1.2, 1.3, 2.2, 2.3**
  it("[P2] leaves above minRange fit under the threshold; split parents exceeded it", () => {
    fc.assert(
      fc.property(caseArb, ({ plane, params }) => {
        const ts = encodeQuadtree(plane, params).transforms[0]!;
        for (const t of ts) {
          if (t.size > params.minRange) expect(t.collageRms).toBeLessThanOrEqual(params.splitThreshold);
          if (t.size < params.maxRange) {
            const ps = t.size * 2;
            const parent = bestFitBlock(plane, t.rx - (t.rx % ps), t.ry - (t.ry % ps), ps, params);
            expect(parent.collageRms).toBeGreaterThan(params.splitThreshold);
          }
        }
      }),
      runs,
    );
  });

  // Feature: adaptive-blocks, Property 3: Leaves are valid fits at the quantised values
  // **Validates: Requirements 2.4, 2.5, 1.4**
  it("[P3] |s| <= sMax, codes in range, collageRms matches quantised recomputation", () => {
    const q = DEFAULT_QUANT;
    fc.assert(
      fc.property(caseArb, ({ plane, params }) => {
        for (const t of encodeQuadtree(plane, params).transforms[0]!) {
          expect(Math.abs(dequantiseS(t.sQ, q))).toBeLessThanOrEqual(q.sMax + 1e-12);
          expect(Number.isInteger(t.sQ) && t.sQ >= 0 && t.sQ < 1 << q.sBits).toBe(true);
          expect(Number.isInteger(t.oQ) && t.oQ >= 0 && t.oQ < 1 << q.oBits).toBe(true);
          const { a, b } = leafPixels(plane, t);
          const s = dequantiseS(t.sQ, q);
          const o = dequantiseO(t.oQ, q);
          let e = 0;
          for (let i = 0; i < a.length; i++) e += (s * a[i]! + o - b[i]!) ** 2;
          const stored = t.collageRms ** 2 * a.length;
          // The encoder gets E from moments (cancellation noise near E = 0), so compare E
          // with a small absolute floor; sqrt would amplify that noise in the RMS.
          expect(Math.abs(stored - e)).toBeLessThanOrEqual(1e-9 * e + 1e-6);
        }
      }),
      runs,
    );
  });

  // Feature: adaptive-blocks, Property 4: Lower thresholds refine higher thresholds
  // **Validates: Requirements 2.6, 1.6**
  it("[P4] a lower threshold refines a higher one; Infinity gives uniform maxRange", () => {
    fc.assert(
      fc.property(caseArb, thresholdArb, ({ plane, params }, other) => {
        const lo = Math.min(params.splitThreshold, other);
        const hi = Math.max(params.splitThreshold, other);
        const fine = encodeQuadtree(plane, { ...params, splitThreshold: lo }).transforms[0]!;
        const coarse = encodeQuadtree(plane, { ...params, splitThreshold: hi }).transforms[0]!;
        // Every fine leaf lies inside some coarse leaf (both tile, so this is refinement).
        for (const f of fine) {
          const inside = coarse.some(
            (c) =>
              f.rx >= c.rx && f.ry >= c.ry && f.rx + f.size <= c.rx + c.size && f.ry + f.size <= c.ry + c.size,
          );
          expect(inside).toBe(true);
        }
        const uniform = encodeQuadtree(plane, { ...params, splitThreshold: Infinity }).transforms[0]!;
        expect(uniform.every((t) => t.size === params.maxRange)).toBe(true);
        expect(uniform.length).toBe((plane.width / params.maxRange) * (plane.height / params.maxRange));
      }),
      runs,
    );
  });

  // Feature: adaptive-blocks, Property 5: minRange = maxRange = 8 equals encodePlane
  // **Validates: Requirements 2.7**
  it("[P5] minRange = maxRange = 8 equals encodePlane", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(16, 24, 32),
        fc.constantFrom(16, 24, 32),
        fc.integer({ min: 0, max: 100000 }),
        fc.integer({ min: 0, max: 2 }),
        thresholdArb,
        (w, h, seed, kind, threshold) => {
          const plane = seededPlane(w, h, seed, kind);
          const params: QuadtreeParams = {
            ...DEFAULT_ENCODE_PARAMS,
            minRange: 8,
            maxRange: 8,
            splitThreshold: threshold,
          };
          expect(encodeQuadtree(plane, params).transforms[0]).toEqual(encodePlane(plane, 8, params));
        },
      ),
      runs,
    );
  });

  // Feature: adaptive-blocks, Property 6: Determinism
  // **Validates: Requirements 1.7**
  it("[P6] encoding is deterministic", () => {
    fc.assert(
      fc.property(caseArb, ({ plane, params }) => {
        const a = encodeQuadtree(plane, params);
        const b = encodeQuadtree(makePlane(plane.width, plane.height, plane.data.slice()), params);
        expect(JSON.stringify(a)).toBe(JSON.stringify(b));
      }),
      runs,
    );
  });
});

// --- unit tests -----------------------------------------------------------

describe("encodeQuadtree validation", () => {
  const flat = (w: number, h: number) => makePlane(w, h, new Float32Array(w * h).fill(100));
  const p: QuadtreeParams = { ...DEFAULT_QUADTREE_PARAMS };

  it("rejects sides that are not a multiple of maxRange, naming the rule", () => {
    expect(() => encodeQuadtree(flat(40, 32), p)).toThrow(/multiple of maxRange 16/);
    expect(() => encodeQuadtree(flat(32, 40), p)).toThrow(RangeError);
  });

  it("rejects images smaller than 2 * maxRange, naming the rule", () => {
    expect(() => encodeQuadtree(flat(16, 32), p)).toThrow(/at least 2 \* maxRange = 32/);
    expect(() => encodeQuadtree(flat(32, 16), p)).toThrow(RangeError);
  });

  it("accepts the smallest valid size (32x32)", () => {
    expect(encodeQuadtree(flat(32, 32), p).transforms[0]!.length).toBeGreaterThan(0);
  });

  it("rejects minRange > maxRange", () => {
    const bad = { ...p, minRange: 16 as unknown as 8, maxRange: 8 } as QuadtreeParams;
    expect(() => encodeQuadtree(flat(32, 32), bad)).toThrow(/minRange/);
  });

  it("rejects negative and NaN thresholds", () => {
    expect(() => encodeQuadtree(flat(32, 32), { ...p, splitThreshold: -1 })).toThrow(/splitThreshold/);
    expect(() => encodeQuadtree(flat(32, 32), { ...p, splitThreshold: NaN })).toThrow(/splitThreshold/);
  });

  it("strideAt scales with block size and levelSizes lists largest first", () => {
    expect(strideAt(p, 16)).toBe(16);
    expect(strideAt(p, 8)).toBe(8);
    expect(strideAt(p, 4)).toBe(4);
    expect(levelSizes(p)).toEqual([16, 8, 4]);
    expect(levelSizes({ ...p, minRange: 8 })).toEqual([16, 8]);
  });

  it("quadrants are in Z-order inside the parent", () => {
    expect(quadrants(16, 32, 16)).toEqual([
      { rx: 16, ry: 32, size: 8 },
      { rx: 24, ry: 32, size: 8 },
      { rx: 16, ry: 40, size: 8 },
      { rx: 24, ry: 40, size: 8 },
    ]);
  });

  it("isCanonicalOrder rejects a swapped pair", () => {
    const ts = encodeQuadtree(seededPlane(32, 32, 7, 0), { ...p, splitThreshold: 0 }).transforms[0]!;
    expect(isCanonicalOrder(ts, p, 32)).toBe(true);
    const swapped = [ts[1]!, ts[0]!, ...ts.slice(2)];
    expect(isCanonicalOrder(swapped, p, 32)).toBe(false);
  });
});

describe("quadtree quality guard", () => {
  // Pinned guard: 64x64 synthetic image, decode from mid-grey, 12 iterations, zoom 1.
  it("quadtree zoom-1 PSNR is at least fixed 8x8 minus 0.1 dB", () => {
    const w = 64;
    const rnd = mulberry32(2026);
    const data = new Float32Array(w * w);
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        const smooth = 128 + 70 * Math.sin(x / 9) * Math.cos(y / 11);
        const edge = x > 30 && y < 40 ? 50 : 0;
        const tex = ((x * 5 + y * 3) % 17) * 3;
        data[y * w + x] = Math.min(255, Math.max(0, smooth + edge + tex * (x > 20 ? 1 : 0) + rnd() * 4));
      }
    }
    const plane = makePlane(w, w, data);
    const start = makePlane(w, w, new Float32Array(w * w).fill(128));
    const dec = (enc: ReturnType<typeof encodeGrey>) =>
      decodeReal(w, w, toRealTransforms(enc), start, 1, 12);

    const fixed = psnr(plane.data, dec(encodeGrey(plane, DEFAULT_ENCODE_PARAMS)).data);
    const quad = psnr(
      plane.data,
      dec(encodeQuadtree(plane, { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: 4 })).data,
    );
    // Recorded 2026-11: fixed 8x8 = 26.121 dB, quadtree (threshold 4) = 27.376 dB.
    expect(quad).toBeGreaterThanOrEqual(fixed - 0.1);
    expect(fixed).toBeGreaterThan(26.0);
    expect(quad).toBeGreaterThan(27.2);
  });
});
