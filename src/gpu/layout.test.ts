import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  domainCount,
  domainGrid,
  indexOf,
  inDispatchRange,
  isOutOfRange,
  linearIndex,
  originOf,
  planDispatches,
  rangeCount,
  rangeGrid,
  workgroupOf,
} from "./layout";

const RUNS = { numRuns: 200 };

/** Same double loop as buildDomainPool in src/core/encoder.ts (domSize 16). */
function enumerate(width: number, height: number, stride: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let dy = 0; dy + 16 <= height; dy += stride) {
    for (let dx = 0; dx + 16 <= width; dx += stride) out.push([dx, dy]);
  }
  return out;
}

const size = fc.integer({ min: 1, max: 200 });
const stride = fc.integer({ min: 1, max: 12 }).map((k) => 2 * k);

describe("layout", () => {
  it("Feature: gpu-encoder, Property 1: Domain grid matches the CPU pool", () => {
    fc.assert(
      fc.property(size, size, stride, (w, h, st) => {
        const grid = domainGrid(w, h, st);
        const pool = enumerate(w, h, st);
        expect(domainCount(grid)).toBe(pool.length);
        if (w < 16 || h < 16) expect(domainCount(grid)).toBe(0);
        pool.forEach(([dx, dy], i) => {
          expect(originOf(grid, i)).toEqual({ x: dx, y: dy });
          expect(indexOf(grid, dx, dy)).toBe(i);
        });
      }),
      RUNS,
    );
  });

  it("Feature: gpu-encoder, Property 2: Dispatch plan covers every range once", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 1, max: 70 }),
        fc.integer({ min: 1, max: 6000 }),
        (count, limit, cap) => {
          const plan = planDispatches(count, limit, cap);
          const seen = new Uint8Array(count);
          for (const d of plan) {
            expect(d.dimX).toBeLessThanOrEqual(limit);
            expect(d.dimY).toBeLessThanOrEqual(limit);
            expect(d.count).toBeLessThanOrEqual(cap);
            expect(d.dimX * d.dimY).toBeGreaterThanOrEqual(d.count);
            for (let i = d.offset; i < d.offset + d.count; i++) seen[i] = (seen[i] ?? 0) + 1;
          }
          expect(seen.every((v) => v === 1)).toBe(true);
        },
      ),
      RUNS,
    );
  });

  it("Feature: gpu-encoder, Property 3: Workgroup coordinates round-trip", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2000 }),
        fc.integer({ min: 1, max: 70 }),
        (count, limit) => {
          let ok = true;
          for (const d of planDispatches(count, limit)) {
            for (let y = 0; y < d.dimY; y++) {
              for (let x = 0; x < d.dimX; x++) {
                const idx = linearIndex(d.offset, d.dimX, x, y);
                const back = workgroupOf(d.offset, d.dimX, idx);
                if (back.x !== x || back.y !== y) ok = false;
                if (isOutOfRange(idx, d.offset + d.count) !== idx >= d.offset + d.count) ok = false;
              }
            }
          }
          expect(ok).toBe(true);
          expect(isOutOfRange(count, count)).toBe(true);
          expect(isOutOfRange(count - 1, count)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("Feature: gpu-encoder, Property 3 (multi-dispatch): inDispatchRange selects exactly the dispatch's ranges", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1500 }),
        fc.integer({ min: 1, max: 40 }),
        fc.integer({ min: 1, max: 700 }),
        (count, limit, cap) => {
          const plan = planDispatches(count, limit, cap);
          const hits = new Uint8Array(count);
          for (const d of plan) {
            for (let y = 0; y < d.dimY; y++) {
              for (let x = 0; x < d.dimX; x++) {
                const idx = linearIndex(d.offset, d.dimX, x, y);
                const inside = inDispatchRange(d, x, y);
                // inside iff the index belongs to this dispatch
                expect(inside).toBe(idx >= d.offset && idx < d.offset + d.count);
                if (inside) hits[idx] = (hits[idx] ?? 0) + 1;
              }
            }
          }
          // every range handled exactly once across the plan; none past the end
          expect(hits.every((v) => v === 1)).toBe(true);
        },
      ),
      RUNS,
    );
  });

  it("range grid and invalid input", () => {
    expect(rangeCount(rangeGrid(64, 32))).toBe(32);
    expect(() => rangeGrid(60, 32)).toThrow(RangeError);
    expect(() => originOf(domainGrid(16, 16, 8), 1)).toThrow(RangeError);
    expect(() => indexOf(domainGrid(32, 32, 8), 4, 0)).toThrow(RangeError);
    expect(planDispatches(0, 10)).toEqual([]);
  });
});
