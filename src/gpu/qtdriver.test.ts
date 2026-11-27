import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { fit } from "../core/fit";
import { makePlane, type Plane } from "../core/image";
import { ISOMETRIES } from "../core/isometry";
import { bestFitBlock, encodeQuadtree, strideAt, type QuadtreeParams } from "../core/quadtree";
import { epsilonBound } from "./fitmirror";
import { domainCount, domainGridFor, originOf } from "./layout";
import { runQuadtree } from "./qtdriver";
import { TOPK } from "./buffers";
import type { Candidate } from "./candidate";
import { exactMoments, resolveBlock, saaMaxOf } from "./refit";

/** Small noisy planes with a smooth gradient mixed in, so some blocks split and some do not. */
function planeArb(sizes: readonly number[]) {
  return fc
    .tuple(fc.constantFrom(...sizes), fc.constantFrom(...sizes), fc.integer({ min: 0, max: 2 ** 31 - 1 }), fc.integer({ min: 0, max: 40 }))
    .map(([w, h, seed, noise]): Plane => {
      let s = seed >>> 0;
      const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
      const data = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const v = 40 + (x * 3 + y * 2) + (rnd() - 0.5) * noise * (1 + ((x >> 3) & 1) * 4);
          data[y * w + x] = Math.max(0, Math.min(255, Math.round(v)));
        }
      }
      return makePlane(w, h, data);
    });
}

describe("Feature: adaptive-blocks, Property 13: size-generic host fit", () => {
  it("resolveBlock equals bestFitBlock at sizes 4, 8 and 16", () => {
    fc.assert(
      fc.property(
        planeArb([32, 48]),
        fc.constantFrom(4, 8, 16),
        fc.nat(1000),
        fc.nat(1000),
        (plane, size, a, b) => {
          const params = DEFAULT_ENCODE_PARAMS;
          const rx = (a % (plane.width / size)) * size;
          const ry = (b % (plane.height / size)) * size;
          const grid = domainGridFor(size, plane.width, plane.height, strideAt(params, size));
          // Stand-in finalists: the exact CPU ranking, top TOPK by (error, key).
          const all: Candidate[] = [];
          for (let d = 0; d < domainCount(grid); d++) {
            const o = originOf(grid, d);
            for (const iso of ISOMETRIES) {
              const r = fit(exactMoments(plane, rx, ry, o.x, o.y, iso, size), params.quant);
              all.push({ err: r.error, key: d * 8 + iso });
            }
          }
          all.sort((p, q) => p.err - q.err || p.key - q.key);
          const finalists = all.slice(0, TOPK);
          const saaMax = saaMaxOf(plane, strideAt(params, size), size);
          const got = resolveBlock(plane, { rx, ry }, finalists, saaMax, params, undefined, size);
          expect(got.transform).toEqual(bestFitBlock(plane, rx, ry, size, params));
        },
      ),
      { numRuns: 30 },
    );
  });

  it("epsilonBound is monotone in saaMax, sbbC and est at every size", () => {
    const v = fc.double({ min: 0, max: 1e7, noNaN: true });
    fc.assert(
      fc.property(fc.constantFrom(4, 8, 16), v, v, v, v, v, v, (size, a, b, e, da, db, de) => {
        const lo = epsilonBound({ saaMax: a, sbbC: b, est: e }, undefined, size).eps;
        const hi = epsilonBound({ saaMax: a + da, sbbC: b + db, est: e + de }, undefined, size).eps;
        expect(hi).toBeGreaterThanOrEqual(lo);
      }),
      { numRuns: 200 },
    );
  });

  it("the default size 8 equals the old fixed-8 bound", () => {
    const a = epsilonBound({ saaMax: 1e5, sbbC: 2e5, est: 50 });
    expect(epsilonBound({ saaMax: 1e5, sbbC: 2e5, est: 50 }, undefined, 8)).toEqual(a);
  });
});

describe("Feature: adaptive-blocks, Property 14: the level loop equals the CPU encoder", () => {
  it("runQuadtree with a CPU search equals encodeQuadtree", async () => {
    const thr = fc.constantFrom(0, 2, 5, 12, Infinity);
    await fc.assert(
      fc.asyncProperty(planeArb([32, 48]), thr, fc.constantFrom(4, 8), async (plane, splitThreshold, minRange) => {
        const params: QuadtreeParams = {
          ...DEFAULT_ENCODE_PARAMS,
          minRange: minRange as 4 | 8,
          maxRange: 16,
          domainStride: 8,
          splitThreshold,
        };
        const enc = await runQuadtree(plane, params, async (level, blocks) =>
          blocks.map((b) => ({ transform: bestFitBlock(plane, b.rx, b.ry, level.size, params), unresolved: false })),
        );
        expect(enc).toEqual(encodeQuadtree(plane, params));
      }),
      { numRuns: 15 },
    );
  });

  it("rejects a search that returns the wrong number of results", async () => {
    const plane = makePlane(32, 32, new Float32Array(32 * 32).fill(7));
    const params: QuadtreeParams = { ...DEFAULT_ENCODE_PARAMS, minRange: 4, maxRange: 16, domainStride: 8, splitThreshold: 1 };
    await expect(runQuadtree(plane, params, async () => [])).rejects.toThrow(RangeError);
  });
});
