/**
 * Candidate order and reduction mirrors (gpu-encoder spec, design D5, R9).
 *
 * A candidate is one (domain, isometry) choice for a range block. Candidates
 * are ordered lexicographically by (err, key) with key = domainIndex * 8 + iso.
 * That is a strict total order on distinct keys, so the winner does not depend
 * on the shape of the reduction. Pure; no WebGPU.
 */

import { TOPK } from "./buffers";

export interface Candidate {
  /** Error estimate (f32 on the GPU, any number here). */
  readonly err: number;
  /** domainIndex * 8 + iso; unique per candidate within one range block. */
  readonly key: number;
}

/** Largest u32; the key of a sentinel slot. */
export const SENTINEL_KEY = 0xffffffff;

export const SENTINEL: Candidate = { err: Infinity, key: SENTINEL_KEY };

export function makeKey(domainIndex: number, iso: number): number {
  return domainIndex * 8 + iso;
}

/** True when x is strictly better than y: lower error, or equal error and lower key. */
export function better(x: Candidate, y: Candidate): boolean {
  return x.err < y.err || (x.err === y.err && x.key < y.key);
}

/**
 * Sequential scan keeping the first strict minimum. This is what `encodePlane`
 * does on the CPU (replace only when strictly better, ascending order).
 * Returns the sentinel for an empty list.
 */
export function reduceSequential(list: readonly Candidate[], sentinel: Candidate = SENTINEL): Candidate {
  let best = sentinel;
  for (const c of list) if (better(c, best)) best = c;
  return best;
}

/**
 * Mirror of the shader's reduction: `workgroupSize` slots (a power of two);
 * slot i first scans candidates i, i + W, i + 2W, ... (the strided share),
 * unused slots hold the sentinel, then the halving tree: for s = W/2 .. 1,
 * slot i < s takes slot i + s if it is better.
 */
export function reduceHalving(
  list: readonly Candidate[],
  workgroupSize: number,
  sentinel: Candidate = SENTINEL,
): Candidate {
  if (workgroupSize < 1 || (workgroupSize & (workgroupSize - 1)) !== 0) {
    throw new RangeError(`workgroupSize must be a power of two, got ${workgroupSize}`);
  }
  const slots: Candidate[] = new Array<Candidate>(workgroupSize).fill(sentinel);
  for (let i = 0; i < list.length; i++) {
    const slot = i % workgroupSize;
    if (better(list[i]!, slots[slot]!)) slots[slot] = list[i]!;
  }
  for (let s = workgroupSize >> 1; s >= 1; s >>= 1) {
    for (let i = 0; i < s; i++) {
      if (better(slots[i + s]!, slots[i]!)) slots[i] = slots[i + s]!;
    }
  }
  return slots[0]!;
}

/**
 * Reduce in a random binary-tree shape: repeatedly pick two random elements
 * and replace them by the better one. `rand` returns a number in [0, 1).
 * Test helper; any shape must give the same winner.
 */
export function reduceRandomTree(
  list: readonly Candidate[],
  rand: () => number,
  sentinel: Candidate = SENTINEL,
): Candidate {
  const pool = list.slice();
  if (pool.length === 0) return sentinel;
  while (pool.length > 1) {
    const i = Math.floor(rand() * pool.length);
    const x = pool.splice(i, 1)[0]!;
    const j = Math.floor(rand() * pool.length);
    const y = pool[j]!;
    pool[j] = better(x, y) ? x : y;
  }
  return pool[0]!;
}

// ---------------------------------------------------------------------------
// Top-k mirrors (design D4, D5, D11). A "top-k list" is ALWAYS an array of
// exactly k candidates, sorted best first under `better`, with unused slots
// holding SENTINEL. That is the shape of the shader's per-invocation
// `array<..., 4>` and of one slot group (4*lid .. 4*lid+3) of redErr/redKey.
//
// NOTE: `TOPK` comes from buffers.ts, which in turn imports SENTINEL_KEY from
// this file. The cycle is harmless because TOPK is only read inside function
// calls (default parameters), never while this module is being evaluated.
// ---------------------------------------------------------------------------

/** A fresh top-k list holding only sentinels. */
export function emptyTopK(k: number = TOPK): Candidate[] {
  return new Array<Candidate>(k).fill(SENTINEL);
}

/**
 * Insert `c` into the sorted top-k list `list` (length k) in place. A candidate
 * that is not better than the current k-th is dropped. Mirrors the shader's
 * per-invocation insertion: compare with the last slot, then shift worse
 * entries down one place and write `c` where it belongs.
 */
export function insertTopK(list: Candidate[], c: Candidate, k: number = TOPK): Candidate[] {
  if (list.length !== k) throw new RangeError(`top-k list has length ${list.length}, expected ${k}`);
  if (!better(c, list[k - 1]!)) return list;
  let i = k - 1;
  while (i > 0 && better(c, list[i - 1]!)) {
    list[i] = list[i - 1]!;
    i--;
  }
  list[i] = c;
  return list;
}

/**
 * Merge two sorted top-k lists with two cursors: take the better head, k times.
 * With distinct keys the result is exactly the first k of the sorted union.
 * Returns a new list; the inputs are not modified.
 */
export function mergeTopK(x: readonly Candidate[], y: readonly Candidate[], k: number = TOPK): Candidate[] {
  if (x.length !== k || y.length !== k) throw new RangeError(`both lists must have length ${k}`);
  const out: Candidate[] = new Array<Candidate>(k);
  let i = 0;
  let j = 0;
  for (let n = 0; n < k; n++) {
    // i, j < k always: at most n < k heads have been consumed in total.
    if (better(y[j]!, x[i]!)) out[n] = y[j++]!;
    else out[n] = x[i++]!;
  }
  return out;
}

/** Sequential reference: the k best of `list` under `better`, padded with sentinels. */
export function topKSequential(list: readonly Candidate[], k: number = TOPK): Candidate[] {
  const sorted = list.slice().sort((p, q) => (better(p, q) ? -1 : better(q, p) ? 1 : 0));
  const out = emptyTopK(k);
  for (let i = 0; i < k && i < sorted.length; i++) out[i] = sorted[i]!;
  return out;
}

/**
 * Mirror of the shader's top-k reduction. `workgroupSize` slots (power of two);
 * slot i inserts candidates i, i + W, i + 2W, ... into its own sorted top-k
 * list; then the halving tree: for s = W/2 .. 1, slot i < s becomes
 * merge(slot i, slot i + s). Slot 0 is the result.
 */
export function reduceHalvingTopK(
  list: readonly Candidate[],
  workgroupSize: number,
  k: number = TOPK,
): Candidate[] {
  if (workgroupSize < 1 || (workgroupSize & (workgroupSize - 1)) !== 0) {
    throw new RangeError(`workgroupSize must be a power of two, got ${workgroupSize}`);
  }
  const slots: Candidate[][] = [];
  for (let s = 0; s < workgroupSize; s++) slots.push(emptyTopK(k));
  for (let i = 0; i < list.length; i++) insertTopK(slots[i % workgroupSize]!, list[i]!, k);
  for (let s = workgroupSize >> 1; s >= 1; s >>= 1) {
    for (let i = 0; i < s; i++) slots[i] = mergeTopK(slots[i]!, slots[i + s]!, k);
  }
  return slots[0]!;
}
