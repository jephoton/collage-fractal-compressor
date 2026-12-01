import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { ANIMATION_HZ_MAX, ANIMATION_HZ_MIN, ANIMATION_PHASES, NO_ANIMATION, animateSettings, needsFrames, shimmerTime, syncPhases, type AnimationSpec } from "./animate";
import { composeIsos, composeSO, DEFAULT_SETTINGS, type EffectSettings } from "./effects";
import { SHIMMER_GAIN, blockPhase, shimmerScale } from "./shimmer";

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

const phaseArb = fc.double({ min: 0, max: 2 * Math.PI, noNaN: true });
const animArb: fc.Arbitrary<AnimationSpec> = fc.record(
  {
    dream: fc.boolean(),
    negative: fc.boolean(),
    kaleidoscope: fc.boolean(),
    shimmer: fc.boolean(),
    hz: fc.double({ min: ANIMATION_HZ_MIN, max: ANIMATION_HZ_MAX, noNaN: true }),
    phases: fc.record({ dream: phaseArb, negative: phaseArb, kaleidoscope: phaseArb, shimmer: phaseArb }, { requiredKeys: [] }),
  },
  { requiredKeys: ["dream", "negative", "kaleidoscope", "hz"] },
);
const phaseOf = (a: AnimationSpec, k: keyof typeof ANIMATION_PHASES) => a.phases?.[k] ?? ANIMATION_PHASES[k];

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
          [a.dream, s.lambda, r.lambda, phaseOf(a, "dream")],
          [a.negative, s.negative, r.negative, phaseOf(a, "negative")],
          [a.kaleidoscope, amount, r.kaleidoscopeAmount ?? 1, phaseOf(a, "kaleidoscope")],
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
        // An animated shimmer's strength follows the wave inside [0, v] and the per-block sine is
        // stilled (hz 0); otherwise its settings are the user's.
        if (a.shimmer === true) {
          expect(r.shimmer.amplitude).toBeCloseTo(wave(s.shimmer.amplitude, a.hz, t, phaseOf(a, "shimmer")), 9);
          expect(r.shimmer.amplitude).toBeLessThanOrEqual(s.shimmer.amplitude + 1e-12);
          expect(r.shimmer).toEqual({ ...s.shimmer, amplitude: r.shimmer.amplitude, hz: 0 });
        } else expect(r.shimmer).toEqual(s.shimmer);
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
        // Shimmer moves when it is on, unless its Animate flag is explicitly off (author, 2026-11-27).
        const moving = (s.shimmer.on && a.shimmer !== false) || a.dream || a.negative || a.kaleidoscope;
        expect(needsFrames(s, a, reduced)).toBe(!reduced && moving);
      }),
      { numRuns: 300 },
    );
  });
});

// Author, 2026-11-27: shimmer animates like the other effects, and every animated effect has a
// phase (b) that a Sync button can set equal (c).
describe("shimmerTime and phases", () => {
  it("[P] shimmer's clock: the effects clock when unset, frozen at 0 when its Animate is off or on", () => {
    fc.assert(
      fc.property(animArb, fc.double({ min: 0, max: 1000, noNaN: true }), (a, t) => {
        const got = shimmerTime(a, t);
        if (a.shimmer === undefined) expect(got).toBe(t);
        else expect(got).toBe(0);
      }),
      { numRuns: 300 },
    );
  });

  it("an animated shimmer keeps the per-block pattern still: every block's scale moves in proportion to the strength", () => {
    const a: AnimationSpec = { ...NO_ANIMATION, shimmer: true, hz: 0.25 };
    const s: EffectSettings = { ...DEFAULT_SETTINGS, shimmer: { on: true, amplitude: 0.8, hz: 0.5, seed: 3 } };
    const at = (t: number) => animateSettings(s, a, t).shimmer;
    // (1 − cos)/2 is 0 at t = 0 and 1 at t = 2 s (half a period at 0.25 Hz).
    expect(at(0).amplitude).toBeCloseTo(0, 12);
    expect(at(2).amplitude).toBeCloseTo(0.8, 12);
    for (const i of [0, 1, 7, 42]) {
      const scale = (t: number) => shimmerScale(i, shimmerTime(a, t), at(t).amplitude, at(t).hz, at(t).seed);
      expect(scale(0)).toBeCloseTo(1, 12);
      expect(scale(2)).toBeCloseTo(Math.max(0, 1 + SHIMMER_GAIN * 0.8 * Math.sin(blockPhase(i, 3))), 12);
      expect(scale(1)).toBeCloseTo(Math.max(0, 1 + SHIMMER_GAIN * 0.4 * Math.sin(blockPhase(i, 3))), 12);
    }
  });

  it("[P] equal phases put two effects in step: the same peak gives the same value at every time", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1, noNaN: true }), phaseArb, fc.double({ min: 0, max: 100, noNaN: true }), (v, phi, t) => {
        const s = { ...DEFAULT_SETTINGS, lambda: v, negative: v, kaleidoscopeAmount: v };
        const a: AnimationSpec = { ...NO_ANIMATION, dream: true, negative: true, kaleidoscope: true, hz: 0.1, phases: syncPhases(phi) };
        const r = animateSettings(s, a, t);
        expect(r.negative).toBeCloseTo(r.lambda, 12);
        expect(r.kaleidoscopeAmount ?? 1).toBeCloseTo(r.lambda, 12);
      }),
      { numRuns: 200 },
    );
    expect(syncPhases(1)).toEqual({ dream: 1, negative: 1, kaleidoscope: 1, shimmer: 1 });
  });

  it("without phases the default offsets stay a third of a cycle apart, and shimmer starts at 0", () => {
    expect(ANIMATION_PHASES.shimmer).toBe(0);
  });
});
