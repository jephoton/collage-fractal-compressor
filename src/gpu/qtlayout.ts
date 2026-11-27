/**
 * Pure layout for the GPU quadtree encoder (adaptive-blocks design §4.3, D3, D4,
 * D6, D7, D8). No WebGPU globals; importable in Node.
 *
 * A level is one block size (16, 8, 4). The host searches the pending range
 * blocks of a level, decides which split, and the quadrants of the split blocks
 * become the next level's pending list (`childRanges`).
 */
import type { Transform } from "../core/encoder";
import { levelSizes, quadrants, strideAt, type QuadtreeParams } from "../core/quadtree";
import { SEARCH_STORAGE_BUFFERS, packRangeList, requiredLimits, workgroupSizeFor } from "./buffers";
import { domainCount, domainGridFor, planDispatches, type DomainGrid, type Dispatch } from "./layout";

export { packRangeList };

export interface Level {
  /** Range block size of this level. */
  readonly size: number;
  /** Domain stride at this size: `domainStride * size / 8` (D3). */
  readonly domainStride: number;
  /** Domains of size 2 * size at that stride. */
  readonly domains: DomainGrid;
}

/** Levels of a quadtree encode, largest block size first. */
export function levelsFor(width: number, height: number, params: QuadtreeParams): Level[] {
  return levelSizes(params).map((size) => {
    const domainStride = strideAt(params, size);
    return { size, domainStride, domains: domainGridFor(size, width, height, domainStride) };
  });
}

/** Origin of a pending range block. */
export interface PendingBlock {
  readonly rx: number;
  readonly ry: number;
}

/** Every block of `size` in raster order: the first level's list. */
export function initialRanges(width: number, height: number, size: number): PendingBlock[] {
  const out: PendingBlock[] = [];
  for (let ry = 0; ry + size <= height; ry += size) {
    for (let rx = 0; rx + size <= width; rx += size) out.push({ rx, ry });
  }
  return out;
}

/** The four half-size quadrants of each split block (each of `size`), Z-order, parents in list order. */
export function childRanges(split: readonly PendingBlock[], size: number): PendingBlock[] {
  const out: PendingBlock[] = [];
  for (const b of split) {
    for (const q of quadrants(b.rx, b.ry, size)) out.push({ rx: q.rx, ry: q.ry });
  }
  return out;
}

/** Interleave the low 8 bits of x and y (x in even bits): Z-order index. */
function morton(x: number, y: number): number {
  let m = 0;
  for (let bit = 0; bit < 8; bit++) {
    m |= ((x >> bit) & 1) << (2 * bit);
    m |= ((y >> bit) & 1) << (2 * bit + 1);
  }
  return m;
}

/**
 * Sort key of a leaf in canonical order (D4): cells of `maxRange` in raster
 * order, Z-order inside a cell. Same key as `isCanonicalOrder` in core.
 */
export function leafOrderKey(t: Pick<Transform, "rx" | "ry" | "size">, maxRange: number, width: number): number {
  const cellsPerRow = Math.floor(width / maxRange);
  const cx = Math.floor(t.rx / maxRange);
  const cy = Math.floor(t.ry / maxRange);
  return (cy * cellsPerRow + cx) * 4096 + morton(t.rx - cx * maxRange, t.ry - cy * maxRange);
}

/** Leaves in canonical order. Returns a new array; the input is not modified. */
export function sortCanonical(ts: readonly Transform[], maxRange: number, width: number): Transform[] {
  return ts
    .map((t) => ({ t, k: leafOrderKey(t, maxRange, width) }))
    .sort((a, b) => a.k - b.k)
    .map((e) => e.t);
}

/**
 * Watchdog budget per dispatch, in multiply-adds (D8).
 *
 * Calibration (decision 0004): 512x512 at 8x8 is 8.3e9 multiply-adds in 172 ms of
 * device time on the reference GPU, about 4.8e10 per second. 2e9 is therefore
 * about 40 ms there, roughly 50x under the 2 s Windows watchdog (TDR) timeout,
 * and still large enough that per-dispatch overhead is negligible. Re-measured in
 * task 12 of the spec.
 */
export const WORK_BUDGET = 2e9;

/** Multiply-adds of a dispatch over `ranges` blocks: ranges * domains * 8 isometries * size^2. */
export function workEstimate(ranges: number, domains: number, size: number): number {
  return ranges * domains * 8 * size * size;
}

/**
 * Split a level's `ranges` blocks into dispatches whose estimated work is at most
 * `budget` (a single block always gets its own dispatch, even if over budget) and
 * whose dimensions are within `limit`. Each dispatch is meant for its own submit.
 */
export function planWork(
  ranges: number,
  domains: number,
  size: number,
  limit: number,
  budget: number = WORK_BUDGET,
): Dispatch[] {
  const perRange = workEstimate(1, domains, size);
  // Math.min keeps an infinite budget ("one submit") a valid integer cap.
  const cap =
    perRange > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(budget / perRange))) : Number.MAX_SAFE_INTEGER;
  return planDispatches(ranges, limit, cap);
}

/**
 * Limits for a whole quadtree encode: the largest need over the level sizes.
 * Adds one storage buffer for the range list (design D6, binding for
 * `array<vec2<u32>>`), on top of the six the fixed search kernel binds.
 */
export function requiredQuadtreeLimits(
  width: number,
  height: number,
  params: QuadtreeParams,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const size of levelSizes(params)) {
    for (const [k, v] of Object.entries(requiredLimits(width, height, params, size))) {
      out[k] = Math.max(out[k] ?? 0, v);
    }
  }
  out.maxStorageBuffersPerShaderStage = SEARCH_STORAGE_BUFFERS + 1;
  return out;
}

const RANGE_DECL = /^const RANGE\s*:\s*u32\s*=\s*\d+u\s*;/m;
const WG_DECL = /^const WG\s*:\s*u32\s*=\s*\d+u\s*;/m;

/**
 * Substitute the two declarations of a search/stats shader template: `RANGE`
 * (block size) and `WG` (workgroup size for that size, D6). Nothing else is
 * touched. Throws if either declaration is missing.
 */
export function searchShaderSource(template: string, size: number): string {
  if (!RANGE_DECL.test(template)) throw new Error("shader template has no `const RANGE: u32 = Nu;` declaration");
  if (!WG_DECL.test(template)) throw new Error("shader template has no `const WG: u32 = Nu;` declaration");
  return template
    .replace(RANGE_DECL, `const RANGE: u32 = ${size}u;`)
    .replace(WG_DECL, `const WG: u32 = ${workgroupSizeFor(size)}u;`);
}

/** Domain count of a level (for work estimates). */
export function levelDomainCount(level: Level): number {
  return domainCount(level.domains);
}
