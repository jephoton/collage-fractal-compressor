/**
 * GPU encoder host code (gpu-encoder spec). Browser only: it imports shader
 * sources with Vite's `?raw`, so Node tests import the pure modules instead.
 *
 * - `computeStatsIntermediates`: passes 1 and 2 of brief section 6.3 with a
 *   DEBUG readback of their outputs for /selftest (never on the product path).
 * - `encodeGpu`: passes 1 to 3 (downsample, statistics, search), ONE readback
 *   of the finalists, then the host f64 refit and completeness check
 *   (design D11, `refit.ts`).
 * `encodeAuto` (GPU with CPU fallback) lives in `auto.ts`, which loads this
 * module lazily so that it stays importable in Node.
 */
import { DEFAULT_ENCODE_PARAMS, type EncodeParams, type Encoding, type Transform } from "../core/encoder";
import { DEFAULT_QUANT } from "../core/fit";
import type { Plane } from "../core/image";
import {
  buildInverseMaps,
  checkLimits,
  packDispatch,
  packParams,
  readFinalists,
  requiredLimits,
  resultBufferBytes,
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
  planDispatches,
  rangeCount,
  rangeGrid,
  rangeOrigin,
  type Dispatch,
} from "./layout";
import { lazyPool, resolveBlock, saaMaxOf } from "./refit";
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

function paramsFor(geo: Geometry, params: EncodeParams, dispatchX: number): Params {
  return {
    width: geo.width,
    height: geo.height,
    stride: params.domainStride,
    rangeCount: geo.nRanges,
    domainCols: geo.dCols,
    domainRows: geo.dRows,
    sBits: params.quant.sBits,
    oBits: params.quant.oBits,
    dispatchX,
    sMax: params.quant.sMax,
  };
}

/** Buffers and passes 1 and 2 (downsample, domain_stats, range_stats), shared by the debug and encode paths. */
interface PrePasses {
  readonly paramBuf: GPUBuffer;
  readonly imageBuf: GPUBuffer;
  readonly halfBuf: GPUBuffer;
  readonly domBuf: GPUBuffer;
  readonly rngBuf: GPUBuffer;
  readonly halfBytes: number;
  readonly domBytes: number;
  readonly rngBytes: number;
  /** Record the three passes, each in its own compute pass so the next sees the previous one's writes. */
  record(enc: GPUCommandEncoder): void;
}

function createPrePasses(device: GPUDevice, plane: Plane, geo: Geometry, paramsData: Params): PrePasses {
  const S = GPUBufferUsage.STORAGE;
  const hw = geo.width / 2;
  const hh = geo.height / 2;
  const limit = device.limits.maxComputeWorkgroupsPerDimension;
  const [hgx, hgy] = [Math.ceil(hw / 8), Math.ceil(hh / 8)];
  const [dgx, dgy] = grid2d(geo.nDomains, 64, limit);
  const [rgx, rgy] = grid2d(geo.nRanges, 64, limit);

  const paramWords = packParams(paramsData);
  const paramBuf = device.createBuffer({
    label: "params",
    size: paramWords.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(paramBuf, 0, paramWords);

  const imageBuf = storage(device, geo.width * geo.height * 4, S | GPUBufferUsage.COPY_DST, "image");
  device.queue.writeBuffer(imageBuf, 0, plane.data as Float32Array<ArrayBuffer>);

  const halfBytes = hw * hh * 4;
  const domBytes = geo.nDomains * 8;
  const rngBytes = geo.nRanges * 8;
  const halfBuf = storage(device, halfBytes, S | GPUBufferUsage.COPY_SRC, "half");
  const domBuf = storage(device, domBytes, S | GPUBufferUsage.COPY_SRC, "domainStats");
  const rngBuf = storage(device, rngBytes, S | GPUBufferUsage.COPY_SRC, "rangeStats");

  const dsPipe = device.createComputePipeline({
    label: "downsample",
    layout: "auto",
    compute: { module: device.createShaderModule({ label: "downsample.wgsl", code: downsampleSrc }), entryPoint: "downsample" },
  });
  const statsModule = device.createShaderModule({ label: "stats.wgsl", code: statsSrc });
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
  const dsBind = bind(dsPipe, [[0, paramBuf], [1, imageBuf], [2, halfBuf]]);
  const domBind = bind(domPipe, [[0, paramBuf], [2, halfBuf], [3, domBuf]]);
  const rngBind = bind(rngPipe, [[0, paramBuf], [1, imageBuf], [4, rngBuf]]);

  return {
    paramBuf,
    imageBuf,
    halfBuf,
    domBuf,
    rngBuf,
    halfBytes,
    domBytes,
    rngBytes,
    record(enc: GPUCommandEncoder): void {
      const p1 = enc.beginComputePass({ label: "downsample" });
      p1.setPipeline(dsPipe);
      p1.setBindGroup(0, dsBind);
      p1.dispatchWorkgroups(hgx, hgy);
      p1.end();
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
  };
}

/**
 * Run downsample, domain_stats and range_stats and read all three results back
 * through ONE staging buffer and one mapAsync (debug path).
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

  return withErrorScopes(device, async (): Promise<StatsIntermediates> => {
    const pre = createPrePasses(device, plane, geo, paramsFor(geo, params, 0));
    // One staging buffer for the debug readback: [half | domainStats | rangeStats].
    const total = pre.halfBytes + pre.domBytes + pre.rngBytes;
    const staging = device.createBuffer({
      label: "stats-staging",
      size: Math.max(16, total),
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    const enc = device.createCommandEncoder({ label: "stats" });
    pre.record(enc);
    enc.copyBufferToBuffer(pre.halfBuf, 0, staging, 0, pre.halfBytes);
    enc.copyBufferToBuffer(pre.domBuf, 0, staging, pre.halfBytes, pre.domBytes);
    enc.copyBufferToBuffer(pre.rngBuf, 0, staging, pre.halfBytes + pre.domBytes, pre.rngBytes);
    device.queue.submit([enc.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const all = new Float32Array(staging.getMappedRange().slice(0, total));
    staging.unmap();
    for (const b of [pre.paramBuf, pre.imageBuf, pre.halfBuf, pre.domBuf, pre.rngBuf, staging]) b.destroy();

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

export interface EncodeGpuOptions {
  /** Cap on range blocks per dispatch (default: one dispatch). For the watchdog and for tests. */
  readonly maxRangesPerDispatch?: number;
  /** Override of maxComputeWorkgroupsPerDimension, to exercise 2D dispatch tails in tests. */
  readonly dispatchLimit?: number;
}

export interface GpuEncodeSuccess {
  readonly ok: true;
  readonly encoding: Encoding;
  /** Blocks searched exactly on the host because the completeness check failed (R15.4). */
  readonly unresolvedBlocks: number;
  /** Number of search dispatches. */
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
 * Encode a greyscale plane on the GPU: downsample, statistics and the search
 * kernel in one command encoder and one submit, ONE staging buffer and one
 * `mapAsync` of 32 bytes per range block, then the host f64 refit.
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
  const shortfalls = checkLimits(requiredLimits(geo.width, geo.height, params), gpu.limits);
  if (shortfalls.length > 0) {
    return { ok: false, code: "limit-insufficient", message: describeShortfalls(shortfalls), details: shortfalls };
  }

  const t0 = performance.now();
  const limit = options.dispatchLimit ?? device.limits.maxComputeWorkgroupsPerDimension;
  const plan: Dispatch[] = planDispatches(geo.nRanges, limit, options.maxRangesPerDispatch);
  const resultBytes = resultBufferBytes(geo.nRanges);

  type Readback = { readonly words: Uint32Array } | { readonly failure: GpuFailure };
  const scoped = await withErrorScopes(device, async (): Promise<Readback> => {
    const pre = createPrePasses(device, plane, geo, paramsFor(geo, params, plan[0]!.dimX));

    const invMapBuf = storage(device, 8 * 64 * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, "invMaps");
    device.queue.writeBuffer(invMapBuf, 0, buildInverseMaps());
    const resultBuf = storage(device, resultBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, "results");
    const staging = device.createBuffer({
      label: "results-staging",
      size: Math.max(16, resultBytes),
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    const searchPipe = device.createComputePipeline({
      label: "search",
      layout: "auto",
      compute: { module: device.createShaderModule({ label: "search.wgsl", code: searchSrc }), entryPoint: "search" },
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
          { binding: 0, resource: { buffer: pre.paramBuf } },
          { binding: 1, resource: { buffer: pre.imageBuf } },
          { binding: 2, resource: { buffer: pre.halfBuf } },
          { binding: 3, resource: { buffer: pre.domBuf } },
          { binding: 4, resource: { buffer: pre.rngBuf } },
          { binding: 5, resource: { buffer: invMapBuf } },
          { binding: 6, resource: { buffer: resultBuf } },
          { binding: 7, resource: { buffer: buf } },
        ],
      });
    });

    const enc = device.createCommandEncoder({ label: "encode" });
    pre.record(enc);
    plan.forEach((d, i) => {
      const pass = enc.beginComputePass({ label: `search-${i}` });
      pass.setPipeline(searchPipe);
      pass.setBindGroup(0, dispatchBinds[i]!);
      pass.dispatchWorkgroups(d.dimX, d.dimY);
      pass.end();
    });
    enc.copyBufferToBuffer(resultBuf, 0, staging, 0, resultBytes);
    device.queue.submit([enc.finish()]);

    // The ONE readback of the encode (R4.4).
    let readback: Readback;
    try {
      await staging.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(staging.getMappedRange().slice(0, resultBytes));
      staging.unmap();
      readback = { words };
    } catch (e) {
      readback = { failure: readbackFailure(e) };
    }
    for (const b of [pre.paramBuf, pre.imageBuf, pre.halfBuf, pre.domBuf, pre.rngBuf, invMapBuf, resultBuf, staging, ...dispatchBufs]) {
      b.destroy();
    }
    return readback;
  });

  if (!scoped.ok) return scoped;
  if ("failure" in scoped.value) return scoped.value.failure;
  const deviceEnd = performance.now();

  // Host work (pure TypeScript, refit.ts): exact f64 re-rank of the finalists,
  // completeness check, exact scan of unresolved blocks.
  const finalists = readFinalists(scoped.value.words, geo.nRanges);
  const saaMax = saaMaxOf(plane, params.domainStride);
  const getPool = lazyPool(plane, params);
  const rGrid = rangeGrid(geo.width, geo.height);
  const transforms: Transform[] = [];
  let unresolvedBlocks = 0;
  for (let r = 0; r < geo.nRanges; r++) {
    const o = rangeOrigin(rGrid, r);
    const resolved = resolveBlock(plane, { rx: o.x, ry: o.y }, finalists[r]!, saaMax, params, getPool);
    transforms.push(resolved.transform);
    if (resolved.unresolved) unresolvedBlocks++;
  }
  const end = performance.now();

  return {
    ok: true,
    encoding: { width: geo.width, height: geo.height, channels: 1, params, transforms: [transforms] },
    unresolvedBlocks,
    dispatches: plan.length,
    gpuMs: end - t0,
    deviceMs: deviceEnd - t0,
    hostMs: end - deviceEnd,
  };
}

/** Map a thrown readback error to the `readback-failed` fallback (R1.8). */
export function readbackFailure(e: unknown): GpuFailure {
  return { ok: false, code: "readback-failed", message: e instanceof Error ? e.message : String(e) };
}
