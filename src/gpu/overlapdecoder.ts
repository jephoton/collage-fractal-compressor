/**
 * GPU overlapped decoder host code (adaptive-blocks spec, R12; design D10 to D12).
 *
 * `OverlapDecoder` owns four `GpuDecoder`s (one per shifted grid; decode.wgsl is
 * used unchanged) and one `blend.wgsl` pass that merges their current images
 * with the normalised tent weights of core `blendWeights` into `outputBuffer`.
 * Weights are uploaded once per `create`. A slider handler is `updateSO(four)`
 * then `step(m)`: m iterations on each grid (one submit per grid), then one
 * submit for the blend.
 *
 * Node-safe like decoder.ts: usage flags and shader stage are inlined constants.
 * Invalid input throws a RangeError; GPU problems are a `GpuFailure`.
 */
import { blendWeights, shiftedPlane, type OverlappedEncoding } from "../core/overlap";
import { makePlane, type Plane } from "../core/image";
import { toRealTransforms } from "../core/realdecode";
import { checkLimits } from "./buffers";
import { createGpuDecoder, type GpuDecoder } from "./decoder";
import { gpuLossFailure, withErrorScopes, type GpuFailure, type GpuSuccess, type ScopedResult } from "./device";
import {
  BLEND_GRIDS,
  BLEND_PARAMS_BYTES,
  BLEND_WG,
  blendOffsets,
  packBlendParams,
  packWeights,
  requiredOverlapLimits,
} from "./overlaplayout";
import blendSrc from "./shaders/blend.wgsl?raw";

// WebGPU spec constants, inlined so Node never needs the globals.
const USAGE = { MAP_READ: 0x1, COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80 } as const;
const MAP_READ = 0x1;
const STAGE_COMPUTE = 0x4;

export const BLEND_ENTRY_POINT = "blend";

/** Bind group layout of blend.wgsl: 0 uniform, 1 to 5 read-only storage, 6 read-write storage. */
export function blendBindGroupLayoutEntries(): GPUBindGroupLayoutEntry[] {
  const ro = { type: "read-only-storage" } as const;
  return [
    { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
    { binding: 1, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 2, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 3, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 4, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 5, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 6, visibility: STAGE_COMPUTE, buffer: { type: "storage" } },
  ];
}

export type CreateOverlapResult = { readonly ok: true; readonly decoder: OverlapDecoder } | GpuFailure;

function buf(device: GPUDevice, label: string, bytes: number, usage: number): GPUBuffer {
  return device.createBuffer({ label, size: Math.max(16, bytes), usage });
}

export class OverlapDecoder {
  private destroyed = false;

  /** @internal use `OverlapDecoder.create`. */
  constructor(
    private readonly gpu: GpuSuccess,
    private readonly grids: readonly GpuDecoder[],
    private readonly pipeline: GPUComputePipeline,
    private readonly layout: GPUBindGroupLayout,
    private readonly paramsBuf: GPUBuffer,
    private readonly weightsBuf: GPUBuffer,
    /** Blended image, outW * outH floats, usable as a storage buffer by later passes. */
    readonly outputBuffer: GPUBuffer,
    readonly width: number,
    readonly height: number,
    readonly zoom: number,
  ) {}

  /** Output canvas size: the photo size times the zoom. */
  get outputWidth(): number { return this.width * this.zoom; }
  get outputHeight(): number { return this.height * this.zoom; }

  /**
   * Check limits (D12), build four decoders and the blend resources, upload the
   * weights once. `start` is a photo-sized plane (default mid-grey 128).
   * Throws RangeErrors for invalid input.
   */
  static async create(
    gpu: GpuSuccess,
    enc: OverlappedEncoding,
    zoom: number,
    start?: Plane,
  ): Promise<CreateOverlapResult> {
    if (!Number.isInteger(zoom) || zoom < 1) throw new RangeError(`zoom must be an integer >= 1, got ${zoom}`);
    if (enc.grids.length !== BLEND_GRIDS || enc.shifts.length !== BLEND_GRIDS) {
      throw new RangeError(`an overlapped encoding needs ${BLEND_GRIDS} grids, got ${enc.grids.length}`);
    }
    const photoStart = start ?? makePlane(enc.width, enc.height, new Float32Array(enc.width * enc.height).fill(128));
    if (photoStart.width !== enc.width || photoStart.height !== enc.height) {
      throw new RangeError(`start is ${photoStart.width}x${photoStart.height} but the photo is ${enc.width}x${enc.height}`);
    }
    const lost = gpuLossFailure(gpu);
    if (lost) return lost;
    const maxT = Math.max(...enc.grids.map((g) => g.transforms[0]!.length));
    const short = checkLimits(requiredOverlapLimits(enc.width, enc.height, enc.pad, zoom, maxT), gpu.limits);
    if (short.length > 0) {
      return {
        ok: false,
        code: "limit-insufficient",
        message: `This GPU does not meet the limits the overlapped decoder needs (${short
          .map((s) => `${s.limit}: required ${s.required}, actual ${s.actual}`)
          .join("; ")}). Try a smaller image or a lower zoom.`,
        details: short,
      };
    }
    const weights = packWeights(blendWeights(enc, zoom)); // host work first: nothing allocated if it throws

    const grids: GpuDecoder[] = [];
    const cleanup = (): void => grids.forEach((d) => d.destroy());
    for (let g = 0; g < BLEND_GRIDS; g++) {
      const grid = enc.grids[g]!;
      const created = await createGpuDecoder(gpu, {
        width: grid.width,
        height: grid.height,
        transforms: toRealTransforms(grid),
        zoom,
        start: shiftedPlane(photoStart, enc.shifts[g]!, enc.pad),
      });
      if (!created.ok) {
        cleanup();
        return created;
      }
      grids.push(created.decoder);
    }

    const { device } = gpu;
    const outW = enc.width * zoom;
    const outH = enc.height * zoom;
    let made: { pipeline: GPUComputePipeline; layout: GPUBindGroupLayout; params: GPUBuffer; w: GPUBuffer; out: GPUBuffer } | null = null;
    const scoped = await withErrorScopes(device, () => {
      const layout = device.createBindGroupLayout({ label: "blend-layout", entries: blendBindGroupLayoutEntries() });
      const pipeline = device.createComputePipeline({
        label: "blend",
        layout: device.createPipelineLayout({ label: "blend-pipeline-layout", bindGroupLayouts: [layout] }),
        compute: { module: device.createShaderModule({ label: "blend.wgsl", code: blendSrc }), entryPoint: BLEND_ENTRY_POINT },
      });
      const params = buf(device, "blend-params", BLEND_PARAMS_BYTES, USAGE.UNIFORM | USAGE.COPY_DST);
      const w = buf(device, "blend-weights", weights.byteLength, USAGE.STORAGE | USAGE.COPY_DST);
      const out = buf(device, "blend-output", outW * outH * 4, USAGE.STORAGE | USAGE.COPY_SRC);
      device.queue.writeBuffer(
        params,
        0,
        packBlendParams({
          outW,
          outH,
          srcW: (enc.width + enc.pad) * zoom,
          offsets: blendOffsets(enc.shifts, zoom),
        }) as Uint32Array<ArrayBuffer>,
      );
      device.queue.writeBuffer(w, 0, weights as Float32Array<ArrayBuffer>);
      made = { pipeline, layout, params, w, out };
    });
    if (!scoped.ok) {
      cleanup();
      if (made) {
        const m = made as { params: GPUBuffer; w: GPUBuffer; out: GPUBuffer };
        m.params.destroy();
        m.w.destroy();
        m.out.destroy();
      }
      return scoped;
    }
    const m = made as unknown as { pipeline: GPUComputePipeline; layout: GPUBindGroupLayout; params: GPUBuffer; w: GPUBuffer; out: GPUBuffer };
    return {
      ok: true,
      decoder: new OverlapDecoder(gpu, grids, m.pipeline, m.layout, m.params, m.w, m.out, enc.width, enc.height, zoom),
    };
  }

  private live(): void {
    if (this.destroyed) throw new Error("OverlapDecoder is destroyed");
  }

  /** Iterations done since the last reset (every grid has done the same number). */
  get iteration(): number { this.live(); return this.grids[0]!.iteration; }

  /** Largest |s| over the four grids' current s/o. */
  get maxAbsS(): number { this.live(); return Math.max(...this.grids.map((d) => d.maxAbsS)); }

  /** One s/o array per grid (grid order of the encoding). Writes the four s/o buffers only (R3.7, D8). */
  updateSO(perGrid: readonly Float32Array[]): void {
    this.live();
    if (perGrid.length !== BLEND_GRIDS) throw new RangeError(`need ${BLEND_GRIDS} s/o arrays, got ${perGrid.length}`);
    perGrid.forEach((so, g) => {
      const need = 2 * this.grids[g]!.transformCount;
      if (so.length !== need) throw new RangeError(`grid ${g}: so needs ${need} floats (2 per transform), got ${so.length}`);
    });
    perGrid.forEach((so, g) => this.grids[g]!.updateSO(so));
  }

  /**
   * n iterations on each grid (one submit per grid), then one blend pass in its
   * own submit. Resolves with the wall-clock milliseconds of the whole step.
   */
  async step(n: number): Promise<ScopedResult<number>> {
    this.live();
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`n must be a non-negative integer, got ${n}`);
    const lost = gpuLossFailure(this.gpu);
    if (lost) return lost;
    const t0 = performance.now();
    // Sequential on purpose: each GpuDecoder.step owns its own error scope on the shared device.
    for (const d of this.grids) {
      const r = await d.step(n);
      if (!r.ok) return r;
    }
    const { device } = this.gpu;
    const blended = await withErrorScopes(device, async () => {
      // The current image buffers flip every iteration, so the bind group is rebuilt per step.
      const [a, b, c, e] = this.grids.map((d) => d.currentImage) as [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer];
      const group = device.createBindGroup({
        label: "blend-group",
        layout: this.layout,
        entries: [this.paramsBuf, a, b, c, e, this.weightsBuf, this.outputBuffer].map((buffer, binding) => ({
          binding,
          resource: { buffer },
        })),
      });
      const enc = device.createCommandEncoder({ label: "blend-step" });
      const pass = enc.beginComputePass({ label: "blend" });
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(this.outputWidth / BLEND_WG), Math.ceil(this.outputHeight / BLEND_WG));
      pass.end();
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
    });
    if (!blended.ok) return blended;
    return { ok: true, value: performance.now() - t0 };
  }

  /** The blended output as a Plane (one staging buffer, one `mapAsync`). Run `step` first. */
  async readback(): Promise<ScopedResult<Plane>> {
    this.live();
    const lost = gpuLossFailure(this.gpu);
    if (lost) return lost;
    const { device } = this.gpu;
    const w = this.outputWidth;
    const h = this.outputHeight;
    const bytes = w * h * 4;
    type Out = { readonly plane: Plane } | { readonly failure: GpuFailure };
    const scoped = await withErrorScopes(device, async (): Promise<Out> => {
      const staging = buf(device, "blend-staging", bytes, USAGE.MAP_READ | USAGE.COPY_DST);
      const enc = device.createCommandEncoder({ label: "blend-readback" });
      enc.copyBufferToBuffer(this.outputBuffer, 0, staging, 0, bytes);
      device.queue.submit([enc.finish()]);
      let out: Out;
      try {
        await staging.mapAsync(MAP_READ);
        const data = new Float32Array(staging.getMappedRange().slice(0, bytes));
        staging.unmap();
        out = { plane: makePlane(w, h, data) };
      } catch (e) {
        out = { failure: { ok: false, code: "readback-failed", message: e instanceof Error ? e.message : String(e) } };
      }
      staging.destroy();
      return out;
    });
    if (!scoped.ok) return scoped;
    return "failure" in scoped.value ? scoped.value.failure : { ok: true, value: scoped.value.plane };
  }

  /** Release every buffer and the four decoders. Later calls throw. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.grids.forEach((d) => d.destroy());
    this.paramsBuf.destroy();
    this.weightsBuf.destroy();
    this.outputBuffer.destroy();
  }
}
