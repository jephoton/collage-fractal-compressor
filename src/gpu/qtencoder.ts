/**
 * GPU quadtree encoder (adaptive-blocks design D7). Browser only (it imports
 * `encoder.ts`, which imports shaders with `?raw`).
 *
 * The image is uploaded and shrunk ONCE. The level loop is `runQuadtree`
 * (qtdriver.ts, the code Property 14 tests against `encodeQuadtree`); this file
 * supplies its `search` callback: for each level, `searchLevel` on the GPU (stats
 * for that size, the search kernel, one submit per dispatch, ONE readback), then
 * the host f64 refit and completeness check (`resolveBlock` at that size). So a
 * run reads back at most once per level, three times for 16 / 8 / 4.
 *
 * Invalid input throws the CPU encoder's RangeErrors (it is not a reason to fall
 * back). Every other failure is a `GpuFailure` with a Fallback_Code.
 */
import { DEFAULT_QUANT } from "../core/fit";
import type { Plane } from "../core/image";
import { DEFAULT_QUADTREE_PARAMS, validate, type QuadtreeParams } from "../core/quadtree";
import type { Encoding } from "../core/encoder";
import { checkLimits, readFinalists } from "./buffers";
import {
  describeShortfalls,
  gpuLossFailure,
  withErrorScopes,
  type GpuFailure,
  type GpuSuccess,
} from "./device";
import { searchLevel, uploadAndShrink, type EncodeGpuOptions, type ImageResources } from "./encoder";
import { levelsFor, requiredQuadtreeLimits, type Level, type PendingBlock } from "./qtlayout";
import { runQuadtree, type ResolvedBlockResult } from "./qtdriver";
import { abortableTurn, drainYielding, mapYieldingSteps } from "./hostloop";
import { lazyPool, resolveBlockSteps, saaMaxSteps, type LazyPool } from "./refit";

/** Per-level report of a quadtree encode. */
export interface QuadtreeLevelReport {
  readonly size: number;
  /** Range blocks searched at this level. */
  readonly ranges: number;
  /** Blocks searched exactly on the host because the completeness check failed. */
  readonly unresolved: number;
  /** Search dispatches (each its own submit). */
  readonly dispatches: number;
  /** Upload-side wall clock of the level: stats, search, readback wait. */
  readonly deviceMs: number;
  /** Host refit, completeness check and exact scans. */
  readonly hostMs: number;
}

export interface QuadtreeEncodeSuccess {
  readonly ok: true;
  readonly encoding: Encoding;
  readonly levels: readonly QuadtreeLevelReport[];
  /** Wall clock from upload to the assembled leaves. */
  readonly gpuMs: number;
}

export type QuadtreeEncodeOptions = EncodeGpuOptions;

/** Thrown inside the level loop to carry a GpuFailure out of `runQuadtree`. */
class LevelFailure extends Error {
  constructor(readonly failure: GpuFailure) {
    super(failure.message);
  }
}

/** The reason the GPU path cannot encode with these params, or null (R2.3, D1). */
function unsupportedQuadtreeParams(params: QuadtreeParams, levels: readonly Level[]): GpuFailure | null {
  for (const l of levels) {
    if (l.domainStride < 2 || l.domainStride % 2 !== 0) {
      // Odd strides break the half-image mapping (design D1).
      return {
        ok: false,
        code: "unsupported-params",
        message: `domain stride ${l.domainStride} at block size ${l.size} is not supported on the GPU path (it must be even and at least 2).`,
      };
    }
  }
  if (params.quant.oAbsMax !== DEFAULT_QUANT.oAbsMax) {
    return {
      ok: false,
      code: "unsupported-params",
      message: `quant.oAbsMax ${params.quant.oAbsMax} is not supported on the GPU path (search.wgsl uses ${DEFAULT_QUANT.oAbsMax}).`,
    };
  }
  return null;
}

/**
 * Encode a greyscale plane on the GPU with adaptive blocks.
 * Throws the CPU encoder's RangeErrors for invalid input; every other failure
 * is a `GpuFailure`.
 */
export async function encodeGpuQuadtree(
  gpu: GpuSuccess,
  plane: Plane,
  params: QuadtreeParams = DEFAULT_QUADTREE_PARAMS,
  options: QuadtreeEncodeOptions = {},
): Promise<QuadtreeEncodeSuccess | GpuFailure> {
  const { device } = gpu;
  validate(plane, params);
  const levelList = levelsFor(plane.width, plane.height, params);
  const unsupported = unsupportedQuadtreeParams(params, levelList);
  if (unsupported) return unsupported;
  const lost = gpuLossFailure(gpu);
  if (lost) return lost;
  const required = requiredQuadtreeLimits(plane.width, plane.height, params);
  const shortfalls = checkLimits(required, gpu.limits);
  if (shortfalls.length > 0) {
    return { ok: false, code: "limit-insufficient", message: describeShortfalls(shortfalls), details: shortfalls };
  }

  const t0 = performance.now();
  const reports: QuadtreeLevelReport[] = [];
  // Per-level host caches: saaMax and the lazy domain pool depend on the block size.
  const hostCache = new Map<number, { saaMax: number; getPool: LazyPool }>();

  // Error scopes wrap only the GPU sections (upload, and each level's search with its readback).
  // The host refit runs outside them: with `yieldEvery` it spans many browser turns, and an error
  // scope left open that long would also catch errors from other GPU work on the device.
  // `signal` (product-ui R2.3) is checked at every host turn and between levels; an abort throws
  // the signal's reason (an AbortError) after the image resources are freed.
  const { signal } = options;
  const turn = abortableTurn(signal);
  let res: ImageResources | null = null;
  let encoding: Encoding;
  try {
    signal?.throwIfAborted();
    const up = await withErrorScopes(device, () => {
      res = uploadAndShrink(device, plane);
    });
    if (!up.ok) return up;
    const image: ImageResources = res!;
    encoding = await runQuadtree(plane, params, async (level, blocks) => {
      signal?.throwIfAborted();
      const tLevel = performance.now();
      const scoped = await withErrorScopes(device, () =>
        searchLevel(device, image, { size: level.size, ranges: blocks, grid: level.domains }, params.quant, options),
      );
      if (!scoped.ok) throw new LevelFailure(scoped);
      const r = scoped.value;
      if (!r.ok) throw new LevelFailure(r);
      signal?.throwIfAborted();
      const tDevice = performance.now();

      let cache = hostCache.get(level.size);
      if (!cache) {
        cache = {
          saaMax: await drainYielding(saaMaxSteps(plane, level.domainStride, level.size), options.yieldEvery, undefined, turn),
          getPool: lazyPool(plane, params, level.size),
        };
        hostCache.set(level.size, cache);
      }
      const finalists = readFinalists(r.words, blocks.length);
      const c = cache;
      const out: ResolvedBlockResult[] = await mapYieldingSteps(
        blocks,
        (b: PendingBlock, i) => resolveBlockSteps(plane, b, finalists[i]!, c.saaMax, params, c.getPool, level.size),
        options.yieldEvery,
        undefined,
        turn,
      );
      const unresolved = out.filter((b) => b.unresolved).length;
      const tHost = performance.now();
      reports.push({
        size: level.size,
        ranges: blocks.length,
        unresolved,
        dispatches: r.dispatches,
        deviceMs: tDevice - tLevel,
        hostMs: tHost - tDevice,
      });
      return out;
    });
  } catch (e) {
    if (e instanceof LevelFailure) return e.failure;
    throw e;
  } finally {
    (res as ImageResources | null)?.destroy();
  }

  return { ok: true, encoding, levels: reports, gpuMs: performance.now() - t0 };
}
