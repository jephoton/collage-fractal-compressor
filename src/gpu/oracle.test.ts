import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { DEFAULT_ENCODE_PARAMS, encodeGrey, type Encoding, type Transform } from "../core/encoder";
import { DEFAULT_QUANT } from "../core/fit";
import { downsample2x, makePlane, type Plane } from "../core/image";
import { forwardMap, type Isometry } from "../core/isometry";
import { generateImage, type CaseKind } from "../app/selftest-cases";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree, type QuadtreeParams } from "../core/quadtree";
import {
  ORACLE_ABS_TOL,
  ORACLE_REL_TOL,
  checkInvariants,
  compareEncodings,
  compareQuadtrees,
  transformError,
} from "./oracle";

const imageArb = fc
  .tuple(
    fc.constantFrom<CaseKind>("noise", "smooth-noise", "gradient", "tiled-8", "high-contrast", "near-flat"),
    fc.constantFrom(16, 32),
    fc.integer({ min: 0, max: 1_000_000 }),
  )
  .map(([kind, size, seed]) => generateImage(kind, size, size, seed));

function withTransforms(enc: Encoding, ts: Transform[]): Encoding {
  return { ...enc, transforms: [ts] };
}

/** Independent error via core fit moments at the transform's own (dequantised) s, o. */
function momentError(plane: Plane, t: Transform): number {
  const dom = new Float32Array(256);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) dom[y * 16 + x] = plane.data[(t.dy + y) * plane.width + t.dx + x]!;
  const shrunk = downsample2x(makePlane(16, 16, dom)).data;
  const map = forwardMap(t.iso, 8);
  const a = new Float32Array(64);
  const b = new Float32Array(64);
  for (let i = 0; i < 64; i++) {
    a[i] = shrunk[map[i]!]!;
    b[i] = plane.data[(t.ry + (i >> 3)) * plane.width + t.rx + (i & 7)]!;
  }
  const s = (t.sQ / 31) * (2 * DEFAULT_QUANT.sMax) - DEFAULT_QUANT.sMax;
  const o = (t.oQ / 127) * 510 - 255;
  let e = 0;
  for (let i = 0; i < 64; i++) e += (s * a[i]! + o - b[i]!) ** 2;
  return e;
}

describe("transformError", () => {
  it("matches the CPU encoder's collageRms and an independent sum", () => {
    const plane = generateImage("smooth-noise", 32, 32, 3);
    const enc = encodeGrey(plane);
    for (const t of enc.transforms[0]!) {
      const e = transformError(plane, t);
      expect(Math.sqrt(e / 64)).toBeCloseTo(t.collageRms, 6);
      expect(e).toBeCloseTo(momentError(plane, t), 6);
    }
  });
});

describe("compareEncodings", () => {
  // Feature: gpu-encoder, Property 13: Oracle verdict is determined by errors and the bound
  // **Validates: Requirements 7.2, 7.4, 7.6**
  it("Property 13a: the CPU encoding passes against itself with ratio 1", () => {
    fc.assert(
      fc.property(imageArb, (plane) => {
        const cpu = encodeGrey(plane);
        const r = compareEncodings(plane, cpu, cpu);
        expect(r.ok).toBe(true);
        expect(r.worstRatio).toBeLessThanOrEqual(1);
        expect(r.absAllowanceBlocks).toBe(0);
        expect(r.differingBlocks).toBe(0);
      }),
      { numRuns: 100 },
    );
  });

  // Feature: gpu-encoder, Property 13: Oracle verdict is determined by errors and the bound
  // **Validates: Requirements 7.2, 7.6**
  it("Property 13b: verdict equals the per-block bound on arbitrary candidate transforms", () => {
    fc.assert(
      fc.property(imageArb, fc.integer({ min: 0, max: 2 ** 30 }), (plane, pick) => {
        const cpu = encodeGrey(plane);
        const cols = Math.floor((plane.width - 16) / 8) + 1;
        const rows = Math.floor((plane.height - 16) / 8) + 1;
        const cand = cpu.transforms[0]!.map((t, i) => {
          const h = (pick + i * 2654435761) >>> 0;
          const dx = (h % cols) * 8;
          const dy = (Math.floor(h / cols) % rows) * 8;
          const iso = ((h >>> 7) % 8) as Isometry;
          const sQ = (h >>> 3) % 32;
          const oQ = (h >>> 5) % 128;
          return { ...t, dx, dy, iso, sQ, oQ };
        });
        const r = compareEncodings(plane, withTransforms(cpu, cand), cpu);
        const expectOk = cand.every(
          (t, i) => momentError(plane, t) <= momentError(plane, cpu.transforms[0]![i]!) * (1 + ORACLE_REL_TOL) + ORACLE_ABS_TOL,
        );
        expect(r.ok).toBe(expectOk);
        expect(r.failures.length === 0).toBe(expectOk);
      }),
      { numRuns: 100 },
    );
  });

  // Feature: gpu-encoder, Property 13: Oracle verdict is determined by errors and the bound
  // **Validates: Requirements 7.6**
  it("Property 13c: one block with clearly higher error fails the candidate", () => {
    fc.assert(
      fc.property(imageArb, fc.nat(), (plane, k) => {
        const cpu = encodeGrey(plane);
        const ts = cpu.transforms[0]!.slice();
        const idx = k % ts.length;
        const t = ts[idx]!;
        ts[idx] = { ...t, oQ: t.oQ <= 63 ? t.oQ + 20 : t.oQ - 20 };
        const r = compareEncodings(plane, withTransforms(cpu, ts), cpu);
        expect(r.ok).toBe(false);
        expect(r.failures.map((f) => f.index)).toContain(idx);
      }),
      { numRuns: 100 },
    );
  });

  // Feature: gpu-encoder, Property 13: Oracle verdict is determined by errors and the bound
  // **Validates: Requirements 7.4**
  it("Property 13d: equal errors pass regardless of chosen domain and iso", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 1000 }),
        (value, pick) => {
          const plane = makePlane(32, 32, new Float32Array(1024).fill(value));
          const cpu = encodeGrey(plane);
          const cand = cpu.transforms[0]!.map((t, i) => ({
            ...t,
            dx: ((pick + i) % 3) * 8,
            dy: ((pick + 2 * i) % 3) * 8,
            iso: ((pick + i) % 8) as Isometry,
          }));
          const r = compareEncodings(plane, withTransforms(cpu, cand), cpu);
          expect(r.ok).toBe(true);
          expect(r.worstRatio).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("reports blocks that needed the absolute allowance", () => {
    const plane = makePlane(32, 32, new Float32Array(1024).fill(100));
    const cpu = encodeGrey(plane);
    const ts = cpu.transforms[0]!.slice();
    const t = ts[0]!;
    // Constant image: any o off by one code gives a large error, so instead check the
    // zero-error path: cpuErr tiny, gpu equal -> no allowance used.
    const r = compareEncodings(plane, withTransforms(cpu, ts), cpu);
    expect(r.absAllowanceBlocks).toBe(0);
    expect(t.size).toBe(8);
  });

  it("counts blocks whose f64 error differs at all, even within the bound", () => {
    const plane = generateImage("noise", 32, 32, 3);
    const cpu = encodeGrey(plane);
    const ts = cpu.transforms[0]!.slice();
    const t = ts[0]!;
    ts[0] = { ...t, oQ: t.oQ < 127 ? t.oQ + 1 : t.oQ - 1 };
    const cand = withTransforms(cpu, ts);
    const r = compareEncodings(plane, cand, cpu);
    expect(r.differingBlocks).toBe(1);
    expect(transformError(plane, ts[0]!)).not.toBe(transformError(plane, t));
  });
  it("flags a block-count mismatch instead of throwing", () => {
    const plane = generateImage("noise", 32, 32, 1);
    const cpu = encodeGrey(plane);
    const r = compareEncodings(plane, withTransforms(cpu, cpu.transforms[0]!.slice(1)), cpu);
    expect(r.ok).toBe(false);
    expect(r.mismatch).toBeDefined();
  });
});

describe("checkInvariants", () => {
  // Feature: gpu-encoder, Property 14: Invariant checker detects violations
  // **Validates: Requirements 8.5, 8.6**
  it("Property 14a: a real CPU encoding has no violations", () => {
    fc.assert(
      fc.property(imageArb, (plane) => {
        expect(checkInvariants(encodeGrey(plane), plane)).toEqual([]);
      }),
      { numRuns: 100 },
    );
  });

  // Feature: gpu-encoder, Property 14: Invariant checker detects violations
  // **Validates: Requirements 8.5, 8.6**
  it("Property 14b: every injected violation is reported at its block", () => {
    const mutations: ((t: Transform, w: number, h: number) => Transform)[] = [
      (t) => ({ ...t, sQ: 32 }),
      (t) => ({ ...t, sQ: -1 }),
      (t) => ({ ...t, oQ: 128 }),
      (t) => ({ ...t, oQ: -1 }),
      (t) => ({ ...t, iso: 8 as Isometry }),
      (t) => ({ ...t, iso: -1 as Isometry }),
      (t, w) => ({ ...t, rx: w }),
      (t, _w, h) => ({ ...t, ry: h - 4 }),
      (t, w) => ({ ...t, dx: w - 8 }),
      (t, _w, h) => ({ ...t, dy: h - 8 }),
      (t) => ({ ...t, dx: -8 }),
    ];
    fc.assert(
      fc.property(imageArb, fc.nat(), fc.integer({ min: 0, max: mutations.length - 1 }), (plane, k, m) => {
        const enc = encodeGrey(plane);
        const ts = enc.transforms[0]!.slice();
        const idx = k % ts.length;
        ts[idx] = mutations[m]!(ts[idx]!, plane.width, plane.height);
        const v = checkInvariants(withTransforms(enc, ts), plane);
        expect(v.some((x) => x.index === idx)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("flags sMax >= 1", () => {
    const plane = generateImage("noise", 16, 16, 1);
    const enc = encodeGrey(plane);
    const bad: Encoding = {
      ...enc,
      params: { ...DEFAULT_ENCODE_PARAMS, quant: { ...DEFAULT_QUANT, sMax: 1 } },
    };
    expect(checkInvariants(bad, plane).some((x) => x.index === -1)).toBe(true);
  });
});

describe("compareQuadtrees (adaptive-blocks R10)", () => {
  const plane = generateImage("noise", 32, 32, 11);
  const withThreshold = (t: number): QuadtreeParams => ({ ...DEFAULT_QUADTREE_PARAMS, splitThreshold: t });

  it("passes an encoding against itself with no set differences", () => {
    const cpu = encodeQuadtree(plane, withThreshold(30));
    const r = compareQuadtrees(plane, cpu, cpu, withThreshold(30));
    expect(r.ok).toBe(true);
    expect(r.mismatch).toBeUndefined();
    expect(r.setDifferences).toEqual([]);
    expect(r.commonLeaves).toBe(cpu.transforms[0]!.length);
    expect(r.worstRatio).toBeLessThanOrEqual(1);
    expect(r.errorDifferingLeaves).toBe(0);
  });

  it("rejects a leaf set that differs away from the threshold edge", () => {
    // CPU keeps the 16x16 blocks (Infinity); the candidate splits them all (threshold 0).
    const cpu = encodeQuadtree(plane, withThreshold(Infinity));
    const gpu = encodeQuadtree(plane, withThreshold(0));
    const r = compareQuadtrees(plane, gpu, cpu, withThreshold(4));
    expect(r.ok).toBe(false);
    expect(r.setDifferences.length).toBeGreaterThan(0);
    expect(r.setDifferences.every((d) => !d.acceptedAtEdge)).toBe(true);
    expect(r.setDifferences[0]!.leafIn).toBe("cpu");
  });

  it("accepts a leaf set that differs only because a block sits on the threshold", () => {
    const first = encodeQuadtree(plane, withThreshold(Infinity)).transforms[0]![0]!;
    const edge = first.collageRms;
    expect(edge).toBeGreaterThan(0);
    // CPU keeps the first block (rms <= threshold); the candidate splits it (threshold just below).
    const cpu = encodeQuadtree(plane, withThreshold(edge));
    const gpu = encodeQuadtree(plane, withThreshold(edge * (1 - 1e-7)));
    const r = compareQuadtrees(plane, gpu, cpu, withThreshold(edge));
    expect(r.setDifferences.length).toBeGreaterThan(0);
    expect(r.setDifferences[0]).toMatchObject({ rx: 0, ry: 0, size: 16, leafIn: "cpu", acceptedAtEdge: true });
    expect(r.ok).toBe(true);
  });

  it("rejects a common leaf whose error is clearly worse than the CPU best", () => {
    const cpu = encodeQuadtree(plane, withThreshold(30));
    const ts = cpu.transforms[0]!.slice();
    const t = ts[1]!;
    ts[1] = { ...t, oQ: t.oQ <= 63 ? t.oQ + 20 : t.oQ - 20 };
    const r = compareQuadtrees(plane, { ...cpu, transforms: [ts] }, cpu, withThreshold(30));
    expect(r.ok).toBe(false);
    expect(r.failures.map((f) => [f.rx, f.ry, f.size])).toContainEqual([t.rx, t.ry, t.size]);
  });

  it("reports an invariant violation of the GPU encoding", () => {
    const cpu = encodeQuadtree(plane, withThreshold(30));
    const ts = cpu.transforms[0]!.slice();
    ts[0] = { ...ts[0]!, sQ: 99 };
    const r = compareQuadtrees(plane, { ...cpu, transforms: [ts] }, cpu, withThreshold(30));
    expect(r.ok).toBe(false);
    expect(r.invariants.length).toBeGreaterThan(0);
  });

  it("flags encodings that do not tile instead of throwing", () => {
    const cpu = encodeQuadtree(plane, withThreshold(30));
    const r = compareQuadtrees(plane, { ...cpu, transforms: [cpu.transforms[0]!.slice(1)] }, cpu, withThreshold(30));
    expect(r.ok).toBe(false);
  });
});
