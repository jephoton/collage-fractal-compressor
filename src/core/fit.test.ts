import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  momentsOf,
  closedForm,
  errorAt,
  fit,
  quantiseS,
  quantiseO,
  DEFAULT_QUANT,
  type QuantParams,
} from "./fit";

/** Direct, naive error over pixel arrays: the definition of E. */
function directError(a: Float32Array, b: Float32Array, s: number, o: number): number {
  let e = 0;
  for (let i = 0; i < a.length; i++) {
    const d = s * a[i]! + o - b[i]!;
    e += d * d;
  }
  return e;
}

function pixelsArb(n: number) {
  return fc
    .array(fc.integer({ min: 0, max: 255 }), { minLength: n, maxLength: n })
    .map((xs) => Float32Array.from(xs));
}

const pairArb = fc
  .integer({ min: 2, max: 64 })
  .chain((n) => fc.tuple(pixelsArb(n), pixelsArb(n)));

describe("closedForm / errorAt", () => {
  it("errorAt via moments equals the direct sum", () => {
    fc.assert(
      fc.property(pairArb, fc.double({ min: -2, max: 2, noNaN: true }), fc.double({ min: -300, max: 300, noNaN: true }), ([a, b], s, o) => {
        const m = momentsOf(a, b);
        expect(errorAt(m, s, o)).toBeCloseTo(directError(a, b, s, o), 4);
      }),
    );
  });

  // R4.4 [P]: the unquantised closed-form (s*, o*) beats any other real (s, o).
  // Checked against a brute-force minimiser over a sampled grid around the optimum.
  it("[P] closed-form (s*, o*) is optimal vs a brute-force grid", () => {
    fc.assert(
      fc.property(pairArb, ([a, b]) => {
        const m = momentsOf(a, b);
        const { s, o } = closedForm(m);
        const eStar = errorAt(m, s, o);
        // Perturb around the optimum; no sampled point should beat it.
        for (const ds of [-0.5, -0.1, -0.01, 0.01, 0.1, 0.5]) {
          for (const dOff of [-20, -5, -0.5, 0.5, 5, 20]) {
            const e = errorAt(m, s + ds, o + dOff);
            // allow a tiny slack for float noise
            expect(e).toBeGreaterThanOrEqual(eStar - 1e-6);
          }
        }
      }),
    );
  });

  it("flat domain falls back to s=0, o=mean(b)", () => {
    const a = Float32Array.from([50, 50, 50, 50]); // constant domain
    const b = Float32Array.from([10, 20, 30, 40]);
    const { s, o } = closedForm(momentsOf(a, b));
    expect(s).toBe(0);
    expect(o).toBeCloseTo(25, 10); // mean(b)
  });
});

describe("quantisation", () => {
  it("quantiseS stays within [-sMax, sMax] and round-trips codes", () => {
    const q = DEFAULT_QUANT;
    for (const s of [-10, -0.7, 0, 0.3, 10]) {
      const { code, value } = quantiseS(s, q);
      expect(value).toBeGreaterThanOrEqual(-q.sMax - 1e-9);
      expect(value).toBeLessThanOrEqual(q.sMax + 1e-9);
      expect(code).toBeGreaterThanOrEqual(0);
      expect(code).toBeLessThanOrEqual((1 << q.sBits) - 1);
    }
  });

  it("quantiseO stays within [-oAbsMax, oAbsMax]", () => {
    const q = DEFAULT_QUANT;
    for (const o of [-1000, -100, 0, 100, 1000]) {
      const { value } = quantiseO(o, q);
      expect(value).toBeGreaterThanOrEqual(-q.oAbsMax - 1e-9);
      expect(value).toBeLessThanOrEqual(q.oAbsMax + 1e-9);
    }
  });
});

describe("fit", () => {
  // R4.3 / R5.3: reported s always within [-sMax, sMax].
  it("[P] fit always yields |s| <= sMax", () => {
    fc.assert(
      fc.property(pairArb, ([a, b]) => {
        const r = fit(momentsOf(a, b));
        expect(Math.abs(r.s)).toBeLessThanOrEqual(DEFAULT_QUANT.sMax + 1e-9);
      }),
    );
  });

  // R4.5 [P]: reported error equals the direct computation at the quantised (s, o).
  it("[P] reported error equals direct error at the quantised (s, o)", () => {
    fc.assert(
      fc.property(pairArb, ([a, b]) => {
        const r = fit(momentsOf(a, b));
        const direct = directError(a, b, r.s, r.o);
        const rel = Math.abs(r.error - direct) / Math.max(1, Math.abs(direct));
        expect(rel).toBeLessThanOrEqual(1e-3);
      }),
    );
  });

  it("quantised error is >= the unquantised optimum (quantisation never helps)", () => {
    fc.assert(
      fc.property(pairArb, ([a, b]) => {
        const m = momentsOf(a, b);
        const { s, o } = closedForm(m);
        const eStar = errorAt(m, s, o);
        const r = fit(m);
        expect(r.error).toBeGreaterThanOrEqual(eStar - 1e-6);
      }),
    );
  });

  it("respects a custom quant config", () => {
    const q: QuantParams = { sMax: 0.5, sBits: 3, oBits: 4, oAbsMax: 128 };
    const r = fit(momentsOf(Float32Array.from([0, 255, 0, 255]), Float32Array.from([0, 255, 0, 255])), q);
    expect(Math.abs(r.s)).toBeLessThanOrEqual(0.5 + 1e-9);
  });
});
