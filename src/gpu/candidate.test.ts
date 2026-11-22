import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  better,
  emptyTopK,
  insertTopK,
  makeKey,
  mergeTopK,
  reduceHalvingTopK,
  topKSequential,
  reduceHalving,
  reduceRandomTree,
  reduceSequential,
  SENTINEL,
  type Candidate,
} from "./candidate";

/** Candidates with distinct keys; small error alphabet so ties are common. */
const candidateList = (maxLen: number) =>
  fc
    .uniqueArray(fc.integer({ min: 0, max: 5000 }), { minLength: 0, maxLength: maxLen })
    .chain((keys) =>
      fc
        .array(fc.oneof(fc.integer({ min: 0, max: 6 }), fc.double({ min: 0, max: 1e6, noNaN: true })), {
          minLength: keys.length,
          maxLength: keys.length,
        })
        .map((errs): Candidate[] => keys.map((key, i) => ({ key, err: errs[i]! }))),
    );

const cand = fc.record({
  err: fc.oneof(fc.integer({ min: 0, max: 4 }), fc.double({ min: 0, max: 1e3, noNaN: true })),
  key: fc.integer({ min: 0, max: 2 ** 20 }),
});

describe("Feature: gpu-encoder, Property 9: Candidate order is a strict total order with the lower-key tie-break", () => {
  // **Validates: Requirements 9.1**
  it("exactly one of better(x,y), better(y,x) holds for distinct keys", () => {
    fc.assert(
      fc.property(cand, cand, (x, y) => {
        fc.pre(x.key !== y.key);
        expect(better(x, y) !== better(y, x)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("is irreflexive and transitive", () => {
    fc.assert(
      fc.property(cand, cand, cand, (x, y, z) => {
        expect(better(x, x)).toBe(false);
        if (better(x, y) && better(y, z)) expect(better(x, z)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("equal errors are ordered by lower domain index, then lower iso", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e3, noNaN: true }),
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 0, max: 7 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 0, max: 7 }),
        (err, d1, i1, d2, i2) => {
          fc.pre(d1 !== d2 || i1 !== i2);
          const x = { err, key: makeKey(d1, i1) };
          const y = { err, key: makeKey(d2, i2) };
          const xFirst = d1 < d2 || (d1 === d2 && i1 < i2);
          expect(better(x, y)).toBe(xFirst);
          expect(better(y, x)).toBe(!xFirst);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("Feature: gpu-encoder, Property 10: Reduction shape does not change the winner", () => {
  // **Validates: Requirements 9.2, 9.3**
  it("halving over a padded power-of-two workgroup equals the sequential scan", () => {
    fc.assert(
      fc.property(candidateList(300), fc.constantFrom(1, 2, 8, 64, 256), (list, wg) => {
        expect(reduceHalving(list, wg)).toEqual(reduceSequential(list));
      }),
      { numRuns: 200 },
    );
  });

  it("a random binary-tree reduction equals the sequential scan", () => {
    fc.assert(
      fc.property(candidateList(200), fc.integer(), (list, seed) => {
        let state = seed >>> 0;
        const rand = () => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          return state / 2 ** 32;
        };
        expect(reduceRandomTree(list, rand)).toEqual(reduceSequential(list));
      }),
      { numRuns: 200 },
    );
  });

  it("shuffled input order does not change the winner", () => {
    fc.assert(
      fc.property(candidateList(100).chain((l) => fc.tuple(fc.constant(l), fc.shuffledSubarray(l, { minLength: l.length, maxLength: l.length }))), ([l, shuffled]) => {
        expect(reduceSequential(shuffled)).toEqual(reduceSequential(l));
      }),
      { numRuns: 100 },
    );
  });

  it("empty list gives the sentinel", () => {
    expect(reduceSequential([])).toBe(SENTINEL);
    expect(reduceHalving([], 8)).toBe(SENTINEL);
  });

  it("rejects a non power-of-two workgroup size", () => {
    expect(() => reduceHalving([], 6)).toThrow(RangeError);
  });
});

describe("Feature: gpu-encoder, Property 10 (extended): top-4 reduction equals the sequential top-4", () => {
  // **Validates: Requirements 9.2, 9.3**
  it("halving top-4 over a padded workgroup equals the sequential top-4", () => {
    fc.assert(
      fc.property(candidateList(300), fc.constantFrom(1, 2, 8, 64, 256), (list, wg) => {
        expect(reduceHalvingTopK(list, wg, 4)).toEqual(topKSequential(list, 4));
      }),
      { numRuns: 200 },
    );
  });

  it("the first slot of the top-4 is the single winner", () => {
    fc.assert(
      fc.property(candidateList(200), fc.constantFrom(8, 256), (list, wg) => {
        expect(reduceHalvingTopK(list, wg, 4)[0]).toEqual(reduceSequential(list));
      }),
      { numRuns: 100 },
    );
  });

  it("insertTopK drops a candidate that is not better than the 4th and keeps the list sorted", () => {
    fc.assert(
      fc.property(candidateList(40), (list) => {
        const top = emptyTopK(4);
        for (const c of list) insertTopK(top, c, 4);
        for (let i = 1; i < 4; i++) expect(better(top[i]!, top[i - 1]!)).toBe(false);
        expect(top).toEqual(topKSequential(list, 4));
      }),
      { numRuns: 100 },
    );
  });
});

describe("Feature: gpu-encoder, Property 16: merging two sorted top-4 lists", () => {
  // **Validates: Requirements 9.5**
  it("equals the first 4 of the sorted union (distinct keys, sentinel padded)", () => {
    fc.assert(
      fc.property(
        candidateList(12).chain((all) =>
          fc.tuple(fc.constant(all), fc.integer({ min: 0, max: all.length }), fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 4 })),
        ),
        ([all, cut, lenX, lenY]) => {
          // Split into two disjoint-key parts, each at most 4 long.
          const x = topKSequential(all.slice(0, cut).slice(0, lenX), 4);
          const y = topKSequential(all.slice(cut).slice(0, lenY), 4);
          const union = [...all.slice(0, cut).slice(0, lenX), ...all.slice(cut).slice(0, lenY)];
          expect(mergeTopK(x, y, 4)).toEqual(topKSequential(union, 4));
        },
      ),
      { numRuns: 300 },
    );
  });

  it("rejects lists of the wrong length", () => {
    expect(() => mergeTopK([], emptyTopK(4), 4)).toThrow(RangeError);
  });
});
