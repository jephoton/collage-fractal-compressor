import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  composeIsos,
  composeSO,
  contrastScale,
  controlsFor,
  DEFAULT_SETTINGS,
  domainMeans,
  dreamRange,
  EFFECT_IDS,
  EFFECTS_ENABLED,
  negativeScale,
  retargetOffset,
  type EffectFlags,
  type EffectId,
  type EffectSettings,
} from "./effects";
import { DEFAULT_QUANT } from "./fit";
import { makePlane } from "./image";
import { compose, type Isometry } from "./isometry";
import { decodeRealFrom, toRealTransforms, type RealTransform } from "./realdecode";
import { shimmerScale } from "./shimmer";
import { mulberry32, syntheticEncoding } from "./synthetic";

// Spec: .kiro/specs/effects (requirements R1 to R3, design Properties 1 to 3).

const SMAX = DEFAULT_QUANT.sMax;
const EPS = 1e-12;

const sMaxArb = fc.double({ min: 0.001, max: 0.999, noNaN: true });
const finiteS = fc.double({ min: -1e6, max: 1e6, noNaN: true });
const lambdaArb = fc.double({ min: -1, max: 1, noNaN: true });
const sign = (x: number): number => (x > 0 ? 1 : x < 0 ? -1 : 0);

describe("contrastScale", () => {
  // Feature: effects, Property 1: dream and abstraction keep contrast bounded and ordered
  it("Property 1: |s'| <= sMax and s' keeps the sign of s", () => {
    // **Validates: Requirements 1.2**
    fc.assert(
      fc.property(finiteS, lambdaArb, sMaxArb, (s, lambda, sMax) => {
        const s2 = contrastScale(s, lambda, sMax);
        expect(Number.isFinite(s2)).toBe(true);
        expect(Math.abs(s2)).toBeLessThanOrEqual(sMax + EPS);
        expect(s2 * s).toBeGreaterThanOrEqual(0);
      }),
    );
  });

  it("Property 1: abstraction shrinks, dream grows, and |s'| is non-decreasing in lambda", () => {
    // **Validates: Requirements 1.3**
    fc.assert(
      fc.property(
        sMaxArb,
        fc.double({ min: -1, max: 1, noNaN: true }),
        lambdaArb,
        lambdaArb,
        (sMax, frac, l1, l2) => {
          const s = frac * sMax; // |s| <= sMax
          const lo = Math.min(l1, l2);
          const hi = Math.max(l1, l2);
          if (lo <= 0) expect(Math.abs(contrastScale(s, lo, sMax))).toBeLessThanOrEqual(Math.abs(s) + EPS);
          if (hi >= 0) expect(Math.abs(contrastScale(s, hi, sMax))).toBeGreaterThanOrEqual(Math.abs(s) - EPS);
          expect(Math.abs(contrastScale(s, lo, sMax))).toBeLessThanOrEqual(
            Math.abs(contrastScale(s, hi, sMax)) + EPS,
          );
        },
      ),
    );
  });

  it("Property 1: lambda 0 returns s, -1 returns 0, 1 returns sign(s)*sMax", () => {
    // **Validates: Requirements 1.4**
    fc.assert(
      fc.property(sMaxArb, fc.double({ min: -1, max: 1, noNaN: true }), (sMax, frac) => {
        const s = frac * sMax;
        expect(contrastScale(s, 0, sMax)).toBeCloseTo(s, 12);
        expect(contrastScale(s, -1, sMax)).toBeCloseTo(0, 12);
        expect(contrastScale(s, 1, sMax)).toBeCloseTo(sign(s) * sMax, 12);
      }),
    );
  });

  it("matches the formulas on worked examples", () => {
    expect(contrastScale(0.5, 0.5, 0.9)).toBeCloseTo(0.7, 12); // 0.5 + 0.5 * (0.9 - 0.5)
    expect(contrastScale(-0.5, 0.5, 0.9)).toBeCloseTo(-0.7, 12);
    expect(contrastScale(0.5, -0.5, 0.9)).toBeCloseTo(0.25, 12); // s * (1 + lambda)
    expect(contrastScale(-0.5, -0.5, 0.9)).toBeCloseTo(-0.25, 12);
  });

  it("keeps flat blocks flat: sign(0) = 0, so s = 0 stays 0 for every lambda", () => {
    for (const lambda of [-1, -0.3, 0, 0.3, 1]) expect(contrastScale(0, lambda, SMAX)).toBe(0);
  });

  it("clamps s to [-sMax, sMax] before mapping", () => {
    expect(contrastScale(2, 0, 0.9)).toBeCloseTo(0.9, 12);
    expect(contrastScale(-2, 0, 0.9)).toBeCloseTo(-0.9, 12);
    expect(contrastScale(2, -0.5, 0.9)).toBeCloseTo(0.45, 12);
  });

  it("boundary values of lambda: -1, just inside, 0 (both sides), just inside, 1", () => {
    const s = 0.4;
    const sMax = 0.9;
    expect(contrastScale(s, -1, sMax)).toBeCloseTo(0, 12);
    expect(contrastScale(s, -0.99, sMax)).toBeCloseTo(0.004, 12);
    expect(contrastScale(s, -1e-9, sMax)).toBeCloseTo(s, 6);
    expect(contrastScale(s, 0, sMax)).toBeCloseTo(s, 12);
    expect(contrastScale(s, 1e-9, sMax)).toBeCloseTo(s, 6);
    expect(contrastScale(s, 0.99, sMax)).toBeCloseTo(0.4 + 0.99 * 0.5, 12);
    expect(contrastScale(s, 1, sMax)).toBeCloseTo(sMax, 12);
  });

  it("throws RangeError naming lambda when it is outside [-1, 1] or not finite", () => {
    for (const bad of [1.01, -1.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => contrastScale(0.5, bad, 0.9)).toThrow(RangeError);
      expect(() => contrastScale(0.5, bad, 0.9)).toThrow(/lambda/i);
    }
  });

  it("throws RangeError naming sMax when it is not in (0, 1)", () => {
    for (const bad of [0, 1, -0.1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => contrastScale(0.5, 0, bad)).toThrow(RangeError);
      expect(() => contrastScale(0.5, 0, bad)).toThrow(/sMax/);
    }
  });
});

describe("negativeScale", () => {
  // Feature: effects, Property 2: detail negative never increases contrast
  it("Property 2: |s'| <= |s|", () => {
    // **Validates: Requirements 2.2**
    fc.assert(
      fc.property(finiteS, fc.double({ min: 0, max: 1, noNaN: true }), (s, t) => {
        expect(Math.abs(negativeScale(s, t))).toBeLessThanOrEqual(Math.abs(s) + EPS * Math.abs(s));
      }),
    );
  });

  it("Property 2: t = 0 returns s, t = 0.5 returns 0, t = 1 returns -s", () => {
    // **Validates: Requirements 2.2**
    fc.assert(
      fc.property(finiteS, (s) => {
        expect(negativeScale(s, 0)).toBe(s);
        expect(negativeScale(s, 0.5)).toBeCloseTo(0, 9);
        expect(negativeScale(s, 1)).toBe(-s);
      }),
    );
  });

  it("returns s * (1 - 2t) on a worked example", () => {
    expect(negativeScale(0.6, 0.25)).toBeCloseTo(0.3, 12);
    expect(negativeScale(-0.6, 0.75)).toBeCloseTo(0.3, 12);
  });

  it("boundary values of t: 0, just inside, 0.5, just inside, 1", () => {
    expect(negativeScale(0.8, 0)).toBe(0.8);
    expect(negativeScale(0.8, 0.01)).toBeCloseTo(0.8 * 0.98, 12);
    expect(negativeScale(0.8, 0.5)).toBeCloseTo(0, 12);
    expect(negativeScale(0.8, 0.99)).toBeCloseTo(0.8 * -0.98, 12);
    expect(negativeScale(0.8, 1)).toBe(-0.8);
  });

  it("throws RangeError naming t when it is outside [0, 1] or not finite", () => {
    for (const bad of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => negativeScale(0.5, bad)).toThrow(RangeError);
      expect(() => negativeScale(0.5, bad)).toThrow(/\bt\b/);
    }
  });
});

describe("retargetOffset", () => {
  // Feature: effects, Property 3: retargeting the offset preserves the block mean
  it("Property 3: s2*mu + o' equals s*mu + o (Mean_Preservation)", () => {
    // **Validates: Requirements 3.4**
    const val = fc.double({ min: -1e3, max: 1e3, noNaN: true });
    fc.assert(
      fc.property(val, val, val, fc.double({ min: 0, max: 255, noNaN: true }), (s, s2, o, mu) => {
        const o2 = retargetOffset(o, s, s2, mu);
        const lhs = s2 * mu + o2;
        const rhs = s * mu + o;
        const scale = Math.max(1, Math.abs(s * mu), Math.abs(s2 * mu), Math.abs(o), Math.abs(o2));
        expect(Math.abs(lhs - rhs)).toBeLessThanOrEqual(1e-9 * scale);
      }),
    );
  });

  it("returns o + (s - s2) * mu on a worked example", () => {
    expect(retargetOffset(10, 0.5, 0.2, 100)).toBeCloseTo(40, 12);
    expect(retargetOffset(10, 0.5, 0.5, 100)).toBe(10);
    expect(retargetOffset(10, 0.5, 0.8, 0)).toBe(10);
  });
});

describe("domainMeans", () => {
  function tr(dx: number, dy: number, size: number): RealTransform {
    return { rx: 0, ry: 0, size, dx, dy, iso: 0, s: 0.5, o: 0 };
  }

  function sourcePlane(w: number, h: number) {
    const data = new Float32Array(w * h);
    for (let i = 0; i < data.length; i++) data[i] = (i * 37 + (i % 7) * 11) % 256;
    return makePlane(w, h, data);
  }

  function bruteMean(p: ReturnType<typeof sourcePlane>, x0: number, y0: number, side: number): number {
    let sum = 0;
    for (let y = y0; y < y0 + side; y++) for (let x = x0; x < x0 + side; x++) sum += p.data[y * p.width + x]!;
    return sum / (side * side);
  }

  it("equals a brute-force mean over (dx, dy, 2*size, 2*size), in transform order", () => {
    // **Validates: Requirements 3.1**
    const src = sourcePlane(16, 16);
    const ts = [tr(8, 8, 4), tr(0, 0, 8), tr(3, 5, 2), tr(12, 0, 2), tr(0, 12, 2)];
    const means = domainMeans(ts, src);
    expect(means).toHaveLength(ts.length);
    ts.forEach((t, i) => {
      expect(means[i]).toBeCloseTo(bruteMean(src, t.dx, t.dy, 2 * t.size), 4);
    });
    // order: the first transform is the (8, 8, 8x8) domain, not the sorted one
    expect(means[0]).not.toBeCloseTo(means[1]!, 6);
  });

  it("is a Float32Array and returns the constant for a flat plane", () => {
    const src = makePlane(16, 16, new Float32Array(256).fill(77));
    const means = domainMeans([tr(0, 0, 8), tr(4, 4, 4)], src);
    expect(means).toBeInstanceOf(Float32Array);
    expect(means[0]).toBeCloseTo(77, 5);
    expect(means[1]).toBeCloseTo(77, 5);
  });

  it("accepts a domain that touches the plane edge exactly", () => {
    const src = sourcePlane(16, 16);
    expect(() => domainMeans([tr(8, 8, 4)], src)).not.toThrow();
  });

  it("throws RangeError naming the transform index when a domain leaves the source", () => {
    // **Validates: Requirements 3.2**
    const src = sourcePlane(16, 16);
    const cases: RealTransform[] = [tr(9, 8, 4), tr(8, 9, 4), tr(-1, 0, 4), tr(0, -1, 4)];
    for (const bad of cases) {
      const ts = [tr(0, 0, 2), tr(4, 4, 2), bad];
      expect(() => domainMeans(ts, src)).toThrow(RangeError);
      expect(() => domainMeans(ts, src)).toThrow(/\b2\b/);
    }
  });
});

// ---------------------------------------------------------------------------
// Task 4.1: composition, flags, defaults, controls (Properties 4, 5, 6, 8, 10).
// Written before the implementation; they fail until task 4.2 adds the exports.
// ---------------------------------------------------------------------------

/** Synthetic mixed-size transforms with real s in [-sMax, sMax] and o in [-200, 200]. */
function realTs(w: number, h: number, seed: number): RealTransform[] {
  const rnd = mulberry32(seed ^ 0x51ed270b);
  return toRealTransforms(syntheticEncoding(w, h, seed, { forceMixed: true })).map((t) => ({
    ...t,
    s: (rnd() * 2 - 1) * SMAX,
    o: (rnd() * 2 - 1) * 200,
  }));
}

function meansFor(n: number, seed: number): Float32Array {
  const rnd = mulberry32(seed ^ 0x2545f491);
  const m = new Float32Array(n);
  for (let i = 0; i < n; i++) m[i] = rnd() * 255;
  return m;
}

function randomPlane(w: number, h: number, seed: number) {
  const rnd = mulberry32(seed);
  const data = new Float32Array(w * h);
  for (let i = 0; i < data.length; i++) data[i] = rnd() * 255;
  return makePlane(w, h, data);
}

function maxAbsDiff(a: Float32Array, b: Float32Array): number {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - b[i]!));
  return m;
}

const dimArb = fc.constantFrom(16, 32, 48);
const seedArb = fc.integer({ min: 0, max: 0x7fffffff });
const timeArb = fc.double({ min: 0, max: 1000, noNaN: true });
const isoArb = fc.integer({ min: 0, max: 7 }) as fc.Arbitrary<Isometry>;

const settingsArb: fc.Arbitrary<EffectSettings> = fc.record({
  lambda: lambdaArb,
  negative: fc.double({ min: 0, max: 1, noNaN: true }),
  kaleidoscope: isoArb,
  shimmer: fc.record({
    on: fc.boolean(),
    amplitude: fc.double({ min: 0, max: 1, noNaN: true }),
    hz: fc.double({ min: 0, max: 2, noNaN: true }),
    seed: fc.integer({ min: 0, max: 0xffff }),
  }),
});

const flagsArb: fc.Arbitrary<EffectFlags> = fc.record({
  dream: fc.boolean(),
  abstraction: fc.boolean(),
  negative: fc.boolean(),
  kaleidoscope: fc.boolean(),
  shimmer: fc.boolean(),
});

const NEUTRAL: EffectSettings = {
  lambda: 0,
  negative: 0,
  kaleidoscope: 0,
  shimmer: { on: false, amplitude: 0.5, hz: 0.5, seed: 1 },
};

/** The settings a disabled effect is equivalent to (R4.2): dream and abstraction clamp lambda's sign. */
function neutralised(s: EffectSettings, f: EffectFlags): EffectSettings {
  let lambda = s.lambda;
  if (!f.dream) lambda = Math.min(lambda, 0);
  if (!f.abstraction) lambda = Math.max(lambda, 0);
  return {
    lambda,
    negative: f.negative ? s.negative : 0,
    kaleidoscope: f.kaleidoscope ? s.kaleidoscope : 0,
    shimmer: f.shimmer ? s.shimmer : { ...s.shimmer, on: false },
  };
}

describe("EFFECT_IDS, EFFECTS_ENABLED and DEFAULT_SETTINGS", () => {
  it("lists the five effects in the specified order", () => {
    // **Validates: Requirements 4.1**
    expect([...EFFECT_IDS]).toEqual(["dream", "abstraction", "negative", "kaleidoscope", "shimmer"]);
  });

  it("EFFECTS_ENABLED has one boolean per id, all true", () => {
    // **Validates: Requirements 4.1**
    expect(Object.keys(EFFECTS_ENABLED).sort()).toEqual([...EFFECT_IDS].sort());
    for (const id of EFFECT_IDS) expect(EFFECTS_ENABLED[id]).toBe(true);
  });

  it("DEFAULT_SETTINGS: neutral, shimmer off, amplitude 0.5, 0.5 Hz, extra isometry 0", () => {
    // **Validates: Requirements 6.6, 5.3**
    expect(DEFAULT_SETTINGS.lambda).toBe(0);
    expect(DEFAULT_SETTINGS.negative).toBe(0);
    expect(DEFAULT_SETTINGS.kaleidoscope).toBe(0);
    expect(DEFAULT_SETTINGS.shimmer.on).toBe(false);
    expect(DEFAULT_SETTINGS.shimmer.amplitude).toBe(0.5);
    expect(DEFAULT_SETTINGS.shimmer.hz).toBe(0.5);
  });

  it("the kaleidoscope control defaults to isometry 4 (flip horizontal) when switched on", () => {
    // **Validates: Requirements 5.3**
    const k = controlsFor().find((c) => c.id === "kaleidoscope");
    expect(k).toBeDefined();
    expect(k!.default).toBe(4);
    expect(k!.min).toBe(0);
    expect(k!.max).toBe(7);
  });
});

describe("composeSO", () => {
  const sMax = SMAX;

  // Feature: effects, Property 4: composed s/o are bounded, mean-preserving, neutral at rest, deterministic
  it("Property 4: finite, |s''| <= sMax, mean preserved within 1e-3", () => {
    // **Validates: Requirements 3.5, 3.6**
    fc.assert(
      fc.property(dimArb, dimArb, seedArb, settingsArb, timeArb, (w, h, seed, settings, time) => {
        const ts = realTs(w, h, seed);
        const means = meansFor(ts.length, seed);
        const out = composeSO(ts, means, settings, time, sMax);
        expect(out).toBeInstanceOf(Float32Array);
        expect(out.length).toBe(2 * ts.length);
        ts.forEach((t, i) => {
          const s2 = out[2 * i]!;
          const o2 = out[2 * i + 1]!;
          expect(Number.isFinite(s2) && Number.isFinite(o2)).toBe(true);
          expect(Math.abs(s2)).toBeLessThanOrEqual(sMax + 1e-6);
          const mu = means[i]!;
          expect(Math.abs(s2 * mu + o2 - (t.s * mu + t.o))).toBeLessThanOrEqual(1e-3);
        });
      }),
      { numRuns: 50 },
    );
  });

  it("Property 4: neutral settings return the input s and o in f32; equal calls return equal arrays", () => {
    // **Validates: Requirements 3.7**
    fc.assert(
      fc.property(dimArb, dimArb, seedArb, timeArb, (w, h, seed, time) => {
        const ts = realTs(w, h, seed);
        const means = meansFor(ts.length, seed);
        const out = composeSO(ts, means, NEUTRAL, time, sMax);
        ts.forEach((t, i) => {
          expect(out[2 * i]).toBe(Math.fround(t.s));
          expect(out[2 * i + 1]).toBe(Math.fround(t.o));
        });
        const again = composeSO(ts, means, NEUTRAL, time, sMax);
        expect(Array.from(again)).toEqual(Array.from(out));
      }),
      { numRuns: 30 },
    );
  });

  it("Property 4: determinism for arbitrary settings", () => {
    // **Validates: Requirements 3.7**
    fc.assert(
      fc.property(dimArb, seedArb, settingsArb, timeArb, (w, seed, settings, time) => {
        const ts = realTs(w, w, seed);
        const means = meansFor(ts.length, seed);
        const a = composeSO(ts, means, settings, time, sMax);
        const b = composeSO(ts, means, settings, time, sMax);
        expect(Array.from(a)).toEqual(Array.from(b));
      }),
      { numRuns: 30 },
    );
  });

  // Feature: effects, Property 5: composed transforms are still a contraction
  it("Property 5: one decodeRealFrom iteration on composed transforms contracts by sMax", () => {
    // **Validates: Requirements 3.8**
    fc.assert(
      fc.property(
        fc.constantFrom(16, 32),
        seedArb,
        settingsArb,
        timeArb,
        fc.constantFrom(1, 2),
        (w, seed, settings, time, k) => {
          const ts = realTs(w, w, seed);
          const means = meansFor(ts.length, seed);
          const so = composeSO(ts, means, settings, time, sMax);
          const composed = ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]! }));
          const f = randomPlane(w * k, w * k, seed + 1);
          const g = randomPlane(w * k, w * k, seed + 2);
          const wf = decodeRealFrom(f, composed, k, 1);
          const wg = decodeRealFrom(g, composed, k, 1);
          expect(maxAbsDiff(wf.data, wg.data)).toBeLessThanOrEqual(sMax * maxAbsDiff(f.data, g.data) + 1e-3);
        },
      ),
      { numRuns: 25 },
    );
  });

  // Feature: effects, Property 6: a disabled effect behaves as its neutral setting
  it("Property 6: disabled effects equal neutral settings for composeSO", () => {
    // **Validates: Requirements 4.2**
    fc.assert(
      fc.property(dimArb, seedArb, settingsArb, flagsArb, timeArb, (w, seed, settings, flags, time) => {
        const ts = realTs(w, w, seed);
        const means = meansFor(ts.length, seed);
        const withFlags = composeSO(ts, means, settings, time, sMax, flags);
        const neutral = composeSO(ts, means, neutralised(settings, flags), time, sMax, EFFECTS_ENABLED);
        expect(Array.from(withFlags)).toEqual(Array.from(neutral));
      }),
      { numRuns: 50 },
    );
  });

  // Feature: effects, Property 10: shimmer off means time does not matter
  it("Property 10: with shimmer off, two times give the same array", () => {
    // **Validates: Requirements 6.5**
    fc.assert(
      fc.property(dimArb, seedArb, settingsArb, timeArb, timeArb, (w, seed, settings, t1, t2) => {
        const ts = realTs(w, w, seed);
        const means = meansFor(ts.length, seed);
        const off = { ...settings, shimmer: { ...settings.shimmer, on: false } };
        const a = composeSO(ts, means, off, t1, sMax);
        const b = composeSO(ts, means, off, t2, sMax);
        expect(Array.from(a)).toEqual(Array.from(b));
      }),
      { numRuns: 40 },
    );
  });

  it("shimmer on changes s over time for at least one block (sanity for Property 10)", () => {
    const ts = realTs(32, 32, 5);
    const means = meansFor(ts.length, 5);
    const on: EffectSettings = { ...NEUTRAL, shimmer: { on: true, amplitude: 0.5, hz: 0.5, seed: 1 } };
    const a = composeSO(ts, means, on, 0, SMAX);
    const b = composeSO(ts, means, on, 0.5, SMAX);
    expect(maxAbsDiff(a, b)).toBeGreaterThan(1e-4);
  });

  it("chained retargets equal the single retarget from the original (o, s)", () => {
    // **Validates: Requirements 3.5**
    const ts = realTs(32, 32, 11);
    const means = meansFor(ts.length, 11);
    const settings: EffectSettings = {
      lambda: 0.6,
      negative: 0.3,
      kaleidoscope: 0,
      shimmer: { on: true, amplitude: 0.4, hz: 0.5, seed: 7 },
    };
    const time = 1.3;
    const out = composeSO(ts, means, settings, time, SMAX);
    ts.forEach((t, i) => {
      const mu = means[i]!;
      const s0 = Math.min(SMAX, Math.max(-SMAX, t.s));
      const s1 = contrastScale(s0, settings.lambda, SMAX);
      const o1 = retargetOffset(t.o, s0, s1, mu);
      const s2 = negativeScale(s1, settings.negative);
      const o2 = retargetOffset(o1, s1, s2, mu);
      const shim = shimmerScale(i, time, settings.shimmer.amplitude, settings.shimmer.hz, settings.shimmer.seed);
      const s3 = Math.min(SMAX, Math.max(-SMAX, s2 * shim));
      const o3 = retargetOffset(o2, s2, s3, mu);
      expect(out[2 * i]).toBeCloseTo(s3, 5);
      expect(out[2 * i + 1]).toBeCloseTo(o3, 3);
    });
  });

  it("throws RangeError when means length differs from transforms", () => {
    // **Validates: Requirements 3.9**
    const ts = realTs(16, 16, 1);
    expect(() => composeSO(ts, new Float32Array(ts.length + 1), NEUTRAL, 0, SMAX)).toThrow(RangeError);
    expect(() => composeSO(ts, new Float32Array(Math.max(0, ts.length - 1)), NEUTRAL, 0, SMAX)).toThrow(
      RangeError,
    );
  });

  it("throws RangeError for invalid settings", () => {
    // **Validates: Requirements 3.9**
    const ts = realTs(16, 16, 1);
    const means = meansFor(ts.length, 1);
    const bad: EffectSettings[] = [
      { ...NEUTRAL, lambda: 1.01 },
      { ...NEUTRAL, lambda: -1.01 },
      { ...NEUTRAL, lambda: Number.NaN },
      { ...NEUTRAL, negative: -0.01 },
      { ...NEUTRAL, negative: 1.01 },
      { ...NEUTRAL, kaleidoscope: 8 as Isometry },
    ];
    for (const s of bad) expect(() => composeSO(ts, means, s, 0, SMAX)).toThrow(RangeError);
  });
});

describe("composeIsos", () => {
  /** Core-side equivalent of the checks of gpu validateTransforms that concern geometry and iso. */
  function geometryValid(w: number, h: number, ts: readonly RealTransform[]): boolean {
    return ts.every(
      (t) =>
        Number.isInteger(t.size) &&
        t.size >= 1 &&
        t.rx >= 0 &&
        t.ry >= 0 &&
        t.rx + t.size <= w &&
        t.ry + t.size <= h &&
        t.dx >= 0 &&
        t.dy >= 0 &&
        t.dx + 2 * t.size <= w &&
        t.dy + 2 * t.size <= h &&
        Number.isInteger(t.iso) &&
        t.iso >= 0 &&
        t.iso <= 7 &&
        Number.isFinite(t.s) &&
        Number.isFinite(t.o) &&
        Math.abs(t.s) <= 1,
    );
  }

  // Feature: effects, Property 8: kaleidoscope isos are valid and e = 0 is the identity
  it("Property 8: isos equal compose(e, iso), rebuilt transforms are valid, other fields unchanged", () => {
    // **Validates: Requirements 5.3, 5.4**
    fc.assert(
      fc.property(dimArb, dimArb, seedArb, isoArb, (w, h, seed, e) => {
        const ts = realTs(w, h, seed);
        const settings: EffectSettings = { ...NEUTRAL, kaleidoscope: e };
        const isos = composeIsos(ts, settings);
        expect(isos).toBeInstanceOf(Uint8Array);
        expect(isos.length).toBe(ts.length);
        const rebuilt = ts.map((t, i) => ({ ...t, iso: isos[i] as Isometry }));
        ts.forEach((t, i) => {
          expect(isos[i]).toBe(compose(e, t.iso));
          const { iso: _a, ...restOld } = t;
          const { iso: _b, ...restNew } = rebuilt[i]!;
          expect(restNew).toEqual(restOld);
        });
        expect(geometryValid(w, h, rebuilt)).toBe(true);
      }),
      { numRuns: 50 },
    );
  });

  it("Property 8: e = 0 returns the original isos", () => {
    // **Validates: Requirements 5.3**
    fc.assert(
      fc.property(dimArb, seedArb, (w, seed) => {
        const ts = realTs(w, w, seed);
        const isos = composeIsos(ts, NEUTRAL);
        expect(Array.from(isos)).toEqual(ts.map((t) => t.iso));
      }),
      { numRuns: 30 },
    );
  });

  // Feature: effects, Property 6 (isometry part)
  it("Property 6: disabled effects equal neutral settings for composeIsos", () => {
    // **Validates: Requirements 4.2**
    fc.assert(
      fc.property(dimArb, seedArb, settingsArb, flagsArb, (w, seed, settings, flags) => {
        const ts = realTs(w, w, seed);
        const withFlags = composeIsos(ts, settings, flags);
        const neutral = composeIsos(ts, neutralised(settings, flags), EFFECTS_ENABLED);
        expect(Array.from(withFlags)).toEqual(Array.from(neutral));
      }),
      { numRuns: 50 },
    );
  });

  it("a disabled kaleidoscope leaves the isos unchanged", () => {
    const ts = realTs(32, 32, 3);
    const flags = { ...EFFECTS_ENABLED, kaleidoscope: false };
    const isos = composeIsos(ts, { ...NEUTRAL, kaleidoscope: 5 }, flags);
    expect(Array.from(isos)).toEqual(ts.map((t) => t.iso));
  });
});

describe("dreamRange and controlsFor", () => {
  it("dreamRange is [-1, 1] with everything enabled", () => {
    // **Validates: Requirements 4.3**
    expect([...dreamRange()]).toEqual([-1, 1]);
    expect([...dreamRange(EFFECTS_ENABLED)]).toEqual([-1, 1]);
  });

  it("dreamRange with abstraction disabled is [0, 1]", () => {
    // **Validates: Requirements 4.3**
    expect([...dreamRange({ ...EFFECTS_ENABLED, abstraction: false })]).toEqual([0, 1]);
  });

  it("controlsFor over all 32 flag subsets omits exactly the disabled ids", () => {
    // **Validates: Requirements 4.4**
    for (let mask = 0; mask < 32; mask++) {
      const flags = Object.fromEntries(EFFECT_IDS.map((id, b) => [id, (mask & (1 << b)) !== 0])) as Record<
        EffectId,
        boolean
      >;
      const ids = controlsFor(flags).map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual(EFFECT_IDS.filter((id) => flags[id]).sort());
    }
  });

  it("controls carry a label, a range containing the default, and a positive step", () => {
    // **Validates: Requirements 4.4**
    for (const c of controlsFor()) {
      expect(c.label.length).toBeGreaterThan(0);
      expect(c.min).toBeLessThan(c.max);
      expect(c.step).toBeGreaterThan(0);
      expect(c.default).toBeGreaterThanOrEqual(c.min);
      expect(c.default).toBeLessThanOrEqual(c.max);
    }
  });

  it("the dream control's range follows dreamRange", () => {
    // **Validates: Requirements 4.3**
    const flags = { ...EFFECTS_ENABLED, abstraction: false };
    const dream = controlsFor(flags).find((c) => c.id === "dream");
    expect(dream).toBeDefined();
    expect([dream!.min, dream!.max]).toEqual([...dreamRange(flags)]);
  });
});

// ---------------------------------------------------------------------------
// product-ui task 2b.1 (R4b.1, R4b.2; design D11): the kaleidoscope amount.
// ---------------------------------------------------------------------------

describe("composeIsos with a kaleidoscope amount", () => {
  const encArb = fc.record({
    w: fc.constantFrom(16, 32, 48),
    h: fc.constantFrom(16, 32),
    seed: fc.integer({ min: 0, max: 0x7fffffff }),
  });
  const switched = (ts: readonly RealTransform[], isos: Uint8Array, e: Isometry): Set<number> => {
    const out = new Set<number>();
    ts.forEach((t, i) => {
      if (isos[i] === compose(e, t.iso) && isos[i] !== t.iso) out.add(i);
    });
    return out;
  };

  // Feature: product-ui, Property 7: kaleidoscope amount spreads monotonically
  // **Validates: Requirements 4b.1, 4b.2**
  it("[P] Property 7: nested sets of floor(alpha * N) blocks; 0 keeps the encoding; 1 and omitted switch all", () => {
    fc.assert(
      fc.property(
        encArb,
        fc.integer({ min: 1, max: 7 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ w, h, seed }, e, a, b) => {
          const ts = toRealTransforms(syntheticEncoding(w, h, seed, { forceMixed: true }));
          const N = ts.length;
          const lo = Math.min(a, b);
          const hi = Math.max(a, b);
          const base = { ...DEFAULT_SETTINGS, kaleidoscope: e as Isometry };
          const isosLo = composeIsos(ts, { ...base, kaleidoscopeAmount: lo });
          // Each block is either its encoded iso or compose(e, iso).
          ts.forEach((t, i) => expect([t.iso, compose(e as Isometry, t.iso)]).toContain(isosLo[i]));
          // Exact set and count: with identity isos and rot180 (e = 2), "switched" means iso 2.
          const flat = ts.map((t) => ({ ...t, iso: 0 as Isometry }));
          const rot = { ...DEFAULT_SETTINGS, kaleidoscope: 2 as Isometry };
          const L = switched(flat, composeIsos(flat, { ...rot, kaleidoscopeAmount: lo }), 2);
          const H = switched(flat, composeIsos(flat, { ...rot, kaleidoscopeAmount: hi }), 2);
          // floor(alpha * N), with a 1e-9 guard so (N - 1) / N * N counts N - 1 despite rounding
          expect(L.size).toBe(Math.floor(lo * N + 1e-9));
          expect(H.size).toBe(Math.floor(hi * N + 1e-9));
          for (const i of L) expect(H.has(i)).toBe(true);
          // The switched set does not depend on which symmetry is chosen.
          ts.forEach((t, i) => {
            if (L.has(i)) expect(isosLo[i]).toBe(compose(e as Isometry, t.iso));
            else expect(isosLo[i]).toBe(t.iso);
          });
          expect(Array.from(composeIsos(ts, { ...base, kaleidoscopeAmount: 0 }))).toEqual(ts.map((t) => t.iso));
          const all = Array.from(composeIsos(ts, { ...base, kaleidoscopeAmount: 1 }));
          expect(all).toEqual(ts.map((t) => compose(e as Isometry, t.iso)));
          expect(Array.from(composeIsos(ts, base))).toEqual(all); // omitted amount = 1
          expect(Array.from(composeIsos(ts, { ...base, kaleidoscopeAmount: lo }))).toEqual(Array.from(isosLo)); // deterministic
        },
      ),
      { numRuns: 100 },
    );
  });

  it("boundary values of alpha: 0, one block, N - 1 blocks, 1", () => {
    const ts = toRealTransforms(syntheticEncoding(48, 32, 9, { forceMixed: true })).map((t) => ({ ...t, iso: 0 as Isometry }));
    const N = ts.length;
    for (const [alpha, want] of [[0, 0], [1 / N, 1], [(N - 1) / N, N - 1], [1, N]] as const) {
      const isos = composeIsos(ts, { ...DEFAULT_SETTINGS, kaleidoscope: 2, kaleidoscopeAmount: alpha });
      expect(Array.from(isos).filter((v) => v === 2).length, `alpha ${alpha}`).toBe(want);
    }
  });

  it("rejects an amount outside [0, 1]", () => {
    const ts = toRealTransforms(syntheticEncoding(16, 16, 1));
    expect(() => composeIsos(ts, { ...DEFAULT_SETTINGS, kaleidoscope: 4, kaleidoscopeAmount: 1.01 })).toThrow(RangeError);
    expect(() => composeIsos(ts, { ...DEFAULT_SETTINGS, kaleidoscope: 4, kaleidoscopeAmount: -0.01 })).toThrow(RangeError);
    expect(() => composeIsos(ts, { ...DEFAULT_SETTINGS, kaleidoscope: 4, kaleidoscopeAmount: Number.NaN })).toThrow(RangeError);
  });
});
