/**
 * GPU encoder host code (gpu-encoder and adaptive-blocks specs). Browser only:
 * it imports shader sources with Vite's `?raw`, so Node tests import the pure
 * modules instead.
 *
 * - `uploadAndShrink`: upload the plane and run the downsample pass once.
 * - `searchLevel`: one LEVEL of the search for any block size (16, 8, 4) over any
 *   range list: stats for that size, the search kernel, ONE `queue.submit` PER
 *   DISPATCH (R11.3), one staging readback of the finalists. The quadtree encoder
 *   calls it once per level.
 * - `encodeGpu`: the fixed 8x8 encoder, a thin caller of `searchLevel` with the
 *   raster range list, then the host f64 refit and completeness check (`refit.ts`).
 * - `computeStatsIntermediates`: the statistics passes with a DEBUG readback for
 *   /selftest (never on the product path).
 * `encodeAuto` (GPU with CPU fallback) lives in `auto.ts`, which loads this
 * module lazily so that it stays importable in Node.
 */
import { DEFAULT_ENCODE_PARAMS, type EncodeParams, type Encoding, type Transform } from "../core/encoder";
import { DEFAULT_QUANT } from "../core/fit";
import type { Plane } from "../core/image";
import {
  SEARCH_STORAGE_BUFFERS,
  buildInverseMaps,
  checkLimits,
  packDispatch,
  packParams,
  packRangeList,
  readFinalists,
  requiredLimits,
  resultBufferBytes,
  workgroupSizeFor,
  type Params,
} from "./buffers";
import {
  describeShortfalls,
  gpuLossFailure,
  withErrorScopes,
  type GpuFailure,
  type GpuSuccess,
  type ScopedResult,
} from "./device";
import {
  RANGE_SIZE,
  domainCount,
  domainGrid,
  rangeCount,
  rangeGrid,
  rangeOrigin,
  type DomainGrid,
  type Dispatch,
} from "./layout";
import { WORK_BUDGET, planWork, searchShaderSource, type PendingBlock } from "./qtlayout";
import { abortableTurn, drainYielding, mapYieldingSteps } from "./hostloop";
import { lazyPool, resolveBlockSteps, saaMaxSteps } from "./refit";
import downsampleSrc from "./shaders/downsample.wgsl?raw";
import searchSrc from "./shaders/search.wgsl?raw";
import statsSrc from "./shaders/stats.wgsl?raw";

/** Outputs of passes 1 and 2, as read back for the self-test (never on the product path). */
export interface StatsIntermediates {
  /** Half image, (width/2) x (height/2), f32. */
  readonly half: Float32Array;
  /** Interleaved (mean, Saa_c) per domain, CPU domain order. */
  readonly domainStats: Float32Array;
  /** Interleaved (mean, Sbb_c) per range block, raster order. */
  readonly rangeStats: Float32Array;
  readonly domainCount: number;
  readonly rangeCount: number;
}

/** Workgroups for `n` items at `perGroup` items each, as a 2D grid within `limit` per dimension. */
function grid2d(n: number, perGroup: number, limit: number): [number, number] {
  const groups = Math.max(1, Math.ceil(n / perGroup));
  const x = Math.min(groups, limit);
  return [x, Math.ceil(groups / x)];
}

function storage(device: GPUDevice, bytes: number, usage: number, label: string): GPUBuffer {
  return device.createBuffer({ label, size: Math.max(16, bytes), usage });
}

interface Geometry {
  readonly width: number;
  readonly height: number;
  readonly dCols: number;
  readonly dRows: number;
  readonly nDomains: number;
  readonly nRanges: number;
}

/**
 * Validate the image against the CPU encoder's rules and return its geometry.
 * Throws the CPU encoder's RangeErrors (R2.4): invalid input is not a reason to
 * fall back.
 */
function validateGeometry(plane: Plane, params: EncodeParams): Geometry {
  const { width, height } = plane;
  if (width % RANGE_SIZE !== 0 || height % RANGE_SIZE !== 0) {
    throw new RangeError(`image ${width}x${height} is not a multiple of range size ${RANGE_SIZE}`);
  }
  const dGrid = domainGrid(width, height, params.domainStride);
  const nDomains = domainCount(dGrid);
  if (nDomains === 0) throw new RangeError(`no domains fit: image ${width}x${height}, domain 16`);
  return {
    width,
    height,
    dCols: dGrid.cols,
    dRows: dGrid.rows,
    nDomains,
    nRanges: rangeCount(rangeGrid(width, height)),
  };
}

/** The reason the GPU path cannot encode with these params, or null (R2.3, D1). */
function unsupportedParams(params: EncodeParams): GpuFailure | null {
  if (params.domainStride < 2 || params.domainStride % 2 !== 0) {
    // Odd strides break the half-image mapping (design D1).
    return {
      ok: false,
      code: "unsupported-params",
      message: `domainStride ${params.domainStride} is not supported on the GPU path (it must be even and at least 2).`,
    };
  }
  if (params.quant.oAbsMax !== DEFAULT_QUANT.oAbsMax) {
    // search.wgsl has the o range as a constant (O_ABS_MAX).
    return {
      ok: false,
      code: "unsupported-params",
      message: `quant.oAbsMax ${params.quant.oAbsMax} is not supported on the GPU path (search.wgsl uses ${DEFAULT_QUANT.oAbsMax}).`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Image resources (upload and shrink once)
// ---------------------------------------------------------------------------

/** The full image and its 2x box-downsampled half image on the GPU. */
export interface ImageResources {
  readonly width: number;
  readonly height: number;
  readonly imageBuf: GPUBuffer;
  readonly halfBuf: GPUBuffer;
  readonly halfBytes: number;
  destroy(): void;
}

/** Quantiser fields the shaders need. */
export type QuantFields = Pick<EncodeParams["quant"], "sBits" | "oBits" | "sMax">;

/**
 * Upload `plane` and run the downsample pass (its own submit). Call inside
 * `withErrorScopes`. The half image is shared by every level.
 */
export function uploadAndShrink(device: GPUDevice, plane: Plane): ImageResources {
  const { width, height } = plane;
  const halfBytes = (width / 2) * (height / 2) * 4;
  const paramBuf = device.createBuffer({
    label: "params-downsample",
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  // The downsample shader reads only width and height.
  device.queue.writeBuffer(
    paramBuf,
    0,
    packParams({
      width,
      height,
      stride: 0,
      rangeCount: 0,
      domainCols: 0,
      domainRows: 0,
      sBits: 0,
      oBits: 0,
      dispatchX: 0,
      sMax: 0,
    }),
  );
  const imageBuf = storage(device, width * height * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, "image");
  device.queue.writeBuffer(imageBuf, 0, plane.data as Float32Array<ArrayBuffer>);
  const halfBuf = storage(device, halfBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, "half");

  const pipe = device.createComputePipeline({
    label: "downsample",
    layout: "auto",
    compute: { module: device.createShaderModule({ label: "downsample.wgsl", code: downsampleSrc }), entryPoint: "downsample" },
  });
  const bind = device.createBindGroup({
    layout: pipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: paramBuf } },
      { binding: 1, resource: { buffer: imageBuf } },
      { binding: 2, resource: { buffer: halfBuf } },
    ],
  });
  const enc = device.createCommandEncoder({ label: "downsample" });
  const pass = enc.beginComputePass({ label: "downsample" });
  pass.setPipeline(pipe);
  pass.setBindGroup(0, bind);
  pass.dispatchWorkgroups(Math.ceil(width / 2 / 8), Math.ceil(height / 2 / 8));
  pass.end();
  device.queue.submit([enc.finish()]);

  return {
    width,
    height,
    imageBuf,
    halfBuf,
    halfBytes,
    destroy(): void {
      for (const b of [paramBuf, imageBuf, halfBuf]) b.destroy();
    },
  };
}

// ---------------------------------------------------------------------------
// One level: stats for a block size, then the search
// ---------------------------------------------------------------------------

/** What a level searches: block size, the pending blocks (list order), the domain grid at that size. */
export interface LevelInput {
  readonly size: number;
  readonly ranges: readonly PendingBlock[];
  readonly grid: DomainGrid;
}

/** Buffers and pipelines of one level up to and including the stats passes. */
interface LevelBuffers {
  readonly paramBuf: GPUBuffer;
  readonly rangeListBuf: GPUBuffer;
  readonly domBuf: GPUBuffer;
  readonly rngBuf: GPUBuffer;
  readonly domBytes: number;
  readonly rngBytes: number;
  /** Record domain_stats and range_stats, each in its own compute pass. */
  recordStats(enc: GPUCommandEncoder): void;
  destroy(): void;
}

function levelParams(res: ImageResources, level: LevelInput, quant: QuantFields, dispatchX: number): Params {
  return {
    width: res.width,
    height: res.height,
    stride: level.grid.stride,
    rangeCount: level.ranges.length,
    domainCols: level.grid.cols,
    domainRows: level.grid.rows,
    sBits: quant.sBits,
    oBits: quant.oBits,
    dispatchX,
    sMax: quant.sMax,
    rangeSize: level.size,
  };
}

function createLevelBuffers(
  device: GPUDevice,
  res: ImageResources,
  level: LevelInput,
  quant: QuantFields,
  dispatchX: number,
): LevelBuffers {
  const S = GPUBufferUsage.STORAGE;
  const nDomains = domainCount(level.grid);
  const nRanges = level.ranges.length;
  const wg = workgroupSizeFor(level.size);
  const limit = device.limits.maxComputeWorkgroupsPerDimension;
  const [dgx, dgy] = grid2d(nDomains, wg, limit);
  const [rgx, rgy] = grid2d(nRanges, wg, limit);

  const paramWords = packParams(levelParams(res, level, quant, dispatchX));
  const paramBuf = device.createBuffer({
    label: "params",
    size: paramWords.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(paramBuf, 0, paramWords);

  const listWords = packRangeList(level.ranges);
  const rangeListBuf = storage(device, listWords.byteLength, S | GPUBufferUsage.COPY_DST, "rangeList");
  if (listWords.byteLength > 0) device.queue.writeBuffer(rangeListBuf, 0, listWords);

  const domBytes = nDomains * 8;
  const rngBytes = nRanges * 8;
  const domBuf = storage(device, domBytes, S | GPUBufferUsage.COPY_SRC, "domainStats");
  const rngBuf = storage(device, rngBytes, S | GPUBufferUsage.COPY_SRC, "rangeStats");

  const statsModule = device.createShaderModule({ label: `stats.wgsl@${level.size}`, code: searchShaderSource(statsSrc, level.size) });
  const domPipe = device.createComputePipeline({
    label: "domain_stats",
    layout: "auto",
    compute: { module: statsModule, entryPoint: "domain_stats" },
  });
  const rngPipe = device.createComputePipeline({
    label: "range_stats",
    layout: "auto",
    compute: { module: statsModule, entryPoint: "range_stats" },
  });
  const bind = (pipe: GPUComputePipeline, entries: [number, GPUBuffer][]): GPUBindGroup =>
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: entries.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
    });
  const domBind = bind(domPipe, [[0, paramBuf], [2, res.halfBuf], [3, domBuf]]);
  const rngBind = bind(rngPipe, [[0, paramBuf], [1, res.imageBuf], [4, rngBuf], [5, rangeListBuf]]);

  return {
    paramBuf,
    rangeListBuf,
    domBuf,
    rngBuf,
    domBytes,
    rngBytes,
    recordStats(enc: GPUCommandEncoder): void {
      const p2 = enc.beginComputePass({ label: "domain_stats" });
      p2.setPipeline(domPipe);
      p2.setBindGroup(0, domBind);
      p2.dispatchWorkgroups(dgx, dgy);
      p2.end();
      const p3 = enc.beginComputePass({ label: "range_stats" });
      p3.setPipeline(rngPipe);
      p3.setBindGroup(0, rngBind);
      p3.dispatchWorkgroups(rgx, rgy);
      p3.end();
    },
    destroy(): void {
      for (const b of [paramBuf, rangeListBuf, domBuf, rngBuf]) b.destroy();
    },
  };
}

/** The raster list of every `size` block of an image (the fixed encoder's list). */
function rasterList(width: number, height: number, size: number): PendingBlock[] {
  const out: PendingBlock[] = [];
  for (let ry = 0; ry + size <= height; ry += size) {
    for (let rx = 0; rx + size <= width; rx += size) out.push({ rx, ry });
  }
  return out;
}

export interface EncodeGpuOptions {
  /** Cap on range blocks per dispatch (default: the work budget decides). For the watchdog and for tests. */
  readonly maxRangesPerDispatch?: number;
  /** Override of maxComputeWorkgroupsPerDimension, to exercise 2D dispatch tails in tests. */
  readonly dispatchLimit?: number;
  /**
   * Multiply-adds per dispatch (default `WORK_BUDGET`). `Infinity` gives one
   * dispatch (one submit) per level, as before the cap existed (R11.6).
   */
  readonly workBudget?: number;
  /**
   * Give the browser a turn every this many milliseconds during the host refit (product-ui D4).
   * Default off (one uninterrupted loop, as before). The transforms are the same either way.
   */
  readonly yieldEvery?: number;
  /**
   * Abandon the encode (product-ui R2.3): checked at every host turn (so only with `yieldEvery`)
   * and between GPU passes. An abort throws the signal's reason (an AbortError); GPU resources
   * are freed first.
   */
  readonly signal?: AbortSignal;
}

/** The dispatch plan of a level: `planWork` with `maxRangesPerDispatch` applied as a further cap. */
function planLevel(device: GPUDevice, level: LevelInput, options: EncodeGpuOptions): Dispatch[] {
  const limit = options.dispatchLimit ?? device.limits.maxComputeWorkgroupsPerDimension;
  const nDomains = domainCount(level.grid);
  let budget = options.workBudget ?? WORK_BUDGET;
  if (options.maxRangesPerDispatch !== undefined) {
    const perRange = level.size * level.size * 8 * nDomains;
    budget = Math.min(budget, options.maxRangesPerDispatch * perRange);
  }
  return planWork(level.ranges.length, nDomains, level.size, limit, budget);
}

/** Result of searching one level: the finalists of every block in list order. */
export interface LevelSearchSuccess {
  readonly ok: true;
  /** `ranges.length * RESULT_WORDS_PER_RANGE` words; decode with `readFinalists`. */
  readonly words: Uint32Array;
  readonly dispatches: number;
}

/**
 * Search one level. Call inside `withErrorScopes`. Uploads the range list,
 * computes the stats for `level.size`, then runs the search with ONE
 * `queue.submit` PER DISPATCH (R11.3): each dispatch has its own command buffer,
 * so the OS watchdog sees many short packets. The dispatches are submitted back
 * to back without awaiting (the queue keeps them in order). The last one also
 * copies the results into the single staging buffer that is mapped once.
 */
export async function searchLevel(
  device: GPUDevice,
  res: ImageResources,
  level: LevelInput,
  quant: QuantFields,
  options: EncodeGpuOptions = {},
): Promise<LevelSearchSuccess | GpuFailure> {
  const n = level.ranges.length;
  if (n === 0) return { ok: true, words: new Uint32Array(0), dispatches: 0 };
  const plan = planLevel(device, level, options);
  const resultBytes = resultBufferBytes(n);
  const lb = createLevelBuffers(device, res, level, quant, plan[0]!.dimX);

  const invMapBuf = storage(device, 8 * level.size * level.size * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, "invMaps");
  device.queue.writeBuffer(invMapBuf, 0, buildInverseMaps(level.size));
  const resultBuf = storage(device, resultBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, "results");
  const staging = device.createBuffer({
    label: "results-staging",
    size: Math.max(16, resultBytes),
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });

  const searchPipe = device.createComputePipeline({
    label: `search@${level.size}`,
    layout: "auto",
    compute: {
      module: device.createShaderModule({ label: `search.wgsl@${level.size}`, code: searchShaderSource(searchSrc, level.size) }),
      entryPoint: "search",
    },
  });
  // One small uniform per dispatch: queue.writeBuffer happens before the
  // submit, so a single shared buffer would show every dispatch the last
  // values. Each dispatch gets its own buffer and bind group.
  const dispatchBufs: GPUBuffer[] = [];
  const dispatchBinds: GPUBindGroup[] = plan.map((d, i) => {
    const buf = device.createBuffer({
      label: `dispatch-${i}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buf, 0, packDispatch(d));
    dispatchBufs.push(buf);
    return device.createBindGroup({
      layout: searchPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: lb.paramBuf } },
        { binding: 1, resource: { buffer: res.imageBuf } },
        { binding: 2, resource: { buffer: res.halfBuf } },
        { binding: 3, resource: { buffer: lb.domBuf } },
        { binding: 4, resource: { buffer: lb.rngBuf } },
        { binding: 5, resource: { buffer: invMapBuf } },
        { binding: 6, resource: { buffer: resultBuf } },
        { binding: 7, resource: { buffer: buf } },
        { binding: 8, resource: { buffer: lb.rangeListBuf } },
      ],
    });
  });

  const statsEnc = device.createCommandEncoder({ label: "stats" });
  lb.recordStats(statsEnc);
  device.queue.submit([statsEnc.finish()]);

  plan.forEach((d, i) => {
    const enc = device.createCommandEncoder({ label: `search-${i}` });
    const pass = enc.beginComputePass({ label: `search-${i}` });
    pass.setPipeline(searchPipe);
    pass.setBindGroup(0, dispatchBinds[i]!);
    pass.dispatchWorkgroups(d.dimX, d.dimY);
    pass.end();
    if (i === plan.length - 1) enc.copyBufferToBuffer(resultBuf, 0, staging, 0, resultBytes);
    device.queue.submit([enc.finish()]);
  });

  // The ONE readback of the level (R4.4).
  let out: LevelSearchSuccess | GpuFailure;
  try {
    await staging.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(staging.getMappedRange().slice(0, resultBytes));
    staging.unmap();
    out = { ok: true, words, dispatches: plan.length };
  } catch (e) {
    out = readbackFailure(e);
  }
  lb.destroy();
  for (const b of [invMapBuf, resultBuf, staging, ...dispatchBufs]) b.destroy();
  return out;
}

// ---------------------------------------------------------------------------
// Debug statistics readback
// ---------------------------------------------------------------------------

/**
 * Run downsample, domain_stats and range_stats (size 8, raster list) and read all
 * three results back through ONE staging buffer and one mapAsync (debug path).
 * Throws the CPU encoder's RangeErrors for invalid input and for odd strides.
 */
export async function computeStatsIntermediates(
  device: GPUDevice,
  plane: Plane,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
): Promise<ScopedResult<StatsIntermediates>> {
  const geo = validateGeometry(plane, params);
  if (params.domainStride % 2 !== 0) {
    // Odd strides break the half-image mapping (design D1); encodeAuto will fall back.
    throw new RangeError(`domainStride ${params.domainStride} must be even on the GPU path`);
  }
  const hn = (geo.width / 2) * (geo.height / 2);
  const level: LevelInput = {
    size: RANGE_SIZE,
    ranges: rasterList(geo.width, geo.height, RANGE_SIZE),
    grid: domainGrid(geo.width, geo.height, params.domainStride),
  };

  return withErrorScopes(device, async (): Promise<StatsIntermediates> => {
    const res = uploadAndShrink(device, plane);
    const lb = createLevelBuffers(device, res, level, params.quant, 0);
    // One staging buffer for the debug readback: [half | domainStats | rangeStats].
    const total = res.halfBytes + lb.domBytes + lb.rngBytes;
    const staging = device.createBuffer({
      label: "stats-staging",
      size: Math.max(16, total),
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    const enc = device.createCommandEncoder({ label: "stats" });
    lb.recordStats(enc);
    enc.copyBufferToBuffer(res.halfBuf, 0, staging, 0, res.halfBytes);
    enc.copyBufferToBuffer(lb.domBuf, 0, staging, res.halfBytes, lb.domBytes);
    enc.copyBufferToBuffer(lb.rngBuf, 0, staging, res.halfBytes + lb.domBytes, lb.rngBytes);
    device.queue.submit([enc.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const all = new Float32Array(staging.getMappedRange().slice(0, total));
    staging.unmap();
    res.destroy();
    lb.destroy();
    staging.destroy();

    return {
      half: all.slice(0, hn),
      domainStats: all.slice(hn, hn + geo.nDomains * 2),
      rangeStats: all.slice(hn + geo.nDomains * 2, hn + geo.nDomains * 2 + geo.nRanges * 2),
      domainCount: geo.nDomains,
      rangeCount: geo.nRanges,
    };
  });
}

// ---------------------------------------------------------------------------
// encodeGpu
// ---------------------------------------------------------------------------

export interface GpuEncodeSuccess {
  readonly ok: true;
  readonly encoding: Encoding;
  /** Blocks searched exactly on the host because the completeness check failed (R15.4). */
  readonly unresolvedBlocks: number;
  /** Number of search dispatches (each its own submit). */
  readonly dispatches: number;
  /** Wall clock from upload to the unpacked Transform[] (includes readback wait and host work, D9). */
  readonly gpuMs: number;
  /** Part of gpuMs up to the finished readback (upload, passes, mapAsync). */
  readonly deviceMs: number;
  /** Part of gpuMs spent on the host after the readback (refit, completeness, exact scans). */
  readonly hostMs: number;
}

export type GpuEncodeResult = GpuEncodeSuccess | GpuFailure;

/**
 * Encode a greyscale plane on the GPU with fixed 8x8 blocks: downsample, stats
 * and the search kernel (one submit per dispatch, see `searchLevel`), ONE
 * staging buffer and one `mapAsync` of 32 bytes per range block, then the host
 * f64 refit.
 *
 * Throws the CPU encoder's RangeErrors for invalid input (R2.4). Every other
 * failure is a `GpuFailure` with a Fallback_Code.
 */
export async function encodeGpu(
  gpu: GpuSuccess,
  plane: Plane,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  options: EncodeGpuOptions = {},
): Promise<GpuEncodeResult> {
  const { device } = gpu;
  const geo = validateGeometry(plane, params);
  const unsupported = unsupportedParams(params);
  if (unsupported) return unsupported;
  const lost = gpuLossFailure(gpu);
  if (lost) return lost;
  // The search kernel binds one more storage buffer than `requiredLimits` counts (the range list).
  const required = {
    ...requiredLimits(geo.width, geo.height, params),
    maxStorageBuffersPerShaderStage: SEARCH_STORAGE_BUFFERS + 1,
  };
  const shortfalls = checkLimits(required, gpu.limits);
  if (shortfalls.length > 0) {
    return { ok: false, code: "limit-insufficient", message: describeShortfalls(shortfalls), details: shortfalls };
  }

  const t0 = performance.now();
  const level: LevelInput = {
    size: RANGE_SIZE,
    ranges: rasterList(geo.width, geo.height, RANGE_SIZE),
    grid: domainGrid(geo.width, geo.height, params.domainStride),
  };

  options.signal?.throwIfAborted();
  const scoped = await withErrorScopes(device, async (): Promise<LevelSearchSuccess | GpuFailure> => {
    const res = uploadAndShrink(device, plane);
    try {
      return await searchLevel(device, res, level, params.quant, options);
    } finally {
      res.destroy();
    }
  });

  if (!scoped.ok) return scoped;
  if (!scoped.value.ok) return scoped.value;
  options.signal?.throwIfAborted();
  const deviceEnd = performance.now();

  // Host work (pure TypeScript, refit.ts): exact f64 re-rank of the finalists,
  // completeness check, exact scan of unresolved blocks. Outside the error scopes (see qtencoder).
  const turn = abortableTurn(options.signal);
  const finalists = readFinalists(scoped.value.words, geo.nRanges);
  const saaMax = await drainYielding(saaMaxSteps(plane, params.domainStride), options.yieldEvery, undefined, turn);
  const getPool = lazyPool(plane, params);
  const rGrid = rangeGrid(geo.width, geo.height);
  const resolvedAll = await mapYieldingSteps(
    finalists.slice(0, geo.nRanges),
    (f, r) => {
      const o = rangeOrigin(rGrid, r);
      return resolveBlockSteps(plane, { rx: o.x, ry: o.y }, f, saaMax, params, getPool);
    },
    options.yieldEvery,
    undefined,
    turn,
  );
  const transforms: Transform[] = resolvedAll.map((b) => b.transform);
  const unresolvedBlocks = resolvedAll.filter((b) => b.unresolved).length;
  const end = performance.now();

  return {
    ok: true,
    encoding: { width: geo.width, height: geo.height, channels: 1, params, transforms: [transforms] },
    unresolvedBlocks,
    dispatches: scoped.value.dispatches,
    gpuMs: end - t0,
    deviceMs: deviceEnd - t0,
    hostMs: end - deviceEnd,
  };
}

/** Map a thrown readback error to the `readback-failed` fallback (R1.8). */
export function readbackFailure(e: unknown): GpuFailure {
  return { ok: false, code: "readback-failed", message: e instanceof Error ? e.message : String(e) };
}
