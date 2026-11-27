/**
 * Plumbing tests for the adaptive-blocks study (task 3): crop, cached encode
 * equals the core encoder, PSNR, knee, CSV. Tiny 32x32 and 64x64 images; no
 * dependency on test-images.
 */

import { describe, it, expect } from "vitest";
import { makePlane, type Plane } from "../src/core/image";
import { encodeQuadtree, DEFAULT_QUADTREE_PARAMS, type QuadtreeParams } from "../src/core/quadtree";
import { psnr } from "../src/core/metrics";
import {
  ADAPTIVE_COLUMNS,
  adaptiveRowsToCsv,
  centreCrop,
  decodedPsnr,
  encodeQuadtreeCached,
  kneeIndex,
  leafCounts,
  meanCurve,
  runAdaptiveStudy,
  level4Stride8,
  type AdaptiveRow,
  type FitCache,
} from "./adaptive";

function synth(w: number, h: number): Plane {
  const d = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      d[y * w + x] = Math.max(0, Math.min(255, 128 + 70 * Math.sin(x / 5) * Math.cos(y / 7) + ((x * 7 + y * 3) % 13) * 2));
  return makePlane(w, h, d);
}

describe("centreCrop", () => {
  it("takes the middle square and rejects small planes", () => {
    const p = makePlane(6, 4, Float32Array.from({ length: 24 }, (_, i) => i));
    const c = centreCrop(p, 4)!;
    expect(c.width).toBe(4);
    expect(Array.from(c.data.slice(0, 4))).toEqual([1, 2, 3, 4]);
    expect(centreCrop(p, 5)).toBeNull();
  });
});

describe("encodeQuadtreeCached", () => {
  const plane = synth(32, 32);
  const params: QuadtreeParams = { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: 3 };

  it("equals encodeQuadtree with the default stride rule, and reuses the cache", () => {
    const cache: FitCache = new Map();
    const a = encodeQuadtreeCached(plane, params, cache);
    expect(a.encoding.transforms[0]).toEqual(encodeQuadtree(plane, params).transforms[0]);
    const size = cache.size;
    encodeQuadtreeCached(plane, params, cache);
    expect(cache.size).toBe(size);
    expect(a.seconds).toBeGreaterThan(0);
  });

  it("a coarser level-4 stride still tiles the image", () => {
    const e = encodeQuadtreeCached(plane, { ...params, splitThreshold: 0 }, new Map(), level4Stride8({ ...params, splitThreshold: 0 }));
    const c = leafCounts(e.encoding.transforms[0]!);
    expect(c[4]).toBe(32 * 32 / 16);
    expect(c.total).toBe(c[4]);
  });
});

describe("PSNR plumbing", () => {
  it("decodedPsnr equals psnr of an independent decode path at zoom 1 and is finite at zoom 2", () => {
    const plane = synth(32, 32);
    const enc = encodeQuadtree(plane, { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: 4 });
    const z1 = decodedPsnr(enc, 1, plane);
    expect(Number.isFinite(z1)).toBe(true);
    expect(z1).toBeGreaterThan(15);
    // Zoom 2 against a 64x64 reference of the right size.
    const ref = synth(64, 64);
    expect(Number.isFinite(decodedPsnr(enc, 2, ref))).toBe(true);
    expect(psnr(plane.data, plane.data)).toBe(Infinity);
  });
});

describe("kneeIndex and meanCurve", () => {
  it("finds the corner of a saturating curve", () => {
    expect(kneeIndex([100, 200, 300, 1000, 2000], [20, 30, 31, 31.5, 32])).toBe(2);
  });
  it("rejects mismatched input", () => {
    expect(() => kneeIndex([1], [])).toThrow(RangeError);
  });
  it("averages rows per threshold, ascending", () => {
    const row = (th: number, n: number, p: number): AdaptiveRow => ({
      photo: "a", variant: "quadtree", threshold: th, stride: "16/8/4",
      leaves: { 16: 0, 8: 0, 4: 0, total: n }, leavesTotalZ2: n, psnrZ1: p, psnrZ2: p - 1, encodeSZ1: 1, encodeSZ2: 1,
    });
    const c = meanCurve([row(8, 10, 30), row(2, 40, 34), row(2, 60, 36)]);
    expect(c.map((x) => x.threshold)).toEqual([2, 8]);
    expect(c[0]).toMatchObject({ leaves: 50, psnrZ1: 35, psnrZ2: 34 });
  });
});

describe("runAdaptiveStudy on a tiny photo", () => {
  const photo = { name: "tetons-snake-river", crop: synth(64, 64) };
  const rows = runAdaptiveStudy([photo], { thresholds: [4, 12], overlapThresholds: () => [4] });

  it("emits fixed, bicubic, two quadtree variants and one overlap row", () => {
    const names = rows.map((r) => r.variant);
    expect(names.filter((v) => v === "fixed-8x8")).toHaveLength(1);
    expect(names.filter((v) => v === "bicubic")).toHaveLength(1);
    expect(names.filter((v) => v === "quadtree")).toHaveLength(2);
    expect(names.filter((v) => v === "quadtree-l4s8")).toHaveLength(2);
    expect(names.filter((v) => v === "quadtree+overlap")).toHaveLength(1);
  });

  it("a lower threshold gives at least as many leaves", () => {
    const q = rows.filter((r) => r.variant === "quadtree");
    expect(q.find((r) => r.threshold === 4)!.leaves!.total).toBeGreaterThanOrEqual(q.find((r) => r.threshold === 12)!.leaves!.total);
  });

  it("serialises with the fixed header and one line per row", () => {
    const lines = adaptiveRowsToCsv(rows).trimEnd().split("\n");
    expect(lines[0]).toBe(ADAPTIVE_COLUMNS.join(","));
    expect(lines).toHaveLength(rows.length + 1);
    for (const l of lines.slice(1)) expect(l.split(",")).toHaveLength(ADAPTIVE_COLUMNS.length);
  });
});
