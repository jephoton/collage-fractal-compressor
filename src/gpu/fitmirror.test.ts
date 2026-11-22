import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { DEFAULT_QUANT, dequantiseO, dequantiseS, fit, momentsOf } from "../core/fit";
import {
  centredErrorAt,
  centredStats,
  centredStatsF32,
  directErrorAtCodes,
  fitCentred,
  fitCentredF32,
  fitRawF32,
  epsilonBound,
  epsilonTerms,
  flipStats,
  gamma,
  SAFETY,
  U,
} from "./fitmirror";

const N = 64;
const q = DEFAULT_QUANT;

/** Pixels as quarter-multiples in [0, 255]: exactly what 2x2 box averages of integers give. */
const pixel = fc.integer({ min: 0, max: 1020 }).map((v) => v / 4);
const block = fc.array(pixel, { minLength: N, maxLength: N });
const constBlock = pixel.map((v) => new Array<number>(N).fill(v));
const nearFlat = fc
  .tuple(pixel, fc.array(fc.integer({ min: -2, max: 2 }), { minLength: N, maxLength: N }))
  .map(([base, d]) => d.map((x) => Math.min(255, Math.max(0, base + x / 4))));
const domainBlock = fc.oneof(block, block, constBlock, nearFlat);
const rangeBlock = fc.oneof(block, block, constBlock, nearFlat);

const approx = (x: number, y: number, rel: number, abs: number) => Math.abs(x - y) <= rel * Math.abs(y) + abs;

describe("Feature: gpu-encoder, Property 11: Centred fit equals fit.ts", () => {
  // **Validates: Requirements 8.1, 8.3**
  it("f64 centred fit matches fit(momentsOf(a, b)) in error, and in codes unless at a rounding boundary", () => {
    fc.assert(
      fc.property(domainBlock, rangeBlock, (a, b) => {
        const ref = fit(momentsOf(Float32Array.from(a), Float32Array.from(b)), q);
        const got = fitCentred(a, b, q);
        expect(approx(got.error, ref.error, 1e-9, 1e-6)).toBe(true);
        if (got.sQ !== ref.sQ || got.oQ !== ref.oQ) {
          // Rounding boundary: the error check above is the requirement.
          expect(Math.abs(got.sQ - ref.sQ)).toBeLessThanOrEqual(1);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("a constant domain gives s* = 0 and s code 16", () => {
    fc.assert(
      fc.property(constBlock, rangeBlock, (a, b) => {
        const got = fitCentred(a, b, q);
        expect(got.sStar).toBe(0);
        expect(got.sQ).toBe(16);
        expect(got.s).toBeCloseTo(dequantiseS(16, q), 12);
      }),
      { numRuns: 100 },
    );
  });

  it("centred error at the chosen codes equals the direct sum", () => {
    fc.assert(
      fc.property(domainBlock, rangeBlock, (a, b) => {
        const got = fitCentred(a, b, q);
        expect(approx(got.error, directErrorAtCodes(a, b, got.sQ, got.oQ, q), 1e-9, 1e-6)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });
});

/** High-contrast: pixels only 0 or 255. */
const highContrast = fc.array(fc.constantFrom(0, 255), { minLength: N, maxLength: N });
/** Anti-correlated bright pair: s* ≈ -0.9 and o_given ≈ 390 > 255, so o is clamped. */
const clampedPair = fc
  .array(fc.integer({ min: 600, max: 1020 }).map((v) => v / 4), { minLength: N, maxLength: N })
  .map((a) => ({ a, b: a.map((x) => Math.min(255, Math.max(0, 255 - 0.9 * (x - 150)))) }));
const pairGen = fc.oneof(
  fc.tuple(domainBlock, rangeBlock).map(([a, b]) => ({ a, b })),
  fc.tuple(domainBlock, rangeBlock).map(([a, b]) => ({ a, b })),
  fc.tuple(highContrast, highContrast).map(([a, b]) => ({ a, b })),
  fc.tuple(highContrast, block).map(([a, b]) => ({ a, b })),
  clampedPair,
);

describe("Feature: gpu-encoder, Property 12: f32 error is within ε of the exact error at the same codes", () => {
  // **Validates: Requirements 8.2**
  it("|E_f32 − E_f64| ≤ ε₀(Saa_c, Sbb_c) + ρ·E_f32 over random, constant, near-flat, high-contrast and clamped-o pairs", () => {
    fc.assert(
      fc.property(pairGen, ({ a, b }) => {
        const g = fitCentredF32(a, b, q);
        const st = centredStats(a, b);
        const exact = centredErrorAt(st, dequantiseS(g.sQ, q), dequantiseO(g.oQ, q));
        const { eps0, rho } = epsilonBound({ saaMax: st.saaC, sbbC: st.sbbC, est: g.error }, q);
        expect(Math.abs(g.error - exact)).toBeLessThanOrEqual(eps0 + rho * g.error);
      }),
      { numRuns: 1000 },
    );
  });

  it("ε₀ is monotone in A and B, and ε in est", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        (a, b, da, db, de) => {
          const lo = epsilonBound({ saaMax: a, sbbC: b, est: 10 }, q);
          expect(epsilonBound({ saaMax: a + da, sbbC: b, est: 10 }, q).eps0).toBeGreaterThanOrEqual(lo.eps0);
          expect(epsilonBound({ saaMax: a, sbbC: b + db, est: 10 }, q).eps0).toBeGreaterThanOrEqual(lo.eps0);
          expect(epsilonBound({ saaMax: a, sbbC: b, est: 10 + de }, q).eps).toBeGreaterThanOrEqual(lo.eps);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("f32 codes are within one step of the f64 codes", () => {
    fc.assert(
      fc.property(domainBlock, rangeBlock, (a, b) => {
        const g = fitCentredF32(a, b, q);
        const r = fitCentred(a, b, q);
        expect(Math.abs(g.sQ - r.sQ)).toBeLessThanOrEqual(1);
        expect(Math.abs(g.oQ - r.oQ)).toBeLessThanOrEqual(1);
      }),
      { numRuns: 300 },
    );
  });
});

describe("why D3 exists: raw f32 moments vs centred f32", () => {
  // Bright, low-contrast block pair: every raw term is ~1e6..1e7, E is small.
  const a = Array.from({ length: N }, (_, i) => 200 + ((i * 7) % 5) * 0.25);
  const b = Array.from({ length: N }, (_, i) => 180 + ((i * 3) % 7) * 0.25 + ((i * 7) % 5) * 0.1);

  it("raw f32 misses the 1e-4 relative bound, centred f32 meets it", () => {
    const raw = fitRawF32(a, b, q);
    const rawExact = directErrorAtCodes(a, b, raw.sQ, raw.oQ, q);
    const cen = fitCentredF32(a, b, q);
    const cenExact = directErrorAtCodes(a, b, cen.sQ, cen.oQ, q);
    const rawRel = Math.abs(raw.error - rawExact) / rawExact;
    const cenRel = Math.abs(cen.error - cenExact) / cenExact;
    expect(rawRel).toBeGreaterThan(1e-4);
    expect(cenRel).toBeLessThanOrEqual(1e-4);
  });
});

describe("epsilonBound magnitudes (design D11)", () => {
  it("A = B = 1e6 gives ε₀ of about 35 grey²", () => {
    const { eps0, rho } = epsilonBound({ saaMax: 1e6, sbbC: 1e6, est: 0 }, q);
    expect(eps0).toBeGreaterThan(30);
    expect(eps0).toBeLessThan(40);
    expect(rho).toBeCloseTo(2 * gamma(6), 12);
  });

  it("A = B = 1e5 gives ε₀ of a few grey²", () => {
    const { eps0 } = epsilonBound({ saaMax: 1e5, sbbC: 1e5, est: 0 }, q);
    expect(eps0).toBeGreaterThan(3);
    expect(eps0).toBeLessThan(6);
  });

  it("the constants are the documented ones", () => {
    expect(U).toBe(2 ** -24);
    expect(SAFETY).toBe(2);
    expect(epsilonTerms(1, 1, q).deltaHat).toBeCloseTo(255 / 127, 12);
  });
});

describe("assumption A1 (D11): code flips between the f32 and f64 paths (measurement, not asserted)", () => {
  /*
   * First attempt (task 4) measured the raw f32 error against f64: 8 454 of
   * 20 000 random pairs were more than 1e-3 absolute off, up to about 0.63 grey².
   * That motivated D11. This test measures the other half: how often the f32
   * path picks different s or o codes from the f64 path.
   */
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  it("prints flip counts for random and structured pairs", () => {
    const r = rng(12345);
    const quarter = () => Math.floor(r() * 1021) / 4;
    const random = Array.from({ length: 20000 }, () => ({
      a: Array.from({ length: N }, quarter),
      b: Array.from({ length: N }, quarter),
    }));
    // Smooth-plus-noise pairs: b is a scaled, shifted copy of a plus noise, so
    // s* sits near arbitrary points between code boundaries.
    const related = Array.from({ length: 20000 }, () => {
      const a = Array.from({ length: N }, quarter);
      const s = r() * 1.8 - 0.9;
      const o = r() * 100;
      const noise = r() * 4;
      return { a, b: a.map((x) => Math.min(255, Math.max(0, s * x + o + (r() - 0.5) * noise))) };
    });
    const stats1 = flipStats(random, q);
    const stats2 = flipStats(related, q);
    console.log(`[A1] random pairs:  ${JSON.stringify(stats1)}`);
    console.log(`[A1] related pairs: ${JSON.stringify(stats2)}`);
    expect(stats1.total).toBe(20000);
    expect(stats2.total).toBe(20000);
  });
});

describe("f32 mirror basics", () => {
  it("constant block pair: Saa_c is exactly 0", () => {
    const a = new Array<number>(N).fill(123.25);
    const b = Array.from({ length: N }, (_, i) => i);
    expect(centredStatsF32(a, b).saaC).toBe(0);
    expect(fitCentredF32(a, b, q).sQ).toBe(16);
  });
});
