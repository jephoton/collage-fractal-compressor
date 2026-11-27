import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { toRealTransforms, type RealTransform } from "./realdecode";
import { mulberry32, syntheticEncoding } from "./synthetic";
import { rangeCellMap } from "./ladder";
import { inspectPixel } from "./inspect";

const dim = fc.constantFrom(16, 32, 48);
const seedArb = fc.integer({ min: 0, max: 0x7fffffff });

/** Synthetic mixed-size geometry with real s in [-sMax, sMax] and o in [-255, 255] (seeded). */
function realTransforms(width: number, height: number, seed: number, sMax: number): RealTransform[] {
  const enc = syntheticEncoding(width, height, seed, { forceMixed: true });
  const rnd = mulberry32(seed ^ 0x9e3779b9);
  return toRealTransforms(enc).map((t) => ({ ...t, s: (rnd() * 2 - 1) * sMax, o: (rnd() * 2 - 1) * 255 }));
}

describe("inspectPixel", () => {
  // Feature: effects, Property 24: inspection returns the covering block (optional)
  // **Validates: Requirements 14.1, 14.2**
  it("[P] Property 24: range rectangle contains the pixel, domain rectangle lies inside the photo, levels 0 to 3", () => {
    fc.assert(
      fc.property(
        dim,
        dim,
        seedArb,
        fc.integer({ min: 0, max: 3 }),
        fc.double({ min: 0.1, max: 0.99, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
        fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
        (w, h, seed, L, sMax, fx, fy) => {
          const ts = realTransforms(w, h, seed, sMax);
          const cellMap = rangeCellMap(w, h, ts);
          const scale = 2 ** L; // canvas pixels per photo pixel at level L
          const x = Math.floor(fx * w * scale);
          const y = Math.floor(fy * h * scale);
          const r = inspectPixel(ts, cellMap, x, y, scale);
          const t = ts[r.index]!;
          // The block of the first level: index, iso, s and o come from that transform.
          expect(r.iso).toBe(t.iso);
          expect(r.s).toBe(t.s);
          expect(r.o).toBe(t.o);
          // Range rectangle (canvas pixels at this scale) contains the pixel.
          expect(r.range).toEqual({ x: t.rx * scale, y: t.ry * scale, w: t.size * scale, h: t.size * scale });
          expect(r.range.x).toBeLessThanOrEqual(x);
          expect(x).toBeLessThan(r.range.x + r.range.w);
          expect(r.range.y).toBeLessThanOrEqual(y);
          expect(y).toBeLessThan(r.range.y + r.range.h);
          // Domain rectangle (photo pixels, side 2 * size) lies inside the photo.
          expect(r.domain).toEqual({ x: t.dx, y: t.dy, w: 2 * t.size, h: 2 * t.size });
          expect(r.domain.x).toBeGreaterThanOrEqual(0);
          expect(r.domain.y).toBeGreaterThanOrEqual(0);
          expect(r.domain.x + r.domain.w).toBeLessThanOrEqual(w);
          expect(r.domain.y + r.domain.h).toBeLessThanOrEqual(h);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("reports the transform at a known pixel", () => {
    const ts = realTransforms(16, 16, 7, 0.8);
    const cellMap = rangeCellMap(16, 16, ts);
    const r = inspectPixel(ts, cellMap, 0, 0, 1);
    expect(r.index).toBe(cellMap[0]);
  });
});
