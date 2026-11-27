import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { ANIMATION_HZ_MAX, ANIMATION_HZ_MIN, ANIMATION_PHASES, NO_ANIMATION, animateSettings, needsFrames, type AnimationSpec } from "./animate";
import { composeIsos, composeSO, DEFAULT_SETTINGS, type EffectSettings } from "./effects";

// product-ui task 2b.1 (R4b.3 to R4b.7; design D11).

const settingsArb: fc.Arbitrary<EffectSettings> = fc.record({
  lambda: fc.double({ min: -1, max: 1, noNaN: true }),
  negative: fc.double({ min: 0, max: 1, noNaN: true }),
  kaleidoscope: fc.integer({ min: 0, max: 7 }).map((v) => v as EffectSettings["kaleidoscope"]),
  kaleidoscopeAmount: fc.double({ min: 0, max: 1, noNaN: true }),
  shimmer: fc.record({
    on: fc.boolean(),
    amplitude: fc.double({ min: 0, max: 1, noNaN: true }),
    hz: fc.double({ min: 0, max: 1, noNaN: true }),
    seed: fc.integer({ min: 0, max: 100 }),
  }),
});

const animArb: fc.Arbitrary<AnimationSpec> = fc.record({
  dream: fc.boolean(),
  negative: fc.boolean(),
  kaleidoscope: fc.boolean(),
  hz: fc.double({ min: ANIMATION_HZ_MIN, max: ANIMATION_HZ_MAX, noNaN: true }),
});

const wave = (v: number, hz: number, t: number, phi: number) => v * (1 - Math.cos(2 * Math.PI * hz * t + phi)) / 2;

describe("animateSettings", () => {
  // Feature: product-ui, Property 8: animation stays inside the user's values and is periodic
  // **Validates: Requirements 4b.3, 4b.4, 4b.6**
  it("[P] Property 8: valid, each animated value follows the wave inside [0, v], others unchanged, periodic", () => {
    fc.assert(
      fc.property(settingsArb, animArb, fc.double({ min: 0, max: 1000, noNaN: true }), (s, a, t) => {
        const r = animateSettings(s, a, t);
        expect(() => composeSO([], new Float32Array(0), r, t, 0.9)).not.toThrow();
        expect(() => composeIsos([], r)).not.toThrow();
        const amount = s.kaleidoscopeAmount ?? 1;
        const cases: Array<[boolean, number, number, number]> = [
          [a.dream, s.lambda, r.lambda, ANIMATION_PHASES.dream],
          [a.negative, s.negative, r.negative, ANIMATION_PHASES.negative],
          [a.kaleidoscope, amount, r.kaleidoscopeAmount ?? 1, ANIMATION_PHASES.kaleidoscope],
        ];
        for (const [on, v, got, phi] of cases) {
          if (!on) {
            expect(got).toBe(v);
            continue;
          }
          expect(got).toBeCloseTo(wave(v, a.hz, t, phi), 9);
          expect(Math.abs(got)).toBeLessThanOrEqual(Math.abs(v) + 1e-12);
          expect(got * v).toBeGreaterThanOrEqual(0); // same sign as the user's value (0 included)
        }
        expect(r.kaleidoscope).toBe(s.kaleidoscope);
        expect(r.shimmer).toEqual(s.shimmer);
        const later = animateSettings(s, a, t + 1 / a.hz);
        expect(later.lambda).toBeCloseTo(r.lambda, 6);
        expect(later.negative).toBeCloseTo(r.negative, 6);
        expect(later.kaleidoscopeAmount ?? 1).toBeCloseTo(r.kaleidoscopeAmount ?? 1, 6);
      }),
      { numRuns: 300 },
    );
  });

  it("with nothing animated returns the user's settings at every time", () => {
    fc.assert(
      fc.property(settingsArb, fc.double({ min: 0, max: 1000, noNaN: true }), (s, t) => {
        expect(animateSettings(s, NO_ANIMATION, t)).toEqual(s);
      }),
      { numRuns: 100 },
    );
  });

  it("clamps the speed to [0.02, 0.5] Hz: 0.01 behaves as 0.02 and 0.6 as 0.5", () => {
    const s = { ...DEFAULT_SETTINGS, lambda: 1 };
    const at = (hz: number, t: number) => animateSettings(s, { ...NO_ANIMATION, dream: true, hz }, t).lambda;
    expect(ANIMATION_HZ_MIN).toBe(0.02);
    expect(ANIMATION_HZ_MAX).toBe(0.5);
    expect(at(0.01, 7)).toBeCloseTo(at(0.02, 7), 12);
    expect(at(0.6, 0.3)).toBeCloseTo(at(0.5, 0.3), 12);
    expect(at(0.5, 0.3)).toBeCloseTo(wave(1, 0.5, 0.3, 0), 12);
  });

  it("dream peaks at the user's value half a period in; the phases differ by a third of a cycle", () => {
    const s = { ...DEFAULT_SETTINGS, lambda: 0.8 };
    expect(animateSettings(s, { ...NO_ANIMATION, dream: true, hz: 0.1 }, 5).lambda).toBeCloseTo(0.8, 12);
    expect(animateSettings(s, { ...NO_ANIMATION, dream: true, hz: 0.1 }, 0).lambda).toBeCloseTo(0, 12);
    expect(ANIMATION_PHASES.dream).toBe(0);
    expect(ANIMATION_PHASES.negative).toBeCloseTo((2 * Math.PI) / 3, 12);
    expect(ANIMATION_PHASES.kaleidoscope).toBeCloseTo((4 * Math.PI) / 3, 12);
  });

  it("throws RangeError for a non-finite time or speed", () => {
    expect(() => animateSettings(DEFAULT_SETTINGS, { ...NO_ANIMATION, hz: Number.NaN }, 0)).toThrow(RangeError);
    expect(() => animateSettings(DEFAULT_SETTINGS, NO_ANIMATION, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("needsFrames", () => {
  // Feature: product-ui, Property 9: animation needs frames only when something moves
  // **Validates: Requirements 4b.5, 4b.7**
  it("[P] Property 9: true exactly when reduced motion is off and shimmer is on or an effect is animated", () => {
    fc.assert(
      fc.property(settingsArb, animArb, fc.boolean(), (s, a, reduced) => {
        const moving = s.shimmer.on || a.dream || a.negative || a.kaleidoscope;
        expect(needsFrames(s, a, reduced)).toBe(!reduced && moving);
      }),
      { numRuns: 300 },
    );
  });
});
