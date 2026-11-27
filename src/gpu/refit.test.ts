import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { generateImage, type CaseKind } from "../app/selftest-cases";
import { DEFAULT_ENCODE_PARAMS, encodePlane } from "../core/encoder";
import { fit, momentsOf } from "../core/fit";
import { downsample2x, makePlane, type Plane } from "../core/image";
import { ISOMETRIES, forwardMap } from "../core/isometry";
import { TOPK } from "./buffers";
import { SENTINEL, better, makeKey, mergeTopK, topKSequential, type Candidate } from "./candidate";
import { centredStatsF32, fitFromCentredStatsF32 } from "./fitmirror";
import { epsilonBound } from "./fitmirror";
import { domainCount, domainGrid, indexOf, originOf, rangeGrid, rangeOrigin, rangeCount } from "./layout";
import {
  buildPool,
  buildPoolSteps,
  exactMoments,
  exactScanBlock,
  exactScanSteps,
  isUnresolved,
  lazyPool,
  refitFinalists,
  resolveBlock,
  resolveBlockSteps,
  saaMaxOf,
  saaMaxSteps,
  sbbCOf,
} from "./refit";
import { DEFAULT_QUADTREE_PARAMS, strideAt } from "../core/quadtree";

const params = DEFAULT_ENCODE_PARAMS;

/** Small random planes (integer pixels), sizes with at least one domain. */
const smallPlane = fc
  .constantFrom(16, 24, 32)
  .chain((size) =>
    fc
      .array(fc.integer({ min: 0, max: 255 }), { minLength: size * size, maxLength: size * size })
      .map((px) => makePlane(size, size, Float32Array.from(px))),
  );

function shrunkAt(plane: Plane, dx: number, dy: number): Float32Array {
  const big = new Float32Array(256);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) big[y * 16 + x] = plane.data[(dy + y) * plane.width + dx + x]!;
  return downsample2x(makePlane(16, 16, big)).data;
}

describe("Feature: gpu-encoder, Property 17: completeness of the finalists", () => {
  // **Validates: Requirements 15.6**
  it("when est₄ − est₁ > 2ε, the exact best (ties by key) is among the finalists", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 12 }), // ε (integer so every sum below is exact)
        fc
          .uniqueArray(fc.integer({ min: 0, max: 3000 }), { minLength: 5, maxLength: 60 })
          .chain((keys) =>
            fc.tuple(
              fc.constant(keys),
              fc.array(fc.integer({ min: 0, max: 40 }), { minLength: keys.length, maxLength: keys.length }),
              fc.array(fc.integer({ min: -12, max: 12 }), { minLength: keys.length, maxLength: keys.length }),
            ),
          ),
        (eps, [keys, exactErrs, noises]) => {
          const exact: Candidate[] = keys.map((key, i) => ({ key, err: exactErrs[i]! }));
          // Estimates within ε of the exact values.
          const est: Candidate[] = exact.map((c, i) => ({
            key: c.key,
            err: c.err + Math.max(-eps, Math.min(eps, noises[i]!)),
          }));
          const finalists = topKSequential(est, TOPK);
          if (isUnresolved(finalists, eps)) return; // the rule asks for an exact scan; nothing to claim
          const bestExact = exact.reduce((p, c) => (better(c, p) ? c : p));
          expect(finalists.some((f) => f.key === bestExact.key)).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("ε = 0 with exact ties: lower key still wins among the finalists", () => {
    const list: Candidate[] = [5, 3, 9, 1, 7, 2, 8].map((key) => ({ key, err: 4 }));
    const finalists = topKSequential(list, TOPK);
    expect(isUnresolved(finalists, 0)).toBe(true); // est₄ − est₁ = 0 ≤ 0: ties are unresolved by rule
    expect(finalists.map((f) => f.key)).toEqual([1, 2, 3, 5]);
  });

  it("a list with 4 or fewer real candidates is never unresolved", () => {
    for (let n = 0; n <= 3; n++) {
      const list = topKSequential(
        Array.from({ length: n }, (_, i) => ({ key: i, err: 1 })),
        TOPK,
      );
      expect(isUnresolved(list, 1e9)).toBe(false);
    }
    // Exactly TOPK real candidates, all equal: unresolved.
    expect(
      isUnresolved(
        topKSequential(
          Array.from({ length: 4 }, (_, i) => ({ key: i, err: 1 })),
          TOPK,
        ),
        0,
      ),
    ).toBe(true);
    expect(isUnresolved(Array.from({ length: 4 }, () => SENTINEL), 0)).toBe(false);
  });
});

describe("Feature: gpu-encoder, Property 18: refit and exact scan equal encodePlane", () => {
  // **Validates: Requirements 15.7**
  it("exactScanBlock equals the corresponding encodePlane transform, field for field", () => {
    fc.assert(
      fc.property(smallPlane, (plane) => {
        const cpu = encodePlane(plane, 8, params);
        const rg = rangeGrid(plane.width, plane.height);
        for (let r = 0; r < rangeCount(rg); r++) {
          const o = rangeOrigin(rg, r);
          expect(exactScanBlock(plane, o.x, o.y, params).transform).toEqual(cpu[r]);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("the exact error of any single (domain, iso) equals fit() over momentsOf of the pairing", () => {
    fc.assert(
      fc.property(smallPlane, fc.nat(), fc.nat(), fc.constantFrom(...ISOMETRIES), (plane, dSeed, rSeed, iso) => {
        const grid = domainGrid(plane.width, plane.height, params.domainStride);
        const rg = rangeGrid(plane.width, plane.height);
        const d = originOf(grid, dSeed % domainCount(grid));
        const ro = rangeOrigin(rg, rSeed % rangeCount(rg));
        const got = fit(exactMoments(plane, ro.x, ro.y, d.x, d.y, iso), params.quant);
        const shrunk = shrunkAt(plane, d.x, d.y);
        const map = forwardMap(iso, 8);
        const a = Float32Array.from({ length: 64 }, (_, i) => shrunk[map[i]!]!);
        const b = new Float32Array(64);
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) b[y * 8 + x] = plane.data[(ro.y + y) * plane.width + ro.x + x]!;
        const ref = fit(momentsOf(a, b), params.quant);
        // Integer pixels: every sum is exact in f64, so equality is exact.
        expect(got.error).toBe(ref.error);
        expect(got.sQ).toBe(ref.sQ);
        expect(got.oQ).toBe(ref.oQ);
      }),
      { numRuns: 200 },
    );
  });

  it("refitFinalists picks the CPU's transform when the CPU's pair is among the finalists", () => {
    fc.assert(
      fc.property(smallPlane, fc.array(fc.nat(), { minLength: 3, maxLength: 3 }), (plane, extra) => {
        const cpu = encodePlane(plane, 8, params);
        const grid = domainGrid(plane.width, plane.height, params.domainStride);
        const total = domainCount(grid) * 8;
        const rg = rangeGrid(plane.width, plane.height);
        for (let r = 0; r < rangeCount(rg); r++) {
          const o = rangeOrigin(rg, r);
          const t = cpu[r]!;
          const bestKey = makeKey(indexOf(grid, t.dx, t.dy), t.iso);
          const keys = new Set<number>([bestKey]);
          for (const e of extra) keys.add(e % total);
          // Estimates are junk on purpose: the refit must not trust them.
          const finalists = [...keys].map((key, i) => ({ key, err: 100 - i }));
          expect(refitFinalists(plane, { rx: o.x, ry: o.y }, finalists, params).transform).toEqual(t);
        }
      }),
      { numRuns: 50 },
    );
  });

  it("resolveBlock with the true top-4 equals encodePlane, resolved or not", () => {
    fc.assert(
      fc.property(smallPlane, (plane) => {
        const cpu = encodePlane(plane, 8, params);
        const grid = domainGrid(plane.width, plane.height, params.domainStride);
        const rg = rangeGrid(plane.width, plane.height);
        const saaMax = saaMaxOf(plane, params.domainStride);
        for (let r = 0; r < rangeCount(rg); r++) {
          const o = rangeOrigin(rg, r);
          // Finalists by the exact error (the best possible kernel).
          const all: Candidate[] = [];
          for (let d = 0; d < domainCount(grid); d++) {
            const dorg = originOf(grid, d);
            for (const iso of ISOMETRIES) {
              all.push({ key: makeKey(d, iso), err: fit(exactMoments(plane, o.x, o.y, dorg.x, dorg.y, iso), params.quant).error });
            }
          }
          const res = resolveBlock(plane, { rx: o.x, ry: o.y }, topKSequential(all, TOPK), saaMax, params);
          expect(res.transform).toEqual(cpu[r]);
        }
      }),
      { numRuns: 30 },
    );
  });
});

describe("saaMaxOf and sbbCOf", () => {
  it("a constant image has both equal to 0", () => {
    const p = makePlane(16, 16, new Float32Array(256).fill(77));
    expect(saaMaxOf(p, 8)).toBe(0);
    expect(sbbCOf(p, 0, 0)).toBe(0);
  });

  it("sbbC of a two-valued block is 64 · variance", () => {
    const data = new Float32Array(256);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) data[y * 16 + x] = x < 4 ? 0 : 10;
    expect(sbbCOf(makePlane(16, 16, data), 0, 0)).toBeCloseTo(64 * 25, 9);
  });
});

describe("unresolved fraction on 64x64 selftest images (measurement, not asserted)", () => {
  /** f32-mirror estimates of every (domain, iso) for one block, top-4 by (est, key). */
  function finalistsByEstimate(plane: Plane, rx: number, ry: number): Candidate[] {
    const grid = domainGrid(plane.width, plane.height, params.domainStride);
    const b = new Float32Array(64);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) b[y * 8 + x] = plane.data[(ry + y) * plane.width + rx + x]!;
    let top = topKSequential([], TOPK);
    for (let d = 0; d < domainCount(grid); d++) {
      const o = originOf(grid, d);
      const shrunk = shrunkAt(plane, o.x, o.y);
      for (const iso of ISOMETRIES) {
        const map = forwardMap(iso, 8);
        const a = Float32Array.from({ length: 64 }, (_, i) => shrunk[map[i]!]!);
        const est = fitFromCentredStatsF32(centredStatsF32(a, b), params.quant).error;
        top = mergeTopK(top, topKSequential([{ err: est, key: makeKey(d, iso) }], TOPK), TOPK);
      }
    }
    return top;
  }

  it("prints the unresolved fraction and any resolved block whose result differs from the CPU", () => {
    const kinds: CaseKind[] = ["noise", "smooth-noise", "gradient"];
    for (const kind of kinds) {
      const plane = generateImage(kind, 64, 64, 1);
      const cpu = encodePlane(plane, 8, params);
      const rg = rangeGrid(64, 64);
      const saaMax = saaMaxOf(plane, params.domainStride);
      let unresolved = 0;
      let wrongResolved = 0;
      for (let r = 0; r < rangeCount(rg); r++) {
        const o = rangeOrigin(rg, r);
        const res = resolveBlock(plane, { rx: o.x, ry: o.y }, finalistsByEstimate(plane, o.x, o.y), saaMax, params);
        if (res.unresolved) unresolved++;
        else if (JSON.stringify(res.transform) !== JSON.stringify(cpu[r])) wrongResolved++;
        // Whatever the path, the exact error must not exceed the CPU's best.
        const exact = (t: typeof res.transform) =>
          fit(exactMoments(plane, o.x, o.y, t.dx, t.dy, t.iso), params.quant).error;
        expect(exact(res.transform)).toBeLessThanOrEqual(exact(cpu[r]!) * (1 + 1e-4) + 1e-2);
      }
      const eps = epsilonBound({ saaMax, sbbC: 1e5, est: 1e3 }, params.quant).eps;
      console.log(
        `[D11] ${kind} 64x64: unresolved ${unresolved}/${rangeCount(rg)}, resolved-but-different ${wrongResolved}, saaMax ${saaMax.toFixed(0)}, ε(B=1e5, est=1e3) ${eps.toFixed(2)}`,
      );
    }
  });
});

describe("step generators pause inside long host work (product-ui R2.2)", () => {
  /** Drain a generator, counting its pause points. */
  function count<R>(g: Generator<void, R, void>): { value: R; pauses: number } {
    let pauses = 0;
    for (;;) {
      const r = g.next();
      if (r.done) return { value: r.value, pauses };
      pauses++;
    }
  }

  it("saaMaxSteps, buildPoolSteps and exactScanSteps pause on a large pool and return the sync result", () => {
    // 64x64 at size 4, stride 4: 15 x 15 = 225 domains, so 3 pauses per full pass (HOST_CHUNK 64).
    const plane = makePlane(64, 64, Float32Array.from({ length: 64 * 64 }, (_, i) => (i * 37) % 256));
    const qp = DEFAULT_QUADTREE_PARAMS;
    const size = 4;
    const stride = strideAt(qp, size);
    const saa = count(saaMaxSteps(plane, stride, size));
    expect(saa.value).toBe(saaMaxOf(plane, stride, size));
    expect(saa.pauses).toBeGreaterThanOrEqual(3);
    const pool = count(buildPoolSteps(plane, qp, size));
    expect(pool.value).toEqual(buildPool(plane, qp, size));
    expect(pool.pauses).toBeGreaterThanOrEqual(3);
    const lp = lazyPool(plane, qp, size);
    const scan = count(exactScanSteps(plane, 8, 12, qp, lp, size));
    expect(scan.value).toEqual(exactScanBlock(plane, 8, 12, qp, undefined, size));
    expect(scan.pauses).toBeGreaterThanOrEqual(6); // the pool build plus the scan itself
    // The pool is memoised: a second scan pauses only for the scan.
    const again = count(exactScanSteps(plane, 20, 4, qp, lp, size));
    expect(again.value).toEqual(exactScanBlock(plane, 20, 4, qp, undefined, size));
    expect(again.pauses).toBeLessThan(scan.pauses);
  });

  it("resolveBlockSteps equals resolveBlock for real finalists, resolved or not", () => {
    fc.assert(
      fc.property(smallPlane, (plane) => {
        const grid = domainGrid(plane.width, plane.height, params.domainStride);
        const saaMax = saaMaxOf(plane, params.domainStride);
        const rg = rangeGrid(plane.width, plane.height);
        for (let r = 0; r < rangeCount(rg); r++) {
          const o = rangeOrigin(rg, r);
          const all: Candidate[] = [];
          for (let d = 0; d < domainCount(grid); d++) {
            const dOrigin = originOf(grid, d);
            for (const iso of ISOMETRIES) {
              all.push({ key: makeKey(d, iso), err: fit(exactMoments(plane, o.x, o.y, dOrigin.x, dOrigin.y, iso), params.quant).error });
            }
          }
          const finalists = topKSequential(all, TOPK);
          const sync = resolveBlock(plane, { rx: o.x, ry: o.y }, finalists, saaMax, params);
          const stepped = count(resolveBlockSteps(plane, { rx: o.x, ry: o.y }, finalists, saaMax, params, lazyPool(plane, params)));
          expect(stepped.value).toEqual(sync);
        }
      }),
      { numRuns: 30 },
    );
  });
});
