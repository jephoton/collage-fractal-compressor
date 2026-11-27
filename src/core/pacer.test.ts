import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  FRAME_BUDGET_MS,
  M_MAX,
  M_MIN,
  SETTLE_FRAMES,
  chooseIterations,
  schedulerNext,
  type SchedulerState,
} from "./pacer";

const IDLE: SchedulerState = { dirty: false, settleLeft: 0 };

describe("pacer constants", () => {
  it("has the designed values", () => {
    expect(FRAME_BUDGET_MS).toBeCloseTo(1000 / 60, 10);
    expect(SETTLE_FRAMES).toBe(8);
    expect(M_MAX).toBe(8);
    expect(M_MIN).toBe(1);
  });
});

describe("schedulerNext (examples)", () => {
  it("an idle tick does no work", () => {
    const r = schedulerNext(IDLE, "tick");
    expect(r.doWork).toBe(false);
    expect(r.state).toEqual(IDLE);
  });

  it("an input event alone does no work and marks dirty", () => {
    const r = schedulerNext(IDLE, "input");
    expect(r.doWork).toBe(false);
    expect(r.state.dirty).toBe(true);
  });

  it("one input gives 1 + SETTLE_FRAMES work ticks, then idle", () => {
    let s = schedulerNext(IDLE, "input").state;
    const work: boolean[] = [];
    for (let i = 0; i < SETTLE_FRAMES + 4; i++) {
      const r = schedulerNext(s, "tick");
      work.push(r.doWork);
      s = r.state;
    }
    expect(work.filter(Boolean).length).toBe(1 + SETTLE_FRAMES);
    expect(work.slice(0, 1 + SETTLE_FRAMES).every(Boolean)).toBe(true);
    expect(work.slice(1 + SETTLE_FRAMES).some(Boolean)).toBe(false);
  });
});

describe("chooseIterations (examples and errors)", () => {
  const base = { lastStepMs: 1, lastIterations: 1, budgetMs: FRAME_BUDGET_MS, mMin: M_MIN, mMax: M_MAX };

  it("returns mMax for a cheap step", () => {
    expect(chooseIterations({ ...base, lastStepMs: 0.1 })).toBe(M_MAX);
  });

  it("returns mMin for a very slow step", () => {
    expect(chooseIterations({ ...base, lastStepMs: 100 })).toBe(M_MIN);
  });

  it("uses floor(half budget / ms per iteration)", () => {
    // 8 iterations took 16 ms: 2 ms each; half budget 8 ms -> 4
    expect(chooseIterations({ ...base, lastStepMs: 16, lastIterations: 8, budgetMs: 16 })).toBe(4);
  });

  it.each([
    ["lastStepMs", 0],
    ["lastStepMs", -1],
    ["lastIterations", 0],
    ["lastIterations", -2],
    ["budgetMs", 0],
    ["budgetMs", -5],
  ] as const)("throws RangeError for %s = %d", (key, v) => {
    expect(() => chooseIterations({ ...base, [key]: v })).toThrow(RangeError);
  });
});

/**
 * Property 20: The scheduler coalesces input and settles
 * **Validates: Requirements 12.1, 12.3**
 */
describe("Property 20: scheduler coalesces input and settles", () => {
  const events = fc.array(fc.constantFrom("input" as const, "tick" as const), { maxLength: 80 });

  it("matches a reference model: work only if input since last work or settle left; at most one per tick", () => {
    fc.assert(
      fc.property(events, (evs) => {
        let s = IDLE;
        let pendingInput = false;
        let settle = 0;
        for (const e of evs) {
          const r = schedulerNext(s, e);
          if (e === "input") {
            expect(r.doWork).toBe(false);
            pendingInput = true;
          } else if (pendingInput) {
            expect(r.doWork).toBe(true);
            pendingInput = false;
            settle = SETTLE_FRAMES;
          } else if (settle > 0) {
            expect(r.doWork).toBe(true);
            settle--;
          } else {
            expect(r.doWork).toBe(false);
          }
          s = r.state;
        }
      }),
    );
  });

  it("after the last input, exactly 1 + SETTLE_FRAMES work ticks follow, then idle", () => {
    fc.assert(
      fc.property(events, fc.integer({ min: 1, max: 4 }), (prefix, extra) => {
        let s = IDLE;
        for (const e of prefix) s = schedulerNext(s, e).state;
        s = schedulerNext(s, "input").state;
        const work: boolean[] = [];
        for (let i = 0; i < SETTLE_FRAMES + 1 + extra; i++) {
          const r = schedulerNext(s, "tick");
          work.push(r.doWork);
          s = r.state;
        }
        expect(work.slice(0, SETTLE_FRAMES + 1).every(Boolean)).toBe(true);
        expect(work.slice(SETTLE_FRAMES + 1).some(Boolean)).toBe(false);
      }),
    );
  });

  it("repeated input between ticks coalesces into one work tick", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), (n) => {
        let s = IDLE;
        for (let i = 0; i < n; i++) s = schedulerNext(s, "input").state;
        const first = schedulerNext(s, "tick");
        expect(first.doWork).toBe(true);
        let count = 1;
        s = first.state;
        for (let i = 0; i < SETTLE_FRAMES + 3; i++) {
          const r = schedulerNext(s, "tick");
          if (r.doWork) count++;
          s = r.state;
        }
        expect(count).toBe(1 + SETTLE_FRAMES);
      }),
    );
  });
});

/**
 * Property 21: The iteration count adapts to the measured cost
 * **Validates: Requirements 12.2**
 */
describe("Property 21: iteration count adapts to measured cost", () => {
  const bounds = fc
    .tuple(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 0, max: 12 }))
    .map(([mMin, d]) => ({ mMin, mMax: mMin + d }));
  const pos = (max: number) => fc.double({ min: 1e-3, max, noNaN: true });

  it("returns an integer within [mMin, mMax]", () => {
    fc.assert(
      fc.property(pos(1000), fc.integer({ min: 1, max: 64 }), pos(100), bounds, (ms, it_, budget, b) => {
        const m = chooseIterations({ lastStepMs: ms, lastIterations: it_, budgetMs: budget, ...b });
        expect(Number.isInteger(m)).toBe(true);
        expect(m).toBeGreaterThanOrEqual(b.mMin);
        expect(m).toBeLessThanOrEqual(b.mMax);
      }),
    );
  });

  it("is non-increasing in the measured time per iteration", () => {
    fc.assert(
      fc.property(pos(1000), pos(1000), fc.integer({ min: 1, max: 64 }), pos(100), bounds, (a, c, it_, budget, b) => {
        const [lo, hi] = a <= c ? [a, c] : [c, a];
        const mLo = chooseIterations({ lastStepMs: lo, lastIterations: it_, budgetMs: budget, ...b });
        const mHi = chooseIterations({ lastStepMs: hi, lastIterations: it_, budgetMs: budget, ...b });
        expect(mHi).toBeLessThanOrEqual(mLo);
      }),
    );
  });

  it("returns mMax when mMax iterations fit in half the budget", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 64 }),
        pos(100),
        bounds,
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        (it_, budget, b, frac) => {
          // per-iteration ms strictly below (budget / 2) / mMax
          const perIter = (budget / 2 / b.mMax) * frac;
          const m = chooseIterations({ lastStepMs: perIter * it_, lastIterations: it_, budgetMs: budget, ...b });
          expect(m).toBe(b.mMax);
        },
      ),
    );
  });
});
