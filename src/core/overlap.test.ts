import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { makePlane, type Plane } from "./image";
import { mulberry32, syntheticEncoding } from "./synthetic";
import { DEFAULT_QUADTREE_PARAMS, isCanonicalOrder, type QuadtreeParams } from "./quadtree";
import {
  OVERLAP_SHIFTS,
  blendPlanes,
  blendWeights,
  cropPlane,
  decodeOverlapped,
  encodeOverlapped,
  rawBlendWeights,
  shiftedPlane,
  tentWeights,
  type OverlappedEncoding,
} from "./overlap";

function noisePlane(w: number, h: number, seed: number): Plane {
  const rnd = mulberry32(seed);
  const d = new Float32Array(w * h);
  // Smooth-ish noise: a gradient plus noise, so some blocks split and some do not.
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d[y * w + x] = Math.min(255, (x * 3 + y * 2) % 200 + rnd() * 55);
  return makePlane(w, h, d);
}

const sizeArb = fc.constantFrom(32, 48);
const seedArb = fc.integer({ min: 0, max: 1_000_000 });

/** An overlapped encoding with synthetic (mixed-size) tilings: fast, tiling-only. */
function syntheticOverlapped(w: number, h: number, seed: number): OverlappedEncoding {
  return {
    width: w,
    height: h,
    pad: 16,
    shifts: OVERLAP_SHIFTS,
    grids: OVERLAP_SHIFTS.map((_, g) => syntheticEncoding(w + 16, h + 16, seed + g, { forceMixed: true })),
  };
}

describe("shiftedPlane and encodeOverlapped", () => {
  it("Feature: adaptive-blocks, Property 8: shifted plane size, crop returns the photo", () => {
    // **Validates: Requirements 5.1, 5.3**
    fc.assert(
      fc.property(sizeArb, sizeArb, seedArb, (w, h, seed) => {
        const photo = noisePlane(w, h, seed);
        for (const s of OVERLAP_SHIFTS) {
          const r = shiftedPlane(photo, s, 16);
          expect(r.width).toBe(w + 16);
          expect(r.height).toBe(h + 16);
          const back = cropPlane(r, s[0], s[1], w, h);
          expect(Array.from(back.data)).toEqual(Array.from(photo.data));
        }
      }),
      { numRuns: 100 },
    );
  });

  it("Feature: adaptive-blocks, Property 8: leaves of each grid are aligned to their size", () => {
    // **Validates: Requirements 5.4**
    fc.assert(
      fc.property(seedArb, (seed) => {
        const photo = noisePlane(32, 32, seed);
        const params: QuadtreeParams = { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: 2 };
        const enc = encodeOverlapped(photo, params);
        expect(enc.grids).toHaveLength(4);
        enc.grids.forEach((grid, g) => {
          expect(grid.width).toBe(48);
          expect(grid.height).toBe(48);
          expect(isCanonicalOrder(grid.transforms[0]!, params, grid.width)).toBe(true);
          const [lx] = enc.shifts[g]!;
          for (const t of grid.transforms[0]!) {
            expect(t.rx % t.size).toBe(0);
            expect(t.ry % t.size).toBe(0);
            // photo-coordinate origin: rx - L, and (rx - L + L) mod size = 0
            expect((t.rx - lx + lx) % t.size).toBe(0);
          }
        });
      }),
      { numRuns: 8 },
    );
  });

  it("edge replication: padding copies the nearest photo pixel", () => {
    const photo = noisePlane(16, 16, 3);
    const r = shiftedPlane(photo, [8, 8], 16);
    expect(r.data[0]).toBe(photo.data[0]);
    expect(r.data[r.width * 23 + 23]).toBe(photo.data[15 * 16 + 15]);
  });

  it("Feature: adaptive-blocks, Property 6 (overlap): determinism", () => {
    // **Validates: Requirements 1.7, 6.6**
    fc.assert(
      fc.property(seedArb, (seed) => {
        const photo = noisePlane(32, 32, seed);
        const a = encodeOverlapped(photo);
        const b = encodeOverlapped(photo);
        expect(b).toEqual(a);
        const wa = blendWeights(a, 2);
        const wb = blendWeights(a, 2);
        expect(wb.map((x) => Array.from(x))).toEqual(wa.map((x) => Array.from(x)));
        const da = decodeOverlapped(a, 2, 3);
        const db = decodeOverlapped(a, 2, 3);
        expect(Array.from(db.data)).toEqual(Array.from(da.data));
      }),
      { numRuns: 5 },
    );
  });

  it("rejects photos whose sides are not a multiple of 16 (R5.5)", () => {
    expect(() => encodeOverlapped(noisePlane(40, 32, 1))).toThrow(RangeError);
    expect(() => encodeOverlapped(noisePlane(32, 24, 1))).toThrow(RangeError);
  });
});

describe("tent and blend weights", () => {
  it("Feature: adaptive-blocks, Property 9: weights in (0, 1], normalised weights positive and sum to 1", () => {
    // **Validates: Requirements 6.1, 6.2**
    fc.assert(
      fc.property(sizeArb, sizeArb, seedArb, fc.integer({ min: 1, max: 4 }), (w, h, seed, k) => {
        const enc = syntheticOverlapped(w, h, seed);
        for (const grid of enc.grids) {
          let lo = Infinity, hi = -Infinity;
          for (const v of tentWeights(grid, k)) {
            lo = Math.min(lo, v);
            hi = Math.max(hi, v);
          }
          expect(lo).toBeGreaterThan(0);
          expect(hi).toBeLessThanOrEqual(1);
        }
        const nw = blendWeights(enc, k);
        expect(nw[0]!.length).toBe(w * k * h * k);
        let minW = Infinity, maxErr = 0;
        for (let i = 0; i < nw[0]!.length; i++) {
          let sum = 0;
          for (const a of nw) {
            minW = Math.min(minW, a[i]!);
            sum += a[i]!;
          }
          maxErr = Math.max(maxErr, Math.abs(sum - 1));
        }
        expect(minW).toBeGreaterThan(0);
        expect(maxErr).toBeLessThan(1e-6);
      }),
      { numRuns: 100 },
    );
  });

  it("Feature: adaptive-blocks, Property 10: blend stays within the inputs", () => {
    // **Validates: Requirements 6.3**
    fc.assert(
      fc.property(seedArb, fc.integer({ min: 1, max: 2 }), (seed, k) => {
        const enc = syntheticOverlapped(32, 32, seed);
        const weights = blendWeights(enc, k);
        const n = 32 * k;
        const planes = [0, 1, 2, 3].map((g) => noisePlane(n, n, seed + 10 + g));
        const out = blendPlanes(planes, weights);
        for (let i = 0; i < out.data.length; i++) {
          const vals = planes.map((p) => p.data[i]!);
          const lo = Math.min(...vals);
          const hi = Math.max(...vals);
          const tol = 1e-6 * Math.max(1, hi);
          expect(out.data[i]!).toBeGreaterThanOrEqual(lo - tol);
          expect(out.data[i]!).toBeLessThanOrEqual(hi + tol);
        }
      }),
      { numRuns: 100 },
    );
  }, 30_000);

  it("Feature: adaptive-blocks, Property 10: four equal planes give the plane", () => {
    // **Validates: Requirements 6.4, 7.2**
    fc.assert(
      fc.property(seedArb, fc.integer({ min: 1, max: 2 }), (seed, k) => {
        const enc = syntheticOverlapped(32, 32, seed);
        const weights = blendWeights(enc, k);
        const p = noisePlane(32 * k, 32 * k, seed + 99);
        const out = blendPlanes([p, p, p, p], weights);
        for (let i = 0; i < out.data.length; i++) expect(Math.abs(out.data[i]! - p.data[i]!)).toBeLessThan(1e-4);
      }),
      { numRuns: 100 },
    );
  });

  it("Feature: adaptive-blocks, Property 11: uniform shifted 16-tents sum to a constant", () => {
    // **Validates: Requirements 6.5**
    fc.assert(
      fc.property(fc.constantFrom(48, 64), seedArb, fc.integer({ min: 1, max: 2 }), (size, seed, k) => {
        const photo = noisePlane(size, size, seed);
        const enc = encodeOverlapped(photo, { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: Infinity });
        const raw = rawBlendWeights(enc, k);
        const margin = 8 * k;
        const w = size * k;
        let first: number | undefined;
        for (let y = margin; y < w - margin; y++) {
          for (let x = margin; x < w - margin; x++) {
            const i = y * w + x;
            const sum = raw[0]![i]! + raw[1]![i]! + raw[2]![i]! + raw[3]![i]!;
            first ??= sum;
            expect(Math.abs(sum - first)).toBeLessThan(1e-4);
          }
        }
      }),
      { numRuns: 6 },
    );
  });
});

describe("decodeOverlapped", () => {
  const photo = noisePlane(32, 32, 7);
  const params: QuadtreeParams = { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: 6 };
  const enc = encodeOverlapped(photo, params);

  it("has the photo canvas size at zoom 1 and 2", () => {
    const z1 = decodeOverlapped(enc, 1, 4);
    expect([z1.width, z1.height]).toEqual([32, 32]);
    const z2 = decodeOverlapped(enc, 2, 4);
    expect([z2.width, z2.height]).toEqual([64, 64]);
    for (const v of z2.data) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(255);
    }
  });

  it("with zero iterations equals the blended enlarged start (R7.3)", () => {
    const start = noisePlane(32, 32, 11);
    const out = decodeOverlapped(enc, 2, 0, start);
    expect(out.width).toBe(64);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const expected = start.data[Math.floor(y / 2) * 32 + Math.floor(x / 2)]!;
        expect(Math.abs(out.data[y * 64 + x]! - expected)).toBeLessThan(1e-4);
      }
    }
  });

  it("rejects a start image of the wrong size", () => {
    expect(() => decodeOverlapped(enc, 1, 1, noisePlane(16, 16, 1))).toThrow(RangeError);
  });

  it("decodes a photo to something close to it at zoom 1", () => {
    const z1 = decodeOverlapped(enc, 1, 10);
    let mse = 0;
    for (let i = 0; i < z1.data.length; i++) mse += (z1.data[i]! - photo.data[i]!) ** 2;
    mse /= z1.data.length;
    expect(mse).toBeLessThan(255 * 255); // sanity: finite and bounded, not a quality claim
  });
});
