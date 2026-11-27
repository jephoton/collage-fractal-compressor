import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { drain, drainYielding, mapYielding, mapYieldingSteps, type Steps } from "./hostloop";

// product-ui task 5.1 (R2.2; design D4): the encoders' host loop can give the browser a turn.

describe("mapYielding", () => {
  // Feature: product-ui, Property 6: yielding does not change the encoding
  // **Validates: Requirements 2.2**
  it("[P] Property 6: the results equal a plain map, in order, whatever the yield interval", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer(), { maxLength: 200 }), fc.option(fc.integer({ min: 0, max: 20 }), { nil: undefined }), async (xs, every) => {
        let t = 0;
        const clock = () => (t += 1); // 1 ms per call
        const got = await mapYielding(xs, (x, i) => x * 3 + i, every, clock, async () => {});
        expect(got).toEqual(xs.map((x, i) => x * 3 + i));
      }),
      { numRuns: 200 },
    );
  });

  it("yields at least once on a long workload, roughly every `every` ms, and never when off", async () => {
    let t = 0;
    const clock = () => (t += 1);
    let yields = 0;
    const yieldFn = async () => {
      yields++;
    };
    await mapYielding(Array.from({ length: 100 }), () => 0, 12, clock, yieldFn);
    expect(yields).toBeGreaterThanOrEqual(1);
    expect(yields).toBeLessThanOrEqual(100 / 6);
    yields = 0;
    await mapYielding(Array.from({ length: 100 }), () => 0, undefined, clock, yieldFn);
    expect(yields).toBe(0);
  });

  it("the default yield really gives the event loop a turn (a queued timer runs during the loop)", async () => {
    let timerRan = false;
    let ranBeforeEnd = false;
    setTimeout(() => {
      timerRan = true;
    }, 0);
    let t = 0;
    await mapYielding(Array.from({ length: 50 }), (_, i) => {
      if (i === 49) ranBeforeEnd = timerRan;
      return i;
    }, 1, () => (t += 5));
    expect(ranBeforeEnd).toBe(true);
  });
});

// Measured at task 10: one block's exact scan or one pool build can take 60 to 150 ms by itself, so
// the host work is written as step generators (`Steps`) that pause inside long scans as well.

/** A generator over `n` units that pauses after every `chunk` units and returns the sum of its inputs. */
function* summing(xs: readonly number[], chunk: number): Steps<number> {
  let s = 0;
  for (let i = 0; i < xs.length; i++) {
    s += xs[i]!;
    if ((i + 1) % chunk === 0) yield;
  }
  return s;
}

describe("drain, drainYielding and mapYieldingSteps", () => {
  // Feature: product-ui, Property 6: yielding does not change the encoding
  // **Validates: Requirements 2.2**
  it("[P] Property 6 (steps): drainYielding and mapYieldingSteps return what a plain drain returns", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(fc.integer({ min: -1000, max: 1000 }), { maxLength: 40 }), { maxLength: 30 }),
        fc.integer({ min: 1, max: 8 }),
        fc.option(fc.integer({ min: 0, max: 20 }), { nil: undefined }),
        async (lists, chunk, every) => {
          let t = 0;
          const clock = () => (t += 1);
          const plain = lists.map((xs) => drain(summing(xs, chunk)));
          expect(plain).toEqual(lists.map((xs) => xs.reduce((a, b) => a + b, 0)));
          for (const [i, xs] of lists.entries()) {
            expect(await drainYielding(summing(xs, chunk), every, clock, async () => {})).toBe(plain[i]);
          }
          expect(await mapYieldingSteps(lists, (xs) => summing(xs, chunk), every, clock, async () => {})).toEqual(plain);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("gives the browser a turn inside one long item, not only between items", async () => {
    let t = 0;
    const clock = () => (t += 1);
    let yields = 0;
    const one = Array.from({ length: 1000 }, () => 1);
    await mapYieldingSteps([one], (xs) => summing(xs, 10), 12, clock, async () => {
      yields++;
    });
    // 100 pause points at 1 ms each: about 100 / 12 turns, all inside the single item.
    expect(yields).toBeGreaterThanOrEqual(5);
    expect(yields).toBeLessThanOrEqual(100 / 6);
    yields = 0;
    await drainYielding(summing(one, 10), undefined, clock, async () => {
      yields++;
    });
    expect(yields).toBe(0);
  });
});
