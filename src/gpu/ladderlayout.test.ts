import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { rangeCellMap } from "../core/ladder";
import { toRealTransforms, type RealTransform } from "../core/realdecode";
import { syntheticEncoding } from "../core/synthetic";
import {
  buildCellMap,
  LADDER_PARAMS_BYTES,
  LADDER_WG,
  ladderDispatch,
  packLadderParams,
  requiredLadderLimits,
  unpackLadderParams,
  type LadderParams,
} from "./ladderlayout";

const dim = fc.constantFrom(16, 32, 48);
const seedArb = fc.integer({ min: 0, max: 0x7fffffff });
const u = fc.integer({ min: 0, max: 0xffffff });

const paramsArb: fc.Arbitrary<LadderParams> = fc.record({
  width: fc.integer({ min: 4, max: 4096 }),
  height: fc.integer({ min: 4, max: 4096 }),
  level: fc.integer({ min: 0, max: 10 }),
  ox: u,
  oy: u,
  outW: fc.integer({ min: 1, max: 4096 }),
  outH: fc.integer({ min: 1, max: 4096 }),
  z64: fc.integer({ min: 1, max: 64 * 1024 }),
  cellsPerRow: fc.integer({ min: 1, max: 1024 }),
  baseW: fc.integer({ min: 4, max: 4096 }),
});

const sample: LadderParams = {
  width: 64, height: 32, level: 3, ox: 5, oy: 6, outW: 100, outH: 50, z64: 128, cellsPerRow: 16, baseW: 64,
};

describe("ladder params", () => {
  // Feature: effects, Property 19 (layout part): params round-trip
  // **Validates: Requirements 10.1, 10.2**
  it("[P] Property 19 (params): unpackLadderParams(packLadderParams(p)) equals p", () => {
    fc.assert(
      fc.property(paramsArb, (p) => {
        const w = packLadderParams(p);
        expect(w).toBeInstanceOf(Uint32Array);
        expect(w.length).toBe(12);
        expect(w.length * 4).toBe(LADDER_PARAMS_BYTES);
        // colour spec R5.1: the unpacked params always carry the shift (0 when absent in p)
        expect(unpackLadderParams(w)).toEqual({ ...p, shift: 0 });
      }),
      { numRuns: 100 },
    );
  });

  // Feature: colour, Property 14: ladder params round-trip with the shift
  // **Validates: Requirements 5.1**
  it("[P] Property 14: shift 0 or 1 round-trips through word 10; the buffer stays 48 bytes", () => {
    fc.assert(
      fc.property(paramsArb, fc.constantFrom(0 as const, 1 as const), (p, shift) => {
        const w = packLadderParams({ ...p, shift });
        expect(w.length * 4).toBe(LADDER_PARAMS_BYTES);
        expect(LADDER_PARAMS_BYTES).toBe(48);
        expect(w[10]).toBe(shift);
        expect(w[11]).toBe(0);
        expect(unpackLadderParams(w)).toEqual({ ...p, shift });
      }),
      { numRuns: 100 },
    );
  });

  it("rejects a shift other than 0 and 1 (2, -1, 0.5, NaN)", () => {
    for (const bad of [2, -1, 0.5, Number.NaN]) {
      expect(() => packLadderParams({ ...sample, shift: bad as unknown as 0 })).toThrow(RangeError);
    }
    expect(() => packLadderParams({ ...sample, shift: 0 })).not.toThrow();
    expect(() => packLadderParams({ ...sample, shift: 1 })).not.toThrow();
    const w = packLadderParams(sample);
    w[10] = 2;
    expect(() => unpackLadderParams(w)).toThrow(RangeError);
  });

  it("constants and word order: width, height, level, ox, oy, outW, outH, z64, cellsPerRow, baseW, pad, pad", () => {
    expect(LADDER_WG).toBe(8);
    expect(LADDER_PARAMS_BYTES).toBe(48);
    expect([...packLadderParams(sample)]).toEqual([64, 32, 3, 5, 6, 100, 50, 128, 16, 64, 0, 0]);
    // word 10 is the chroma shift (colour spec), word 11 stays padding
    expect([...packLadderParams({ ...sample, shift: 1 })]).toEqual([64, 32, 3, 5, 6, 100, 50, 128, 16, 64, 1, 0]);
  });

  it("throws RangeError for fractional, negative, out-of-range level, and zero output size", () => {
    expect(() => packLadderParams({ ...sample, level: 11 })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, level: -1 })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, level: 1.5 })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, ox: -1 })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, oy: 0.5 })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, outW: 0 })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, outH: 0 })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, z64: 0 })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, width: NaN })).toThrow(RangeError);
    expect(() => packLadderParams({ ...sample, level: 10 })).not.toThrow();
    expect(() => packLadderParams({ ...sample, level: 0 })).not.toThrow();
  });

  it("unpack rejects a word array of the wrong length", () => {
    expect(() => unpackLadderParams(new Uint32Array(11))).toThrow(RangeError);
    expect(() => unpackLadderParams(new Uint32Array(13))).toThrow(RangeError);
  });
});

describe("requiredLadderLimits", () => {
  // Feature: effects, Property 19 (layout part): limits are monotone in output size and count
  // **Validates: Requirements 10.1, 10.2**
  it("[P] Property 19 (limits): every entry is non-decreasing in outW, outH and count", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2048 }), fc.integer({ min: 1, max: 2048 }),
        fc.integer({ min: 0, max: 2048 }), fc.integer({ min: 0, max: 2048 }),
        fc.integer({ min: 1, max: 5000 }), fc.integer({ min: 0, max: 5000 }),
        fc.constantFrom(16, 64, 512),
        (w1, h1, dw, dh, c1, dc, size) => {
          const a = requiredLadderLimits(size, size, c1, w1, h1);
          const b = requiredLadderLimits(size, size, c1 + dc, w1 + dw, h1 + dh);
          expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
          for (const k of Object.keys(a)) expect(b[k]!).toBeGreaterThanOrEqual(a[k]!);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("names the output buffer and the dispatch dimension", () => {
    const small = requiredLadderLimits(64, 64, 10, 8, 8);
    const big = requiredLadderLimits(64, 64, 10, 4096, 4096);
    expect(big.maxStorageBufferBindingSize!).toBeGreaterThanOrEqual(4096 * 4096 * 4);
    expect(big.maxBufferSize!).toBeGreaterThanOrEqual(4096 * 4096 * 4);
    expect(big.maxComputeWorkgroupsPerDimension!).toBeGreaterThanOrEqual(512);
    expect(small.maxComputeInvocationsPerWorkgroup).toBe(64);
  });
});

describe("ladderDispatch", () => {
  it("is ceil(out / 8) per axis, including non-multiples of 8", () => {
    expect(ladderDispatch(8, 8)).toEqual({ x: 1, y: 1 });
    expect(ladderDispatch(9, 8)).toEqual({ x: 2, y: 1 });
    expect(ladderDispatch(1, 1)).toEqual({ x: 1, y: 1 });
    expect(ladderDispatch(7, 17)).toEqual({ x: 1, y: 3 });
    expect(ladderDispatch(1024, 1023)).toEqual({ x: 128, y: 128 });
  });

  it("[P] covers every pixel with fewer than 8 spare per axis", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4096 }), fc.integer({ min: 1, max: 4096 }), (w, h) => {
        const d = ladderDispatch(w, h);
        expect(d.x * 8).toBeGreaterThanOrEqual(w);
        expect(d.x * 8 - w).toBeLessThan(8);
        expect(d.y * 8).toBeGreaterThanOrEqual(h);
        expect(d.y * 8 - h).toBeLessThan(8);
      }),
      { numRuns: 100 },
    );
  });

  it("throws RangeError for zero, negative or fractional sizes", () => {
    expect(() => ladderDispatch(0, 8)).toThrow(RangeError);
    expect(() => ladderDispatch(8, 0)).toThrow(RangeError);
    expect(() => ladderDispatch(-8, 8)).toThrow(RangeError);
    expect(() => ladderDispatch(8.5, 8)).toThrow(RangeError);
  });
});

function ts(w: number, h: number, seed: number): RealTransform[] {
  return toRealTransforms(syntheticEncoding(w, h, seed, { forceMixed: true }));
}

describe("buildCellMap", () => {
  // Feature: effects, Property 19 (layout part): buildCellMap equals rangeCellMap and locates blocks
  // **Validates: Requirements 9.7, 10.1**
  it("[P] Property 19 (cell map): equals rangeCellMap and every cell names a block containing it", () => {
    fc.assert(
      fc.property(dim, dim, seedArb, (w, h, seed) => {
        const t = ts(w, h, seed);
        const map = buildCellMap(w, h, t);
        expect(map).toBeInstanceOf(Uint32Array);
        expect([...map]).toEqual([...rangeCellMap(w, h, t)]);
        const cols = w / 4;
        for (let cy = 0; cy < h / 4; cy++) {
          for (let cx = 0; cx < cols; cx++) {
            const r = t[map[cy * cols + cx]!]!;
            expect(r.rx).toBeLessThanOrEqual(cx * 4);
            expect(r.ry).toBeLessThanOrEqual(cy * 4);
            expect(r.rx + r.size).toBeGreaterThanOrEqual(cx * 4 + 4);
            expect(r.ry + r.size).toBeGreaterThanOrEqual(cy * 4 + 4);
          }
        }
      }),
      { numRuns: 50 },
    );
  });

  it("throws RangeError for a gap, a duplicate, and a size that is not a multiple of 4", () => {
    const t = ts(16, 16, 3);
    expect(() => buildCellMap(16, 16, t.slice(1))).toThrow(RangeError);
    expect(() => buildCellMap(16, 16, [...t, t[0]!])).toThrow(RangeError);
    expect(() => buildCellMap(18, 16, t)).toThrow(RangeError);
    expect(() => buildCellMap(16, 14, t)).toThrow(RangeError);
  });
});
