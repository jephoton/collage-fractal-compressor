import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { makePlane, type Plane } from "./image";
import { decodeRealFrom, enlarge, toRealTransforms, type RealTransform } from "./realdecode";
import { mulberry32, syntheticEncoding } from "./synthetic";
import { ladderPixel, ladderStep, ladderView, rangeCellMap } from "./ladder";

// Constants of design "viewport.ts" (task 5). Written out here so this file does not
// depend on a module that is a separate task: BASE_ZOOM = 1, LEVEL_MAX = 10.
const BASE_ZOOM = 1;
const LEVEL_MAX = 10;

const dim = fc.constantFrom(16, 32, 48);
const seedArb = fc.integer({ min: 0, max: 0x7fffffff });

/** Synthetic mixed-size geometry with real s in [-sMax, sMax] and o in [-255, 255] (seeded). */
function realTransforms(width: number, height: number, seed: number, sMax: number): RealTransform[] {
  const enc = syntheticEncoding(width, height, seed, { forceMixed: true });
  const rnd = mulberry32(seed ^ 0x9e3779b9);
  return toRealTransforms(enc).map((t) => ({ ...t, s: (rnd() * 2 - 1) * sMax, o: (rnd() * 2 - 1) * 255 }));
}

function randomPlane(width: number, height: number, seed: number): Plane {
  const rnd = mulberry32(seed);
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = Math.fround(rnd() * 255);
  return makePlane(width, height, data);
}

function maxAbsDiff(a: Plane, b: Plane): number {
  expect(a.width).toBe(b.width);
  expect(a.height).toBe(b.height);
  let m = 0;
  for (let i = 0; i < a.data.length; i++) m = Math.max(m, Math.abs(a.data[i]! - b.data[i]!));
  return m;
}

/** The canvas after L repeated ladder steps from the base. */
function canvasAt(base: Plane, ts: readonly RealTransform[], w: number, h: number, L: number): Plane {
  let c = base;
  for (let i = 0; i < L; i++) c = ladderStep(c, ts, w, h);
  return c;
}

/** Design D10: centre of screen pixel i at scale K, integers only. */
function sampleOffset(i: number, K: number, z64: number): number {
  return Math.floor(((2 * i + 1) * K * 32) / z64);
}

describe("ladderStep", () => {
  // Feature: effects, Property 16: one ladder step equals one decode iteration of the pixel-repeated coarse image
  // **Validates: Requirements 9.1, 9.2**
  it("[P] Property 16: ladderStep equals decodeRealFrom(enlarge(coarse, 2), ts, 2k, 1), difference 0", () => {
    fc.assert(
      fc.property(dim, dim, seedArb, fc.integer({ min: 1, max: 4 }), fc.double({ min: 0.1, max: 0.99, noNaN: true }), (w, h, seed, k, sMax) => {
        const ts = realTransforms(w, h, seed, sMax);
        const coarse = randomPlane(w * k, h * k, seed + 1);
        const step = ladderStep(coarse, ts, w, h);
        const ref = decodeRealFrom(enlarge(coarse, 2), ts, 2 * k, 1);
        expect(step.width).toBe(w * k * 2);
        expect(step.height).toBe(h * k * 2);
        expect(maxAbsDiff(step, ref)).toBe(0);
      }),
      { numRuns: 25 },
    );
  });

  it("rejects a coarse plane whose size is not a whole multiple of the encoding size", () => {
    const ts = realTransforms(16, 16, 1, 0.9);
    expect(() => ladderStep(randomPlane(24, 24, 1), ts, 16, 16)).toThrow(RangeError);
  });
});

describe("ladderPixel and ladderView", () => {
  // Feature: effects, Property 17: pointwise ladder and the sampled view equal the repeated-step canvas
  // **Validates: Requirements 9.3, 9.4**
  it("[P] Property 17: ladderPixel equals the canvas of L steps; ladderView equals it sampled at ox + offset", () => {
    const arb = fc.record({
      w: dim,
      h: dim,
      seed: seedArb,
      L: fc.integer({ min: 0, max: 3 }),
      outW: fc.integer({ min: 1, max: 8 }),
      outH: fc.integer({ min: 1, max: 8 }),
      z64: fc.integer({ min: 64, max: 64 * 16 }),
      fx: fc.double({ min: 0, max: 1, noNaN: true }),
      fy: fc.double({ min: 0, max: 1, noNaN: true }),
      px: fc.double({ min: 0, max: 1, noNaN: true }),
      py: fc.double({ min: 0, max: 1, noNaN: true }),
    });
    fc.assert(
      fc.property(arb, ({ w, h, seed, L, outW, outH, z64, fx, fy, px, py }) => {
        const ts = realTransforms(w, h, seed, 0.95);
        const base = randomPlane(w * BASE_ZOOM, h * BASE_ZOOM, seed + 7);
        const canvas = canvasAt(base, ts, w, h, L);
        const cellMap = rangeCellMap(w, h, ts);
        const K = BASE_ZOOM * 2 ** L;

        // ladderPixel at a random pixel and at the far corner.
        const x = Math.min(canvas.width - 1, Math.floor(px * canvas.width));
        const y = Math.min(canvas.height - 1, Math.floor(py * canvas.height));
        expect(ladderPixel(base, ts, cellMap, w, h, L, x, y)).toBe(canvas.data[y * canvas.width + x]);
        const lx = canvas.width - 1;
        const ly = canvas.height - 1;
        expect(ladderPixel(base, ts, cellMap, w, h, L, lx, ly)).toBe(canvas.data[ly * canvas.width + lx]);

        // ladderView: choose an origin so every sample stays inside the canvas.
        const maxX = canvas.width - 1 - sampleOffset(outW - 1, K, z64);
        const maxY = canvas.height - 1 - sampleOffset(outH - 1, K, z64);
        fc.pre(maxX >= 0 && maxY >= 0);
        const ox = Math.floor(fx * maxX);
        const oy = Math.floor(fy * maxY);
        const view = ladderView(base, ts, w, h, { L, ox, oy, outW, outH, z64 });
        expect(view.width).toBe(outW);
        expect(view.height).toBe(outH);
        for (let j = 0; j < outH; j++) {
          for (let i = 0; i < outW; i++) {
            const sx = ox + sampleOffset(i, K, z64);
            const sy = oy + sampleOffset(j, K, z64);
            expect(view.data[j * outW + i]).toBe(canvas.data[sy * canvas.width + sx]);
          }
        }
      }),
      { numRuns: 25 },
    );
  });

  // Feature: effects, Property 18: ladder values stay in range, L = 0 is the identity, the ladder contracts in the base
  // **Validates: Requirements 9.5, 9.6**
  it("[P] Property 18: values in [0, 255]; L = 0 returns the base pixel; |ladder(f) - ladder(g)| <= sMax^L * |f - g| + 1e-3", () => {
    const arb = fc.record({
      w: dim,
      h: dim,
      seed: seedArb,
      L: fc.integer({ min: 0, max: 3 }),
      sMax: fc.double({ min: 0.1, max: 0.99, noNaN: true }),
      px: fc.double({ min: 0, max: 1, noNaN: true }),
      py: fc.double({ min: 0, max: 1, noNaN: true }),
    });
    fc.assert(
      fc.property(arb, ({ w, h, seed, L, sMax, px, py }) => {
        const ts = realTransforms(w, h, seed, sMax);
        const f = randomPlane(w, h, seed + 3);
        const g = randomPlane(w, h, seed + 4);
        const cellMap = rangeCellMap(w, h, ts);
        const size = w * 2 ** L;
        const sizeY = h * 2 ** L;
        const x = Math.min(size - 1, Math.floor(px * size));
        const y = Math.min(sizeY - 1, Math.floor(py * sizeY));
        const a = ladderPixel(f, ts, cellMap, w, h, L, x, y);
        const b = ladderPixel(g, ts, cellMap, w, h, L, x, y);
        expect(a).toBeGreaterThanOrEqual(0);
        expect(a).toBeLessThanOrEqual(255);
        expect(b).toBeGreaterThanOrEqual(0);
        expect(b).toBeLessThanOrEqual(255);
        let delta = 0;
        for (let i = 0; i < f.data.length; i++) delta = Math.max(delta, Math.abs(f.data[i]! - g.data[i]!));
        // The actual bound uses the largest |s| present, which is at most sMax.
        expect(Math.abs(a - b)).toBeLessThanOrEqual(sMax ** L * delta + 1e-3);
        if (L === 0) {
          expect(a).toBe(f.data[y * w + x]);
          expect(b).toBe(g.data[y * w + x]);
        }
      }),
      { numRuns: 50 },
    );
  });

  it("every ladderStep output value lies in [0, 255] even for extreme s and o", () => {
    const ts = realTransforms(32, 32, 5, 0.99).map((t, i) => ({ ...t, s: i % 2 ? 0.99 : -0.99, o: i % 3 ? 255 : -255 }));
    const out = ladderStep(randomPlane(32, 32, 9), ts, 32, 32);
    for (const v of out.data) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(255);
    }
  });
});

describe("rangeCellMap", () => {
  // Feature: effects, Property 19 (cell map part): every 4 x 4 cell names a block containing it
  // **Validates: Requirements 9.7**
  it("[P] Property 19 (cell map): every cell names a transform whose range rectangle contains the cell", () => {
    fc.assert(
      fc.property(dim, dim, seedArb, (w, h, seed) => {
        const ts = realTransforms(w, h, seed, 0.9);
        const map = rangeCellMap(w, h, ts);
        const cols = w / 4;
        const rows = h / 4;
        expect(map).toBeInstanceOf(Uint32Array);
        expect(map.length).toBe(cols * rows);
        for (let cy = 0; cy < rows; cy++) {
          for (let cx = 0; cx < cols; cx++) {
            const idx = map[cy * cols + cx]!;
            expect(idx).toBeLessThan(ts.length);
            const t = ts[idx]!;
            expect(t.rx).toBeLessThanOrEqual(cx * 4);
            expect(t.ry).toBeLessThanOrEqual(cy * 4);
            expect(t.rx + t.size).toBeGreaterThanOrEqual(cx * 4 + 4);
            expect(t.ry + t.size).toBeGreaterThanOrEqual(cy * 4 + 4);
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("pinned example (design D1, worked by hand)", () => {
  // 16x16 photo cut into four 8 blocks, every domain at (0, 0) (the only 16 x 16 domain).
  // Base b(x, y) = 4x + 2y. One step gives a 32 x 32 image (scale 2, so n = size * 2 = 16).
  // M2(p) = clamp(s * b(sx, sy) + o) with (sx, sy) = isoSourceCoord(iso, lx, ly, 16).
  const ts: RealTransform[] = [
    { rx: 0, ry: 0, size: 8, dx: 0, dy: 0, iso: 0, s: 0.5, o: 10 },
    { rx: 8, ry: 0, size: 8, dx: 0, dy: 0, iso: 4, s: -0.5, o: 100 },
    { rx: 0, ry: 8, size: 8, dx: 0, dy: 0, iso: 1, s: 0.25, o: 200 },
    { rx: 8, ry: 8, size: 8, dx: 0, dy: 0, iso: 0, s: 0.9, o: 250 },
  ];
  const base = (() => {
    const data = new Float32Array(16 * 16);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) data[y * 16 + x] = 4 * x + 2 * y;
    return makePlane(16, 16, data);
  })();

  it("one ladderStep gives the hand-worked values", () => {
    const m2 = ladderStep(base, ts, 16, 16);
    expect(m2.width).toBe(32);
    expect(m2.height).toBe(32);
    // A, identity: (3, 5) -> b(3, 5) = 22 -> 0.5 * 22 + 10 = 21
    expect(m2.data[5 * 32 + 3]).toBe(21);
    // B, flipH: pixel (20, 2), local (4, 2) -> source (11, 2), b = 48 -> -0.5 * 48 + 100 = 76
    expect(m2.data[2 * 32 + 20]).toBe(76);
    // C, rot90: pixel (1, 17), local (1, 1) -> source (1, 14), b = 32 -> 0.25 * 32 + 200 = 208
    expect(m2.data[17 * 32 + 1]).toBe(208);
    // D, identity: pixel (31, 31), local (15, 15) -> b = 90 -> 0.9 * 90 + 250 = 331, clamped to 255
    expect(m2.data[31 * 32 + 31]).toBe(255);
  });

  it("ladderPixel at L = 1 gives the same values, and L = 0 returns the base", () => {
    const cellMap = rangeCellMap(16, 16, ts);
    expect(ladderPixel(base, ts, cellMap, 16, 16, 1, 3, 5)).toBe(21);
    expect(ladderPixel(base, ts, cellMap, 16, 16, 1, 20, 2)).toBe(76);
    expect(ladderPixel(base, ts, cellMap, 16, 16, 1, 1, 17)).toBe(208);
    expect(ladderPixel(base, ts, cellMap, 16, 16, 1, 31, 31)).toBe(255);
    expect(ladderPixel(base, ts, cellMap, 16, 16, 0, 7, 9)).toBe(4 * 7 + 2 * 9);
  });

  it("rangeCellMap of the example names the four quadrant blocks", () => {
    const map = rangeCellMap(16, 16, ts);
    const at = (cx: number, cy: number): number => map[cy * 4 + cx]!;
    expect([at(0, 0), at(1, 1), at(2, 0), at(3, 1), at(0, 2), at(1, 3), at(2, 2), at(3, 3)]).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
  });
});

describe("all 8 isometries in the synthetic test encoding", () => {
  // As in synthetic.test.ts: a wrong isometry arm in the ladder must not pass unnoticed,
  // so the 64x64 mixed encoding used here must contain every isometry 0..7, and the
  // ladder step on it must still equal the iterated-decode reference.
  const seed = 3201;
  it("seed 3201, 64x64, forceMixed uses all 8 isometries", () => {
    const isos = new Set(realTransforms(64, 64, seed, 0.9).map((t) => t.iso));
    expect([...isos].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("ladderStep equals decodeRealFrom on that encoding at scale 1 -> 2", () => {
    const ts = realTransforms(64, 64, seed, 0.9);
    const coarse = randomPlane(64, 64, 11);
    expect(maxAbsDiff(ladderStep(coarse, ts, 64, 64), decodeRealFrom(enlarge(coarse, 2), ts, 2, 1))).toBe(0);
  });
});

describe("RangeErrors (R9.8)", () => {
  // Valid tiling of 16x16 by sixteen 4 blocks; domains (0, 0) (8 x 8 edge fits).
  const tiled = (): RealTransform[] => {
    const out: RealTransform[] = [];
    for (let y = 0; y < 16; y += 4) {
      for (let x = 0; x < 16; x += 4) out.push({ rx: x, ry: y, size: 4, dx: 0, dy: 0, iso: 0, s: 0.5, o: 0 });
    }
    return out;
  };
  const base = randomPlane(16, 16, 2);

  it("accepts the valid tiling used by the error cases", () => {
    const ts = tiled();
    expect(() => rangeCellMap(16, 16, ts)).not.toThrow();
    expect(() => ladderStep(base, ts, 16, 16)).not.toThrow();
  });

  it("an origin that is not a multiple of 4 throws a RangeError naming the problem", () => {
    const ts = tiled();
    ts[0] = { ...ts[0]!, rx: 2 };
    expect(() => rangeCellMap(16, 16, ts)).toThrow(RangeError);
    expect(() => rangeCellMap(16, 16, ts)).toThrow(/multiple of 4/);
    expect(() => ladderStep(base, ts, 16, 16)).toThrow(/multiple of 4/);
  });

  it("a size that is not a multiple of 4 throws a RangeError", () => {
    const ts: RealTransform[] = [
      { rx: 0, ry: 0, size: 2, dx: 0, dy: 0, iso: 0, s: 0.5, o: 0 },
    ];
    expect(() => rangeCellMap(2, 2, ts)).toThrow(RangeError);
  });

  it("L = 11 and L = -1 and a fractional L throw a RangeError naming the level", () => {
    const ts = tiled();
    const cellMap = rangeCellMap(16, 16, ts);
    expect(LEVEL_MAX).toBe(10);
    expect(() => ladderPixel(base, ts, cellMap, 16, 16, LEVEL_MAX + 1, 0, 0)).toThrow(RangeError);
    expect(() => ladderPixel(base, ts, cellMap, 16, 16, LEVEL_MAX + 1, 0, 0)).toThrow(/level|LEVEL_MAX/i);
    expect(() => ladderPixel(base, ts, cellMap, 16, 16, -1, 0, 0)).toThrow(RangeError);
    expect(() => ladderPixel(base, ts, cellMap, 16, 16, 1.5, 0, 0)).toThrow(RangeError);
    const p = { ox: 0, oy: 0, outW: 1, outH: 1, z64: 64 };
    expect(() => ladderView(base, ts, 16, 16, { ...p, L: LEVEL_MAX + 1 })).toThrow(RangeError);
    expect(() => ladderView(base, ts, 16, 16, { ...p, L: -1 })).toThrow(RangeError);
  });

  it("L = LEVEL_MAX is accepted (boundary just inside)", () => {
    const ts = tiled();
    const cellMap = rangeCellMap(16, 16, ts);
    const v = ladderPixel(base, ts, cellMap, 16, 16, LEVEL_MAX, 5, 7);
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThanOrEqual(255);
  });

  it("a base plane of the wrong size throws a RangeError naming the base", () => {
    const ts = tiled();
    const cellMap = rangeCellMap(16, 16, ts);
    const wrong = randomPlane(15, 16, 3);
    expect(() => ladderPixel(wrong, ts, cellMap, 16, 16, 1, 0, 0)).toThrow(RangeError);
    expect(() => ladderPixel(wrong, ts, cellMap, 16, 16, 1, 0, 0)).toThrow(/base/i);
    expect(() => ladderView(wrong, ts, 16, 16, { L: 1, ox: 0, oy: 0, outW: 1, outH: 1, z64: 64 })).toThrow(/base/i);
  });

  it("transforms that leave a gap or overlap throw a RangeError naming the tiling", () => {
    const gap = tiled().slice(1);
    expect(() => rangeCellMap(16, 16, gap)).toThrow(RangeError);
    expect(() => rangeCellMap(16, 16, gap)).toThrow(/tile|cover/i);
    const overlap = [...tiled(), tiled()[0]!];
    expect(() => rangeCellMap(16, 16, overlap)).toThrow(RangeError);
    expect(() => rangeCellMap(16, 16, overlap)).toThrow(/tile|cover|overlap/i);
  });
});

describe("ladderView clamps an overhanging window to the canvas edge", () => {
  it("samples past the right and bottom edge equal the last canvas pixel; ladderPixel still throws", () => {
    const ts = realTransforms(16, 16, 5, 0.7);
    const base = randomPlane(16, 16, 9);
    const cellMap = rangeCellMap(16, 16, ts);
    const L = 1;
    const size = 16 * BASE_ZOOM * 2 ** L;
    // z64 = 64 * K: one canvas pixel per output pixel; the window starts 4 pixels before the edge and is 8 wide.
    const view = ladderView(base, ts, 16, 16, { L, ox: size - 4, oy: size - 4, outW: 8, outH: 8, z64: 64 * 2 });
    for (let j = 0; j < 8; j++) {
      for (let i = 0; i < 8; i++) {
        const x = Math.min(size - 4 + i, size - 1);
        const y = Math.min(size - 4 + j, size - 1);
        expect(view.data[j * 8 + i]).toBe(ladderPixel(base, ts, cellMap, 16, 16, L, x, y));
      }
    }
    // A window entirely past the edge is all the corner pixel.
    const far = ladderView(base, ts, 16, 16, { L, ox: size + 50, oy: size + 50, outW: 2, outH: 2, z64: 128 });
    const corner = ladderPixel(base, ts, cellMap, 16, 16, L, size - 1, size - 1);
    expect(Array.from(far.data)).toEqual([corner, corner, corner, corner]);
    expect(() => ladderPixel(base, ts, cellMap, 16, 16, L, size, 0)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// colour spec, task 2.1: the optional `shift` of ladderView (design D3, R4.2, R4.3, R4.6, R4.7).
// A chroma plane at half size is read at the LUMA window position: the sampled canvas
// coordinate is floor((ox + off(i)) / 2) per axis, clamped to the plane's own canvas.
// ---------------------------------------------------------------------------

describe("ladderView shift (chroma sampling)", () => {
  const viewArb = fc.record({
    w: dim,
    h: dim,
    seed: seedArb,
    L: fc.integer({ min: 0, max: 3 }),
    outW: fc.integer({ min: 1, max: 8 }),
    outH: fc.integer({ min: 1, max: 8 }),
    z64: fc.integer({ min: 64, max: 64 * 16 }),
    // Luma-canvas origin: up to twice the plane's canvas size (the luma canvas is twice as wide).
    ox: fc.integer({ min: 0, max: 2 * 48 * 8 }),
    oy: fc.integer({ min: 0, max: 2 * 48 * 8 }),
  });

  // Feature: colour, Property 9: shift 0 changes nothing
  // **Validates: Requirements 4.3**
  it("[P] Property 9: shift 0 or omitted gives exactly the unshifted result", () => {
    fc.assert(
      fc.property(viewArb, ({ w, h, seed, L, outW, outH, z64, ox, oy }) => {
        const ts = realTransforms(w, h, seed, 0.95);
        const base = randomPlane(w, h, seed + 7);
        const p = { L, ox, oy, outW, outH, z64 };
        const plain = ladderView(base, ts, w, h, p);
        const zero = ladderView(base, ts, w, h, { ...p, shift: 0 });
        expect(Array.from(zero.data)).toEqual(Array.from(plain.data));
      }),
      { numRuns: 25 },
    );
  });

  // Feature: colour, Property 10: shift 1 samples the half-resolution coordinate
  // **Validates: Requirements 4.2, 4.6**
  it("[P] Property 10: shift 1 equals the canvas sampled at floor(c / 2), c = luma coordinate before clamping", () => {
    fc.assert(
      fc.property(viewArb, ({ w, h, seed, L, outW, outH, z64, ox, oy }) => {
        const ts = realTransforms(w, h, seed, 0.95);
        const base = randomPlane(w, h, seed + 7);
        const canvas = canvasAt(base, ts, w, h, L);
        const K = BASE_ZOOM * 2 ** L;
        const view = ladderView(base, ts, w, h, { L, ox, oy, outW, outH, z64, shift: 1 });
        expect(view.width).toBe(outW);
        expect(view.height).toBe(outH);
        for (let j = 0; j < outH; j++) {
          for (let i = 0; i < outW; i++) {
            const cx = Math.min(Math.floor((ox + sampleOffset(i, K, z64)) / 2), canvas.width - 1);
            const cy = Math.min(Math.floor((oy + sampleOffset(j, K, z64)) / 2), canvas.height - 1);
            expect(view.data[j * outW + i]).toBe(canvas.data[cy * canvas.width + cx]);
          }
        }
      }),
      { numRuns: 25 },
    );
  });

  it("at level 0 and zoom 1 with an even origin, the luma pixels (2m, 2m + 1) read the same chroma pixel", () => {
    const ts = realTransforms(16, 16, 3, 0.8);
    const base = randomPlane(16, 16, 11);
    const v = ladderView(base, ts, 16, 16, { L: 0, ox: 4, oy: 6, outW: 16, outH: 4, z64: 64, shift: 1 });
    for (let j = 0; j < 4; j++) {
      for (let m = 0; m < 8; m++) expect(v.data[j * 16 + 2 * m]).toBe(v.data[j * 16 + 2 * m + 1]);
    }
  });

  it("an odd origin and an odd pixel index do not misalign the pairs (the case option A of D3 gets wrong)", () => {
    const ts = realTransforms(16, 16, 3, 0.8);
    const base = randomPlane(16, 16, 11);
    const v = ladderView(base, ts, 16, 16, { L: 0, ox: 5, oy: 0, outW: 8, outH: 1, z64: 64, shift: 1 });
    // c = 5 + i: chroma = floor((5 + i) / 2) -> 2, 3, 3, 4, 4, 5, 5, 6 for i = 0..7
    const expectChroma = [2, 3, 3, 4, 4, 5, 5, 6];
    for (let i = 0; i < 8; i++) {
      const ref = ladderView(base, ts, 16, 16, { L: 0, ox: expectChroma[i]!, oy: 0, outW: 1, outH: 1, z64: 64 });
      // outW 1, z64 64, level 0: sample = ox + floor(1 * 1 * 32 / 64) = ox + 0
      expect(v.data[i]).toBe(ref.data[0]);
    }
  });

  // Feature: colour, Property 13: colour windows clamp at the canvas edge like luma windows
  // **Validates: Requirements 4.7**
  it("[P] Property 13: a chroma window that overhangs the canvas reads the last chroma canvas pixel and does not throw", () => {
    fc.assert(
      fc.property(dim, dim, seedArb, fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 5000 }), (w, h, seed, L, extra) => {
        const ts = realTransforms(w, h, seed, 0.9);
        const base = randomPlane(w, h, seed + 1);
        const K = BASE_ZOOM * 2 ** L;
        const cellMap = rangeCellMap(w, h, ts);
        const lastX = w * K - 1;
        const lastY = h * K - 1;
        const corner = ladderPixel(base, ts, cellMap, w, h, L, lastX, lastY);
        // Origin well past the (twice as large) luma canvas edge.
        const far = 2 * w * K + 2 * h * K + extra;
        const v = ladderView(base, ts, w, h, { L, ox: far, oy: far, outW: 2, outH: 2, z64: 64 * K, shift: 1 });
        expect(Array.from(v.data)).toEqual([corner, corner, corner, corner]);
      }),
      { numRuns: 25 },
    );
  });

  it("rejects a shift other than 0 and 1 with a RangeError", () => {
    const ts = realTransforms(16, 16, 1, 0.9);
    const base = randomPlane(16, 16, 2);
    const p = { L: 0, ox: 0, oy: 0, outW: 1, outH: 1, z64: 64 };
    expect(() => ladderView(base, ts, 16, 16, { ...p, shift: 2 as unknown as 0 })).toThrow(RangeError);
    expect(() => ladderView(base, ts, 16, 16, { ...p, shift: -1 as unknown as 0 })).toThrow(RangeError);
    expect(() => ladderView(base, ts, 16, 16, { ...p, shift: 0.5 as unknown as 0 })).toThrow(RangeError);
  });
});
