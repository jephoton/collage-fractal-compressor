/**
 * GPU encoder host code (gpu-encoder spec). Browser only: it imports shader
 * sources with Vite's `?raw`, so Node tests import the pure modules instead.
 *
 * Task 7 scope: passes 1 and 2 of brief section 6.3 (downsample, domain stats,
 * range stats) and a DEBUG readback of their outputs for /selftest. The search
 * pass, `encodeGpu` and `encodeAuto` are added by later tasks.
 */
import { DEFAULT_ENCODE_PARAMS, type EncodeParams } from "../core/encoder";
import { DEFAULT_QUANT } from "../core/fit";
import type { Plane } from "../core/image";
import { packParams, type Params } from "./buffers";
import { withErrorScopes, type GpuFailure, type ScopedResult } from "./device";
import { RANGE_SIZE, domainCount, domainGrid, rangeCount, rangeGrid } from "./layout";
import downsampleSrc from "./shaders/downsample.wgsl?raw";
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
  const { width, height } = plane;
  if (width % RANGE_SIZE !== 0 || height % RANGE_SIZE !== 0) {
    throw new RangeError(`image ${width}x${height} is not a multiple of range size ${RANGE_SIZE}`);
  }
  const dGrid = domainGrid(width, height, params.domainStride);
  const nDomains = domainCount(dGrid);
  if (nDomains === 0) throw new RangeError(`no domains fit: image ${width}x${height}, domain 16`);
  if (params.domainStride % 2 !== 0) {
    // Odd strides break the half-image mapping (design D1); encodeAuto will fall back.
    throw new RangeError(`domainStride ${params.domainStride} must be even on the GPU path`);
  }
  const nRanges = rangeCount(rangeGrid(width, height));
  const hw = width / 2;
  const hh = height / 2;

  const limit = device.limits.maxComputeWorkgroupsPerDimension;
  const [hgx, hgy] = [Math.ceil(hw / 8), Math.ceil(hh / 8)];
  const [dgx, dgy] = grid2d(nDomains, 64, limit);
  const [rgx, rgy] = grid2d(nRanges, 64, limit);

  const paramsData: Params = {
    width,
    height,
    stride: params.domainStride,
    rangeCount: nRanges,
    domainCols: dGrid.cols,
    domainRows: dGrid.rows,
    sBits: DEFAULT_QUANT.sBits,
    oBits: DEFAULT_QUANT.oBits,
    dispatchX: 0, // unused before the search pass
    sMax: DEFAULT_QUANT.sMax,
  };
  const paramWords = packParams(paramsData);

  return withErrorScopes(device, async (): Promise<StatsIntermediates> => {
    const S = GPUBufferUsage.STORAGE;
    const paramBuf = device.createBuffer({
      label: "params",
      size: paramWords.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(paramBuf, 0, paramWords);

    const imageBuf = storage(device, width * height * 4, S | GPUBufferUsage.COPY_DST, "image");
    device.queue.writeBuffer(imageBuf, 0, plane.data as Float32Array<ArrayBuffer>);

    const halfBytes = hw * hh * 4;
    const domBytes = nDomains * 8;
    const rngBytes = nRanges * 8;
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

    // One staging buffer for the debug readback: [half | domainStats | rangeStats].
    const total = halfBytes + domBytes + rngBytes;
    const staging = device.createBuffer({
      label: "stats-staging",
      size: Math.max(16, total),
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    const enc = device.createCommandEncoder({ label: "stats" });
    // Separate passes: the stats passes read the half image the first one wrote.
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
    enc.copyBufferToBuffer(halfBuf, 0, staging, 0, halfBytes);
    enc.copyBufferToBuffer(domBuf, 0, staging, halfBytes, domBytes);
    enc.copyBufferToBuffer(rngBuf, 0, staging, halfBytes + domBytes, rngBytes);
    device.queue.submit([enc.finish()]);

    await staging.mapAsync(GPUMapMode.READ);
    const all = new Float32Array(staging.getMappedRange().slice(0, total));
    staging.unmap();
    for (const b of [paramBuf, imageBuf, halfBuf, domBuf, rngBuf, staging]) b.destroy();

    const hn = hw * hh;
    return {
      half: all.slice(0, hn),
      domainStats: all.slice(hn, hn + nDomains * 2),
      rangeStats: all.slice(hn + nDomains * 2, hn + nDomains * 2 + nRanges * 2),
      domainCount: nDomains,
      rangeCount: nRanges,
    };
  });
}

/** Map a thrown readback error to the `readback-failed` fallback (R1.8). */
export function readbackFailure(e: unknown): GpuFailure {
  return { ok: false, code: "readback-failed", message: e instanceof Error ? e.message : String(e) };
}
