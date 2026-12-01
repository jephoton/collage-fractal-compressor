import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  SHIMMER_GAIN,
  SHIMMER_MAX_HZ,
  blockPhase,
  shimmerScale,
  advanceClock,
  needsAnimation,
} from "./shimmer";

// Spec: .kiro/specs/effects (tasks 3.1; design Properties 9, 11, 12).
// These tests are written before shimmer.ts exists (TDD); they must fail until task 3.2.

const TWO_PI = 2 * Math.PI;

const indexArb = fc.integer({ min: 0, max: 100_000 });
const seedArb = fc.integer({ min: 0, max: 0x7fffffff });
const timeArb = fc.double({ min: 0, max: 1000, noNaN: true });
const ampArb = fc.double({ min: -2, max: 3, noNaN: true });
const hzArb = fc.double({ min: 0, max: 10, noNaN: true });

/** Settings literal matching `EffectSettings` (effects.ts is not written yet). */
function settings(on: boolean) {
  return {
    lambda: 0,
    negative: 0,
    kaleidoscope: 0 as const,
    shimmer: { on, amplitude: 0.5, hz: 0.5, seed: 1 },
  };
}

describe("blockPhase", () => {
  it("is deterministic and lies in [0, 2π)", () => {
    fc.assert(
      fc.property(indexArb, seedArb, (i, seed) => {
        const p = blockPhase(i, seed);
        expect(p).toBe(blockPhase(i, seed));
        expect(p).toBeGreaterThanOrEqual(0);
        expect(p).toBeLessThan(TWO_PI);
      }),
    );
  });

  it("gives different phases for different seeds at some index", () => {
    let differs = false;
    for (let i = 0; i < 64; i++) {
      if (blockPhase(i, 1) !== blockPhase(i, 2)) differs = true;
    }
    expect(differs).toBe(true);
  });

  it("gives different phases for different indices under one seed", () => {
    const phases = new Set<number>();
    for (let i = 0; i < 64; i++) phases.add(blockPhase(i, 1));
    expect(phases.size).toBeGreaterThan(1);
  });
});

describe("shimmerScale", () => {
  it("SHIMMER_MAX_HZ is 1", () => {
    expect(SHIMMER_MAX_HZ).toBe(1);
  });

  // Property 9. **Validates: Requirements 6.1, 6.2, 6.3**
  it("[P9] lies in [max(0, 1 - G·a), 1 + G·a] with a clamped to [0, 1]", () => {
    fc.assert(
      fc.property(indexArb, timeArb, ampArb, hzArb, seedArb, (i, t, amp, hz, seed) => {
        const a = Math.min(1, Math.max(0, amp));
        const v = shimmerScale(i, t, amp, hz, seed);
        expect(v).toBeGreaterThanOrEqual(Math.max(0, 1 - SHIMMER_GAIN * a) - 1e-12);
        expect(v).toBeLessThanOrEqual(1 + SHIMMER_GAIN * a + 1e-12);
      }),
    );
  });

  it("[P9] equals 1 when the amplitude is 0", () => {
    fc.assert(
      fc.property(indexArb, timeArb, hzArb, seedArb, (i, t, hz, seed) => {
        expect(shimmerScale(i, t, 0, hz, seed)).toBe(1);
      }),
    );
  });

  it("[P9] is periodic with period 1/hz' where hz' = min(hz, SHIMMER_MAX_HZ)", () => {
    fc.assert(
      fc.property(
        indexArb,
        timeArb,
        ampArb,
        fc.double({ min: 0.01, max: 10, noNaN: true }),
        seedArb,
        (i, t, amp, hz, seed) => {
          const eff = Math.min(hz, SHIMMER_MAX_HZ);
          const period = 1 / eff;
          const a = shimmerScale(i, t, amp, hz, seed);
          const b = shimmerScale(i, t + period, amp, hz, seed);
          expect(Math.abs(a - b)).toBeLessThanOrEqual(1e-9);
        },
      ),
    );
  });

  it("[P9] a requested hz above the cap behaves exactly as the cap", () => {
    fc.assert(
      fc.property(
        indexArb,
        timeArb,
        ampArb,
        fc.double({ min: 1, max: 100, noNaN: true }),
        seedArb,
        (i, t, amp, hz, seed) => {
          expect(shimmerScale(i, t, amp, hz, seed)).toBe(
            shimmerScale(i, t, amp, SHIMMER_MAX_HZ, seed),
          );
        },
      ),
    );
  });

  it("hz above the cap: example, 5 Hz equals 1 Hz", () => {
    expect(shimmerScale(3, 0.37, 0.5, 5, 1)).toBe(shimmerScale(3, 0.37, 0.5, 1, 1));
  });

  it("at time 0 equals max(0, 1 + G·a·sin(blockPhase))", () => {
    const i = 7;
    const seed = 42;
    expect(shimmerScale(i, 0, 0.5, 0.5, seed)).toBeCloseTo(
      Math.max(0, 1 + SHIMMER_GAIN * 0.5 * Math.sin(blockPhase(i, seed))),
      12,
    );
  });
});

describe("advanceClock", () => {
  // Property 11. **Validates: Requirements 7.1, 7.2, 7.3, 7.4**
  it("[P11] under reduced motion with no user step the time never changes", () => {
    fc.assert(
      fc.property(
        timeArb,
        fc.array(fc.double({ min: 0, max: 1e6, noNaN: true }), { maxLength: 20 }),
        (t0, dts) => {
          let state = { timeSec: t0 };
          for (const dt of dts) {
            state = advanceClock(state, dt, { reducedMotion: true });
            expect(state.timeSec).toBe(t0);
          }
        },
      ),
    );
  });

  it("[P11] under reduced motion a user step advances by exactly that step", () => {
    fc.assert(
      fc.property(
        timeArb,
        fc.double({ min: 0, max: 1e6, noNaN: true }),
        fc.double({ min: 0, max: 10, noNaN: true }),
        (t0, dt, step) => {
          const next = advanceClock({ timeSec: t0 }, dt, {
            reducedMotion: true,
            userStepSec: step,
          });
          expect(next.timeSec).toBe(t0 + step);
        },
      ),
    );
  });

  it("[P11] without reduced motion each tick advances by min(dtMs, 100)/1000", () => {
    fc.assert(
      fc.property(
        timeArb,
        fc.array(fc.double({ min: 0, max: 1e6, noNaN: true }), { maxLength: 20 }),
        (t0, dts) => {
          let state = { timeSec: t0 };
          for (const dt of dts) {
            const before = state.timeSec;
            state = advanceClock(state, dt, { reducedMotion: false });
            expect(state.timeSec - before).toBeCloseTo(Math.min(dt, 100) / 1000, 9);
          }
        },
      ),
    );
  });

  it("dt boundary: 99, 100 and 101 ms (hidden tab clamp at 100 ms)", () => {
    const step = (dt: number) => advanceClock({ timeSec: 0 }, dt, { reducedMotion: false }).timeSec;
    expect(step(99)).toBeCloseTo(0.099, 12);
    expect(step(100)).toBeCloseTo(0.1, 12);
    expect(step(101)).toBeCloseTo(0.1, 12);
    expect(step(60_000)).toBeCloseTo(0.1, 12);
  });

  it("does not mutate the input state", () => {
    const state = { timeSec: 5 };
    advanceClock(state, 16, { reducedMotion: false });
    expect(state.timeSec).toBe(5);
  });
});

describe("needsAnimation", () => {
  // Property 12. **Validates: Requirements 7.5**
  it("[P12] is false when shimmer is off or reduced motion is set", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (on, reduced) => {
        if (!on || reduced) {
          expect(needsAnimation(settings(on), reduced)).toBe(false);
        }
      }),
    );
  });

  it("is true only for shimmer on without reduced motion", () => {
    expect(needsAnimation(settings(true), false)).toBe(true);
    expect(needsAnimation(settings(true), true)).toBe(false);
    expect(needsAnimation(settings(false), false)).toBe(false);
    expect(needsAnimation(settings(false), true)).toBe(false);
  });
});
