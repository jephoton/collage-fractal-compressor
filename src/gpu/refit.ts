/**
 * Host exact re-rank of the GPU's finalists, the completeness check and the
 * exact per-block scan (gpu-encoder spec, design D11, R15). Pure; no WebGPU.
 *
 * `src/core` stays unchanged (R14.3), so the loop body of `encodePlane` for one
 * block is re-implemented here. Moments are accumulated in the same order as
 * `encodePlane`, so a pair's error is bit-identical to the CPU's.
 */

import { DEFAULT_ENCODE_PARAMS, type EncodeParams, type Transform } from "../core/encoder";
import { fit, type Moments } from "../core/fit";
import { downsample2x, makePlane, type Plane } from "../core/image";
import { ISOMETRIES, forwardMap, type Isometry } from "../core/isometry";
import { TOPK } from "./buffers";
import { SENTINEL_KEY, better, type Candidate } from "./candidate";
import { epsilonBound } from "./fitmirror";
import { drain, type Steps } from "./hostloop";
import { strideAt } from "../core/quadtree";
import { RANGE_SIZE, domainCount, domainGridFor, originOf, type DomainGrid } from "./layout";

// Every function below takes a block `size` (default 8, the original behaviour).
// The domain stride at that size is `strideAt(params, size)` (design D3), which
// equals `params.domainStride` at size 8.
function gridFor(plane: Plane, params: EncodeParams, size: number): DomainGrid {
  return domainGridFor(size, plane.width, plane.height, strideAt(params, size));
}

/** Origin of a range block (pixels). */
export interface RangeOrigin {
  readonly rx: number;
  readonly ry: number;
}

/** A transform together with its exact f64 error (Σ(s·a + o − b)² via fit()). */
export interface ExactChoice {
  readonly transform: Transform;
  readonly error: number;
}

function extractBlock(plane: Plane, ox: number, oy: number, n: number): Float32Array {
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const row = (oy + y) * plane.width + ox;
    for (let x = 0; x < n; x++) out[y * n + x] = plane.data[row + x]!;
  }
  return out;
}

/** The 16x16 domain at (dx, dy) shrunk 2x, exactly as `buildDomainPool` does it. */
function shrunkDomain(plane: Plane, dx: number, dy: number, size: number): Float32Array {
  const dom = size * 2;
  return downsample2x(makePlane(dom, dom, extractBlock(plane, dx, dy, dom))).data;
}

/** Range moments in `encodePlane` order. */
function rangeMoments(b: Float32Array): { sb: number; sbb: number } {
  let sb = 0, sbb = 0;
  for (let i = 0; i < b.length; i++) {
    sb += b[i]!;
    sbb += b[i]! * b[i]!;
  }
  return { sb, sbb };
}

/** Domain moments in `encodePlane` order. */
function domainMoments(shrunk: Float32Array): { sa: number; saa: number } {
  let sa = 0, saa = 0;
  for (let i = 0; i < shrunk.length; i++) {
    sa += shrunk[i]!;
    saa += shrunk[i]! * shrunk[i]!;
  }
  return { sa, saa };
}

function pairMoments(
  shrunk: Float32Array,
  map: Int32Array,
  b: Float32Array,
  rm: { sb: number; sbb: number },
  dm: { sa: number; saa: number },
): Moments {
  let sab = 0;
  const N = b.length;
  for (let i = 0; i < N; i++) sab += shrunk[map[i]!]! * b[i]!;
  return { n: N, sa: dm.sa, sb: rm.sb, saa: dm.saa, sbb: rm.sbb, sab };
}

/**
 * Exact moments of one (range, domain, iso) pairing, accumulated exactly as
 * `encodePlane` does, so `fit(exactMoments(...))` equals the CPU's fit for that
 * pair bit for bit.
 */
export function exactMoments(
  plane: Plane,
  rx: number,
  ry: number,
  dx: number,
  dy: number,
  iso: Isometry,
  size: number = RANGE_SIZE,
): Moments {
  const b = extractBlock(plane, rx, ry, size);
  const shrunk = shrunkDomain(plane, dx, dy, size);
  return pairMoments(shrunk, forwardMap(iso, size), b, rangeMoments(b), domainMoments(shrunk));
}

function makeTransform(
  range: RangeOrigin,
  dx: number,
  dy: number,
  iso: Isometry,
  r: { sQ: number; oQ: number; error: number },
  size: number,
): Transform {
  return {
    rx: range.rx,
    ry: range.ry,
    size,
    dx,
    dy,
    iso,
    sQ: r.sQ,
    oQ: r.oQ,
    collageRms: Math.sqrt(Math.max(0, r.error) / (size * size)),
  };
}

/**
 * Re-rank finalists in f64 (R15.1, R15.2). Each real finalist (key not the
 * sentinel) is fitted from exact moments; the strictly smallest exact error
 * wins, ties go to the lower key (the CPU's rule). Throws if there is no real
 * finalist.
 */
export function refitFinalists(
  plane: Plane,
  range: RangeOrigin,
  finalists: readonly Candidate[],
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  size: number = RANGE_SIZE,
): ExactChoice {
  const grid = gridFor(plane, params, size);
  const b = extractBlock(plane, range.rx, range.ry, size);
  const rm = rangeMoments(b);
  let best: { cand: Candidate; error: number; sQ: number; oQ: number; dx: number; dy: number; iso: Isometry } | null =
    null;
  for (const c of finalists) {
    if (c.key === SENTINEL_KEY) continue;
    const d = Math.floor(c.key / 8);
    const iso = (c.key % 8) as Isometry;
    const o = originOf(grid, d);
    const shrunk = shrunkDomain(plane, o.x, o.y, size);
    const r = fit(pairMoments(shrunk, forwardMap(iso, size), b, rm, domainMoments(shrunk)), params.quant);
    const exact: Candidate = { err: r.error, key: c.key };
    if (best === null || better(exact, { err: best.error, key: best.cand.key })) {
      best = { cand: exact, error: r.error, sQ: r.sQ, oQ: r.oQ, dx: o.x, dy: o.y, iso };
    }
  }
  if (best === null) throw new RangeError("refitFinalists: no real finalist");
  return { transform: makeTransform(range, best.dx, best.dy, best.iso, best, size), error: best.error };
}

/** Centred sum of squares of an array, in f64. */
function centredSumSquares(x: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i]!;
  const mean = s / x.length;
  let c = 0;
  for (let i = 0; i < x.length; i++) {
    const d = x[i]! - mean;
    c += d * d;
  }
  return c;
}

/**
 * Domains per pause in the step generators below (product-ui R2.2). At block size 16 that is
 * 64 × 8 × 256 ≈ 131k multiply-adds between pauses, well under a millisecond.
 */
export const HOST_CHUNK = 64;

/** Steps of `saaMaxOf`: pauses every HOST_CHUNK domains. */
export function* saaMaxSteps(plane: Plane, stride: number, size: number = RANGE_SIZE): Steps<number> {
  const grid = domainGridFor(size, plane.width, plane.height, stride);
  let max = 0;
  for (let i = 0; i < domainCount(grid); i++) {
    const o = originOf(grid, i);
    const v = centredSumSquares(shrunkDomain(plane, o.x, o.y, size));
    if (v > max) max = v;
    if ((i + 1) % HOST_CHUNK === 0) yield;
  }
  return max;
}

/** Largest Saa_c (f64) over all domains of the image: the A in ε (D11). */
export function saaMaxOf(plane: Plane, stride: number, size: number = RANGE_SIZE): number {
  return drain(saaMaxSteps(plane, stride, size));
}

/** Sbb_c (f64) of the range block at (rx, ry): the B in ε (D11). */
export function sbbCOf(plane: Plane, rx: number, ry: number, size: number = RANGE_SIZE): number {
  return centredSumSquares(extractBlock(plane, rx, ry, size));
}

/**
 * Completeness rule (R15.3, R15.5): a block is unresolved when it has all
 * TOPK finalists and est₄ − est₁ ≤ 2ε. With fewer real candidates than TOPK
 * every candidate is a finalist, so nothing can be missing.
 */
export function isUnresolved(finalists: readonly Candidate[], eps: number): boolean {
  const real = finalists.filter((c) => c.key !== SENTINEL_KEY);
  if (real.length < TOPK) return false;
  return real[TOPK - 1]!.err - real[0]!.err <= 2 * eps;
}

/** Shrunk domains and their moments for the whole image, in `encodePlane` order. */
export interface DomainPool {
  readonly shrunk: readonly Float32Array[];
  readonly moments: readonly { sa: number; saa: number }[];
}

/** Steps of `buildPool`: pauses every HOST_CHUNK domains. */
export function* buildPoolSteps(
  plane: Plane,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  size: number = RANGE_SIZE,
): Steps<DomainPool> {
  const grid = gridFor(plane, params, size);
  const count = domainCount(grid);
  const shrunk: Float32Array[] = [];
  const moments: { sa: number; saa: number }[] = [];
  for (let di = 0; di < count; di++) {
    const o = originOf(grid, di);
    const s = shrunkDomain(plane, o.x, o.y, size);
    shrunk.push(s);
    moments.push(domainMoments(s));
    if ((di + 1) % HOST_CHUNK === 0) yield;
  }
  return { shrunk, moments };
}

/** Build the pool once per image (the cost the per-block scan used to repeat). */
export function buildPool(
  plane: Plane,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  size: number = RANGE_SIZE,
): DomainPool {
  return drain(buildPoolSteps(plane, params, size));
}

/** A memoised pool: call it to get the pool at once, or `yield* pool.steps()` to build it in steps. */
export interface LazyPool {
  (): DomainPool;
  steps(): Steps<DomainPool>;
}

/** A lazy, memoised pool: built on the first call, reused afterwards. */
export function lazyPool(
  plane: Plane,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  size: number = RANGE_SIZE,
): LazyPool {
  let pool: DomainPool | null = null;
  function* steps(): Steps<DomainPool> {
    if (pool === null) pool = yield* buildPoolSteps(plane, params, size);
    return pool;
  }
  const get = (() => drain(steps())) as LazyPool;
  get.steps = steps;
  return get;
}

/** The pool from a getter, in steps when it is a `LazyPool`. */
function* poolFrom(getPool: (() => DomainPool) | LazyPool): Steps<DomainPool> {
  const steps = (getPool as Partial<LazyPool>).steps;
  return steps ? yield* steps() : getPool();
}

/**
 * Exact search over every (domain, iso) for one range block: the per-block body
 * of `encodePlane`, with the same scan order and strict-improvement tie rule.
 * Pass a shared `getPool` (from `lazyPool`) when scanning several blocks of one
 * image; the default builds a fresh pool on every call.
 */
export function exactScanBlock(
  plane: Plane,
  rx: number,
  ry: number,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  getPool?: () => DomainPool,
  size: number = RANGE_SIZE,
): ExactChoice {
  return drain(exactScanSteps(plane, rx, ry, params, getPool, size));
}

/** Steps of `exactScanBlock`: pauses every HOST_CHUNK domains (and while a `LazyPool` builds). */
export function* exactScanSteps(
  plane: Plane,
  rx: number,
  ry: number,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  getPool?: (() => DomainPool) | LazyPool,
  size: number = RANGE_SIZE,
): Steps<ExactChoice> {
  const grid: DomainGrid = gridFor(plane, params, size);
  const count = domainCount(grid);
  if (count === 0) throw new RangeError(`no domains fit: image ${plane.width}x${plane.height}`);
  const b = extractBlock(plane, rx, ry, size);
  const rm = rangeMoments(b);
  const maps = ISOMETRIES.map((iso) => ({ iso, map: forwardMap(iso, size) }));
  let bestError = Infinity;
  let best: ExactChoice | null = null;
  const pool = yield* poolFrom(getPool ?? lazyPool(plane, params, size));
  for (let di = 0; di < count; di++) {
    const o = originOf(grid, di);
    const shrunk = pool.shrunk[di]!;
    const dm = pool.moments[di]!;
    for (const { iso, map } of maps) {
      const r = fit(pairMoments(shrunk, map, b, rm, dm), params.quant);
      if (r.error < bestError) {
        bestError = r.error;
        best = { transform: makeTransform({ rx, ry }, o.x, o.y, iso, r, size), error: r.error };
      }
    }
    if ((di + 1) % HOST_CHUNK === 0) yield;
  }
  return best!;
}

export interface ResolvedBlock {
  readonly transform: Transform;
  readonly unresolved: boolean;
}

/**
 * Final transform of one range block from the kernel's finalists: exact refit
 * when the completeness check passes, exact scan of every domain otherwise.
 * `saaMax` comes from `saaMaxOf` (once per image).
 */
export function resolveBlock(
  plane: Plane,
  range: RangeOrigin,
  finalists: readonly Candidate[],
  saaMax: number,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  getPool?: () => DomainPool,
  size: number = RANGE_SIZE,
): ResolvedBlock {
  return drain(resolveBlockSteps(plane, range, finalists, saaMax, params, getPool, size));
}

/** Steps of `resolveBlock`: pauses only inside the exact scan of an unresolved block. */
export function* resolveBlockSteps(
  plane: Plane,
  range: RangeOrigin,
  finalists: readonly Candidate[],
  saaMax: number,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  getPool?: (() => DomainPool) | LazyPool,
  size: number = RANGE_SIZE,
): Steps<ResolvedBlock> {
  const real = finalists.filter((c) => c.key !== SENTINEL_KEY);
  if (real.length >= TOPK) {
    const est = real[TOPK - 1]!.err;
    const { eps } = epsilonBound({ saaMax, sbbC: sbbCOf(plane, range.rx, range.ry, size), est }, params.quant, size);
    if (isUnresolved(real, eps)) {
      const choice = yield* exactScanSteps(plane, range.rx, range.ry, params, getPool, size);
      return { transform: choice.transform, unresolved: true };
    }
  }
  return { transform: refitFinalists(plane, range, real, params, size).transform, unresolved: false };
}
