import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { inverseMap, ISOMETRIES } from "../core/isometry";
import {
  TOPK,
  buildInverseMaps,
  checkLimits,
  packDispatch,
  packFinalists,
  packParams,
  readFinalists,
  requiredLimits,
  resultBufferBytes,
  unpackDispatch,
  unpackFinalists,
  unpackParams,
  workgroupMemoryBytes,
  type Params,
} from "./buffers";
import { better, SENTINEL_KEY, type Candidate } from "./candidate";
import { domainCount, domainGrid, originOf } from "./layout";

const RUNS = { numRuns: 200 };

describe("buffers", () => {
  it("Feature: gpu-encoder, Property 4: Workgroup memory formula and 16 KB bound", () => {
    fc.assert(
      fc.property(fc.constantFrom(4, 8, 16), fc.constantFrom(64, 128, 256), (r, wg) => {
        const bytes = workgroupMemoryBytes(r, wg);
        expect(bytes).toBe(8 * r * r * 4 + wg * TOPK * 8);
        expect(bytes).toBeLessThanOrEqual(16384);
      }),
      RUNS,
    );
    expect(workgroupMemoryBytes(8, 256)).toBe(10240);
    expect(workgroupMemoryBytes(16, 256)).toBe(16384);
  });

  it("Feature: gpu-encoder, Property 5: Required limits monotone in image size", () => {
    // Monotone per dimension (w1 <= w2 and h1 <= h2). "Fewer pixels" alone is not
    // enough: a tall thin image has more domains than a squarer one with more pixels.
    const dim = fc.integer({ min: 1, max: 40 }).map((k) => 8 * k);
    fc.assert(
      fc.property(dim, dim, dim, dim, (w1, h1, dw, dh) => {
        const a = requiredLimits(w1, h1, DEFAULT_ENCODE_PARAMS);
        const b = requiredLimits(w1 + dw, h1 + dh, DEFAULT_ENCODE_PARAMS);
        for (const k of Object.keys(a)) expect(a[k]!).toBeLessThanOrEqual(b[k]!);
      }),
      RUNS,
    );
  });

  it("Feature: gpu-encoder, Property 6: checkLimits returns exactly the shortfalls", () => {
    const names = ["a", "b", "c", "d", "e"];
    const limits = fc.tuple(...names.map(() => fc.integer({ min: 0, max: 20 })));
    fc.assert(
      fc.property(limits, limits, (req, act) => {
        const required = Object.fromEntries(names.map((n, i) => [n, req[i]!]));
        const actual = Object.fromEntries(names.map((n, i) => [n, act[i]!]));
        const out = checkLimits(required, actual);
        const expected = names.filter((_, i) => act[i]! < req[i]!);
        expect(out.map((s) => s.limit)).toEqual(expected);
        for (const s of out) {
          expect(s.required).toBe(required[s.limit]);
          expect(s.actual).toBe(actual[s.limit]);
        }
        expect(out.length === 0).toBe(expected.length === 0);
      }),
      RUNS,
    );
  });

  it("Feature: gpu-encoder, Property 7: Params round-trip and 16-byte multiple", () => {
    const u = fc.integer({ min: 0, max: 0xffffffff });
    const params = fc.record({
      width: u,
      height: u,
      stride: u,
      rangeCount: u,
      domainCols: u,
      domainRows: u,
      sBits: fc.integer({ min: 1, max: 8 }),
      oBits: fc.integer({ min: 1, max: 8 }),
      dispatchX: u,
      sMax: fc.float({ min: 0, max: 1, noNaN: true }),
    });
    fc.assert(
      fc.property(params, (p: Params) => {
        const w = packParams(p);
        expect((w.length * 4) % 16).toBe(0);
        expect(unpackParams(w)).toEqual(p); // fc.float yields f32 values, so sMax is exact
      }),
      RUNS,
    );
  });

  it("Feature: gpu-encoder, Property 8: Finalist list round-trip", () => {
    const geom = fc.record({
      w: fc.integer({ min: 16, max: 120 }),
      h: fc.integer({ min: 16, max: 120 }),
      st: fc.integer({ min: 1, max: 8 }).map((k) => 2 * k),
    });
    fc.assert(
      fc.property(
        geom,
        fc.integer({ min: 1, max: TOPK }),
        fc.array(fc.float({ min: 0, max: 1e7, noNaN: true }), { minLength: TOPK, maxLength: TOPK }),
        fc.infiniteStream(fc.nat()),
        ({ w, h, st }, n, errs, rnd) => {
          const grid = domainGrid(w, h, st);
          const total = domainCount(grid) * 8;
          const it = rnd[Symbol.iterator]();
          const keys = new Set<number>();
          while (keys.size < Math.min(n, total)) keys.add(it.next().value! % total);
          const list: Candidate[] = [...keys].map((key, i) => ({ key, err: errs[i]! })).sort((x, y) => (better(x, y) ? -1 : 1));
          const words = packFinalists(list);
          expect(words.byteLength).toBe(32);
          const back = unpackFinalists(words);
          expect(back).toEqual(list);
          for (const c of back) {
            const o = originOf(grid, Math.floor(c.key / 8));
            expect(o.x % st).toBe(0);
            expect(o.y % st).toBe(0);
            expect(c.key % 8).toBeLessThan(8);
          }
        },
      ),
      RUNS,
    );
  });

  it("sentinel padding, empty list, and invalid sizes", () => {
    const w = packFinalists([{ key: 5, err: 1.5 }]);
    expect(w[2]).toBe(SENTINEL_KEY);
    expect(w[3]).toBe(new Uint32Array(new Float32Array([Infinity]).buffer)[0]);
    expect(unpackFinalists(packFinalists([]))).toEqual([]);
    expect(() => packFinalists(Array.from({ length: 5 }, (_, i) => ({ key: i, err: i })))).toThrow(RangeError);
    expect(() => readFinalists(new Uint32Array(7), 1)).toThrow(RangeError);
  });

  it("dispatch uniform round-trips and is 16 bytes", () => {
    const w = packDispatch({ offset: 4096, count: 123 });
    expect(w.byteLength).toBe(16);
    expect(unpackDispatch(w)).toEqual({ offset: 4096, count: 123 });
  });

  it("staging size is 128 bytes for a 16x16 image (4 ranges)", () => {
    expect(resultBufferBytes(4)).toBe(128);
    const rec = [0, 1, 2, 3].flatMap((r) => [...packFinalists([{ key: r, err: r }])]);
    const all = readFinalists(new Uint32Array(rec), 4);
    expect(all.map((l) => l[0]!.key)).toEqual([0, 1, 2, 3]);
  });

  it("inverse maps equal inverseMap(iso, 8) for every isometry", () => {
    const maps = buildInverseMaps();
    expect(maps.length).toBe(512);
    for (const iso of ISOMETRIES) {
      expect(Array.from(maps.subarray(iso * 64, iso * 64 + 64))).toEqual(Array.from(inverseMap(iso, 8)));
    }
  });
});
