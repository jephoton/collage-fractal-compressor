/**
 * Level loop of the quadtree encoder (adaptive-blocks design D7, §5.2).
 *
 * Pure orchestration: the per-level search is injected, so the same loop runs
 * with a CPU search (the model, tested against `encodeQuadtree`) and with the GPU
 * search (`encodeGpuQuadtree`). No WebGPU globals.
 */
import type { Encoding, Transform } from "../core/encoder";
import type { Plane } from "../core/image";
import type { QuadtreeParams } from "../core/quadtree";
import type { ResolvedBlock } from "./refit";
import { childRanges, initialRanges, levelsFor, sortCanonical, type Level, type PendingBlock } from "./qtlayout";

/** One block's resolved fit (transform plus the unresolved flag), as `resolveBlock` returns it. */
export type ResolvedBlockResult = ResolvedBlock;

/** Search every pending block of a level; returns one result per block, in order. */
export type SearchLevel = (level: Level, blocks: readonly PendingBlock[]) => Promise<ResolvedBlockResult[]>;

/**
 * Encode a plane level by level, largest block size first. A block whose collage
 * RMS exceeds the threshold, above `minRange`, is replaced by its four quadrants
 * at the next level; all others are leaves. Leaves come back in canonical order.
 * Input validation (sizes, params) is the caller's job.
 */
export async function runQuadtree(
  plane: Plane,
  params: QuadtreeParams,
  search: SearchLevel,
): Promise<Encoding> {
  const { width, height } = plane;
  let pending: PendingBlock[] = initialRanges(width, height, params.maxRange);
  const leaves: Transform[] = [];
  for (const level of levelsFor(width, height, params)) {
    if (pending.length === 0) break;
    const results = await search(level, pending);
    if (results.length !== pending.length) {
      throw new RangeError(`search returned ${results.length} results for ${pending.length} blocks`);
    }
    const split: PendingBlock[] = [];
    for (let i = 0; i < pending.length; i++) {
      const t = results[i]!.transform;
      if (t.collageRms > params.splitThreshold && level.size > params.minRange) split.push(pending[i]!);
      else leaves.push(t);
    }
    pending = childRanges(split, level.size);
  }
  return {
    width,
    height,
    channels: 1,
    params,
    transforms: [sortCanonical(leaves, params.maxRange, width)],
  };
}
