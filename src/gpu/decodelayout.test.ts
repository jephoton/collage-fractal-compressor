import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { forwardMap, ISOMETRIES } from "../core/isometry";
import { toRealTransforms, type RealTransform } from "../core/realdecode";
import { syntheticEncoding } from "../core/synthetic";
import { checkLimits } from "./buffers";
import {
  DECODE_TOL,
  DECODE_WG,
  UNWRITTEN,
  buildRangeMap,
  canvasSize,
  isoSourceCoord,
  packDecodeParams,
  packSO,
  packTransforms,
  planCaptures,
  requiredDecodeLimits,
  soFromCodes,
  unpackDecodeParams,
  unpackSO,
  unpackTransforms,
  validateTransforms,
} from "./decodelayout";

const RUNS = { numRuns: 100 };
const dim = fc.integer({ min: 1, max: 3 }).map((n) => n * 16);
const synth = fc.record({ w: dim, h: dim, seed: fc.integer({ min: 0, max: 2 ** 31 }) });

describe("constants", () => {
  it("have the documented values", () => {
    expect(DECODE_WG).toBe(8);
    expect(DECODE_TOL).toBe(1);
    expect(UNWRITTEN).toBe(-1);
  });
});

describe("canvasSize", () => {
  it("multiplies by the zoom", () => {
    expect(canvasSize(48, 32, 4)).toEqual({ width: 192, height: 128 });
  });
  it.each([0, -1, 1.5, NaN])("rejects zoom %s", (k) => {
    expect(() => canvasSize(16, 16, k)).toThrow(RangeError);
  });
});

describe("Feature: gpu-decoder, Property 6: The range map covers every pixel with a containing transform", () => {
  it("holds", () => {
    // **Validates: Requirements 3.2**
    fc.assert(
      fc.property(synth, fc.integer({ min: 1, max: 4 }), ({ w, h, seed }, k) => {
        const ts = toRealTransforms(syntheticEncoding(w, h, seed, { forceMixed: true }));
        const map = buildRangeMap(w, h, ts, k);
        const cw = w * k;
        expect(map.length).toBe(cw * h * k);
        let area = 0;
        for (const t of ts) area += (t.size * k) ** 2;
        expect(area).toBe(map.length);
        let bad = -1;
        for (let p = 0; p < map.length && bad < 0; p++) {
          const t = ts[map[p]!];
          const x = p % cw;
          const y = (p - x) / cw;
          if (!t || x < t.rx * k || x >= (t.rx + t.size) * k || y < t.ry * k || y >= (t.ry + t.size) * k) bad = p;
        }
        expect(bad).toBe(-1);
      }),
      RUNS,
    );
  });
});

describe("Feature: gpu-decoder, Property 7: Transform and s/o packing round-trips", () => {
  it("holds", () => {
    // **Validates: Requirements 3.4, 3.5, 3.6**
    fc.assert(
      fc.property(
        synth,
        fc.array(fc.tuple(fc.double({ min: -1, max: 1, noNaN: true }), fc.double({ min: -300, max: 300, noNaN: true })), {
          minLength: 1,
          maxLength: 8,
        }),
        ({ w, h, seed }, so) => {
          const enc = syntheticEncoding(w, h, seed);
          const base = toRealTransforms(enc);
          const ts: RealTransform[] = base.map((t, i) => ({ ...t, s: so[i % so.length]![0], o: so[i % so.length]![1] }));
          const g = packTransforms(ts);
          expect(g.byteLength).toBe(24 * ts.length);
          expect(unpackTransforms(g)).toEqual(ts.map(({ rx, ry, size, dx, dy, iso }) => ({ rx, ry, size, dx, dy, iso })));
          const f = packSO(ts);
          expect(f.byteLength).toBe(8 * ts.length);
          expect(unpackSO(f)).toEqual(ts.map((t) => ({ s: Math.fround(t.s), o: Math.fround(t.o) })));
          expect(soFromCodes(enc)).toEqual(packSO(base));
        },
      ),
      RUNS,
    );
  });
});

describe("Feature: gpu-decoder, Property 8: The isometry coordinate helper equals the core index map", () => {
  it("holds", () => {
    // **Validates: Requirements 4.1, 4.2, 4.3**
    fc.assert(
      fc.property(fc.constantFrom(...ISOMETRIES), fc.integer({ min: 1, max: 64 }), (iso, n) => {
        const map = forwardMap(iso, n);
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const [sx, sy] = isoSourceCoord(iso, x, y, n);
            if (sy * n + sx !== map[y * n + x]) return false;
          }
        }
        return true;
      }),
      RUNS,
    );
  });
});

describe("Feature: gpu-decoder, Property 9: Decode params round-trip", () => {
  it("holds", () => {
    // **Validates: Requirements 5.1, 5.2**
    const pos = fc.integer({ min: 1, max: 100000 });
    fc.assert(
      fc.property(pos, pos, fc.integer({ min: 1, max: 64 }), pos, (canvasW, canvasH, zoom, transformCount) => {
        const p = { canvasW, canvasH, zoom, transformCount };
        const w = packDecodeParams(p);
        expect((w.byteLength) % 16).toBe(0);
        expect(unpackDecodeParams(w)).toEqual(p);
      }),
      RUNS,
    );
  });
});

describe("Feature: gpu-decoder, Property 10: Required decode limits are monotone", () => {
  it("holds", () => {
    // **Validates: Requirements 5.3, 5.4**
    const small = fc.integer({ min: 1, max: 5000 });
    const grow = fc.integer({ min: 0, max: 5000 });
    fc.assert(
      fc.property(small, small, small, grow, grow, grow, (w1, h1, c1, dw, dh, dc) => {
        const a = requiredDecodeLimits(w1, h1, c1);
        const b = requiredDecodeLimits(w1 + dw, h1 + dh, c1 + dc);
        for (const key of Object.keys(a)) expect(a[key]!).toBeLessThanOrEqual(b[key]!);
      }),
      RUNS,
    );
  });
});

describe("Feature: gpu-decoder, Property 11: Capture plan is sorted, unique and contiguous", () => {
  it("holds", () => {
    // **Validates: Requirements 6.1, 6.2**
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 50 }), { maxLength: 20 }),
        fc.integer({ min: 1, max: 1 << 20 }),
        (its, bytes) => {
          const plan = planCaptures(its, bytes);
          const expected = [...new Set(its)].sort((a, b) => a - b);
          expect(plan.slots.map((s) => s.iteration)).toEqual(expected);
          plan.slots.forEach((s, i) => expect(s.offset).toBe(i * bytes));
          expect(plan.totalBytes).toBe(expected.length * bytes);
        },
      ),
      RUNS,
    );
  });
});

describe("planCaptures errors", () => {
  it("rejects negative or fractional iterates", () => {
    expect(() => planCaptures([-1], 4)).toThrow(RangeError);
    expect(() => planCaptures([1.5], 4)).toThrow(RangeError);
  });
});

describe("buildRangeMap errors", () => {
  const enc = syntheticEncoding(32, 32, 7, { forceMixed: true });
  const ts = toRealTransforms(enc);

  it("rejects a gap and names the first uncovered pixel", () => {
    const dropped = ts[ts.length - 1]!;
    const cut = ts.slice(0, -1);
    expect(() => buildRangeMap(32, 32, cut, 2)).toThrow(
      `pixel (${dropped.rx * 2}, ${dropped.ry * 2}) uncovered`,
    );
    expect(() => buildRangeMap(32, 32, cut, 2)).toThrow(RangeError);
  });

  it("rejects an overlap and names the pixel", () => {
    const dup = ts.concat([ts[0]!]);
    const t0 = ts[0]!;
    expect(() => buildRangeMap(32, 32, dup, 1)).toThrow(`(${t0.rx}, ${t0.ry}) is covered twice`);
  });
});

describe("validateTransforms", () => {
  const ts = toRealTransforms(syntheticEncoding(32, 32, 3));
  it("accepts a synthetic encoding", () => {
    expect(() => validateTransforms(32, 32, ts)).not.toThrow();
  });
  it("rejects a domain outside the image", () => {
    const bad = [{ ...ts[0]!, dx: 32 - ts[0]!.size }];
    expect(() => validateTransforms(32, 32, bad)).toThrow(/domain rectangle/);
  });
  it("rejects bad iso, non-finite s or o, |s| > 1", () => {
    expect(() => validateTransforms(32, 32, [{ ...ts[0]!, iso: 8 as never }])).toThrow(/iso/);
    expect(() => validateTransforms(32, 32, [{ ...ts[0]!, s: NaN }])).toThrow(/finite/);
    expect(() => validateTransforms(32, 32, [{ ...ts[0]!, o: Infinity }])).toThrow(/finite/);
    expect(() => validateTransforms(32, 32, [{ ...ts[0]!, s: 1.01 }])).toThrow(/\|s\|/);
  });
});

describe("requiredDecodeLimits at zoom", () => {
  const DEFAULT = 134217728; // default maxStorageBufferBindingSize and maxBufferSize is larger; use the binding size for both
  const actual = {
    maxStorageBuffersPerShaderStage: 8,
    maxStorageBufferBindingSize: DEFAULT,
    maxBufferSize: 268435456,
    maxComputeInvocationsPerWorkgroup: 256,
    maxComputeWorkgroupsPerDimension: 65535,
  };
  it("512x512 at zoom 8 fits the default limits", () => {
    expect(checkLimits(requiredDecodeLimits(4096, 4096, 4096), actual)).toEqual([]);
  });
  it("512x512 at zoom 16 does not", () => {
    const short = checkLimits(requiredDecodeLimits(8192, 8192, 4096), actual);
    expect(short.map((s) => s.limit)).toContain("maxStorageBufferBindingSize");
  });
});
