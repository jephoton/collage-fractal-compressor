import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Transform } from "../core/encoder";
import { isCanonicalOrder, quadrants, DEFAULT_QUADTREE_PARAMS } from "../core/quadtree";
import {
  DEFAULT_WORKGROUP_STORAGE,
  packParams,
  packRangeList as packFromBuffers,
  unpackParams,
  workgroupMemoryBytes,
  workgroupSizeFor,
  type Params,
} from "./buffers";
import { domainGrid, domainGridFor } from "./layout";
import {
  WORK_BUDGET,
  childRanges,
  initialRanges,
  levelsFor,
  packRangeList,
  planWork,
  requiredQuadtreeLimits,
  searchShaderSource,
  sortCanonical,
  workEstimate,
} from "./qtlayout";

const SIZES = [4, 8, 16] as const;

const TEMPLATE = [
  "// header",
  "const RANGE: u32 = 8u;",
  "const N_PIX: u32 = RANGE * RANGE;",
  "const WG: u32 = 256u;",
  "@compute @workgroup_size(WG)",
  "fn main() {}",
].join("\n");

describe("Feature: adaptive-blocks, Property 12: shader substitution", () => {
  it("changes exactly the RANGE and WG lines, and workgroup memory fits 16 KB", () => {
    fc.assert(
      fc.property(fc.constantFrom(...SIZES), (size) => {
        const out = searchShaderSource(TEMPLATE, size).split("\n");
        const base = TEMPLATE.split("\n");
        expect(out.length).toBe(base.length);
        const changed = out.map((l, i) => (l !== base[i] ? i : -1)).filter((i) => i >= 0);
        // Only the RANGE (line 1) and WG (line 3) declarations may differ.
        for (const i of changed) expect([1, 3]).toContain(i);
        expect(out[1]).toBe(`const RANGE: u32 = ${size}u;`);
        expect(out[3]).toBe(`const WG: u32 = ${workgroupSizeFor(size)}u;`);
        expect(workgroupMemoryBytes(size, workgroupSizeFor(size))).toBeLessThanOrEqual(DEFAULT_WORKGROUP_STORAGE);
      }),
      { numRuns: 30 },
    );
  });

  it("uses WG 256 at sizes 4 and 8 and 128 at size 16", () => {
    expect(SIZES.map(workgroupSizeFor)).toEqual([256, 256, 128]);
  });

  it("throws when a declaration is missing", () => {
    expect(() => searchShaderSource("const WG: u32 = 256u;", 8)).toThrow(/RANGE/);
    expect(() => searchShaderSource("const RANGE: u32 = 8u;", 8)).toThrow(/WG/);
  });
});

function treeLeaves(bits: boolean[], maxRange: number, cells: number): Transform[] {
  const out: Transform[] = [];
  let k = 0;
  const go = (rx: number, ry: number, size: number): void => {
    const split = size > 4 && (bits[k++ % bits.length] ?? false);
    if (split) for (const q of quadrants(rx, ry, size)) go(q.rx, q.ry, q.size);
    else out.push({ rx, ry, size, dx: 0, dy: 0, iso: 0, sQ: 0, oQ: 0, collageRms: 0 });
  };
  for (let cy = 0; cy < cells; cy++) for (let cx = 0; cx < cells; cx++) go(cx * maxRange, cy * maxRange, maxRange);
  return out;
}

describe("Feature: adaptive-blocks, Property 15: canonical sort and child ranges", () => {
  it("sortCanonical restores canonical order from any permutation and is idempotent", () => {
    fc.assert(
      fc.property(
        fc.array(fc.boolean(), { minLength: 1, maxLength: 60 }),
        fc.integer({ min: 2, max: 4 }),
        fc.integer(),
        (bits, cells, seed) => {
          const leaves = treeLeaves(bits, 16, cells);
          const width = cells * 16;
          const shuffled = leaves
            .map((t, i) => ({ t, k: Math.imul(i + 1, 2654435761 ^ seed) >>> 0 }))
            .sort((a, b) => a.k - b.k)
            .map((e) => e.t);
          const once = sortCanonical(shuffled, 16, width);
          expect(once).toEqual(leaves);
          expect(isCanonicalOrder(once, DEFAULT_QUADTREE_PARAMS, width)).toBe(true);
          expect(sortCanonical(once, 16, width)).toEqual(once);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("childRanges gives four Z-ordered quadrants per parent that tile it", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: 0, max: 7 }), fc.integer({ min: 0, max: 7 })), { maxLength: 20 }),
        fc.constantFrom(8, 16),
        (cells, size) => {
          const parents = cells.map(([cx, cy]) => ({ rx: cx * size, ry: cy * size }));
          const kids = childRanges(parents, size);
          expect(kids.length).toBe(4 * parents.length);
          const h = size / 2;
          parents.forEach((p, i) => {
            expect(kids.slice(4 * i, 4 * i + 4)).toEqual([
              { rx: p.rx, ry: p.ry },
              { rx: p.rx + h, ry: p.ry },
              { rx: p.rx, ry: p.ry + h },
              { rx: p.rx + h, ry: p.ry + h },
            ]);
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("packRangeList is the buffers re-export, 2 u32 per block", () => {
    expect(packRangeList).toBe(packFromBuffers);
    expect(Array.from(packRangeList([{ rx: 16, ry: 32 }, { rx: 4, ry: 8 }]))).toEqual([16, 32, 4, 8]);
  });
});

describe("Feature: adaptive-blocks, Property 16: work plans", () => {
  it("cover every range once, in order, within limit and budget", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 0, max: 20000 }),
        fc.constantFrom(...SIZES),
        fc.integer({ min: 1, max: 64 }),
        fc.double({ min: 1, max: 1e10, noNaN: true }),
        (ranges, domains, size, limit, budget) => {
          const plan = planWork(ranges, domains, size, limit, budget);
          let next = 0;
          let ok = true;
          for (const d of plan) {
            ok &&= d.offset === next && d.count > 0 && d.dimX <= limit && d.dimY <= limit && d.dimX * d.dimY >= d.count;
            if (d.count > 1) ok &&= workEstimate(d.count, domains, size) <= budget;
            next += d.count;
          }
          expect(ok).toBe(true);
          expect(next).toBe(ranges);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("size-generic layout and limits (unit)", () => {
  it("domainGrid is domainGridFor at size 8", () => {
    expect(domainGrid(64, 48, 4)).toEqual(domainGridFor(8, 64, 48, 4));
    expect(domainGridFor(16, 32, 32, 16)).toMatchObject({ cols: 1, rows: 1 });
    expect(domainGridFor(4, 8, 8, 4)).toMatchObject({ cols: 1, rows: 1 });
  });

  it("Params round-trips rangeSize through the former pad0 word", () => {
    const p: Params = {
      width: 64, height: 64, stride: 4, rangeCount: 10, domainCols: 5, domainRows: 6,
      sBits: 5, oBits: 7, dispatchX: 3, sMax: Math.fround(0.9), rangeSize: 16,
    };
    expect(unpackParams(packParams(p))).toEqual(p);
    const { rangeSize: _unused, ...old } = p;
    void _unused;
    expect(unpackParams(packParams(old))).toEqual(old);
  });

  it("requiredQuadtreeLimits for 512x512", () => {
    const l = requiredQuadtreeLimits(512, 512, DEFAULT_QUADTREE_PARAMS);
    expect(l.maxComputeInvocationsPerWorkgroup).toBe(256);
    expect(l.maxComputeWorkgroupStorageSize).toBe(workgroupMemoryBytes(16, 128)); // 12 288, the largest of the three
    expect(l.maxComputeWorkgroupStorageSize).toBeLessThanOrEqual(DEFAULT_WORKGROUP_STORAGE);
    expect(l.maxStorageBuffersPerShaderStage).toBe(7);
    expect(l.maxBufferSize).toBe(512 * 512 * 4); // the image outweighs 16 384 level-4 results (32 B each)
    expect(l.maxStorageBufferBindingSize).toBe(l.maxBufferSize);
  });

  it("levelsFor lists 16, 8, 4 with strides 16, 8, 4", () => {
    const ls = levelsFor(512, 512, DEFAULT_QUADTREE_PARAMS);
    expect(ls.map((l) => [l.size, l.domainStride])).toEqual([[16, 16], [8, 8], [4, 4]]);
    expect(ls.map((l) => l.domains.cols)).toEqual([31, 63, 127]);
    expect(initialRanges(32, 16, 16)).toEqual([{ rx: 0, ry: 0 }, { rx: 16, ry: 0 }]);
  });

  it("planWork: level-4 worst case at 512x512 takes several dispatches; a huge range still gets one", () => {
    const worst = planWork(16384, 16129, 4, 65535);
    expect(worst.length).toBeGreaterThan(1);
    expect(worst.reduce((n, d) => n + d.count, 0)).toBe(16384);
    expect(workEstimate(worst[0]!.count, 16129, 4)).toBeLessThanOrEqual(WORK_BUDGET);
    const huge = planWork(1, 1e12, 16, 65535);
    expect(huge).toHaveLength(1);
    expect(huge[0]!.count).toBe(1);
  });
});
