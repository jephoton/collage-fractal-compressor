/**
 * Scale-ladder host code (effects spec task 10.3; design D10 to D12; R10.3 to R10.5, R10.7).
 *
 * `LadderView` renders a window of the level-L canvas into one f32 buffer, reading the
 * decoder's zoom-1 image in place. Two bind groups, one per decoder ping-pong image,
 * are built up front; `run` picks the one that reads `decoder.currentImage`, so a
 * `step` never needs a copy. Layouts are explicit (never "auto").
 *
 * Node-safe: usage flags and shader stages are spec constants, as in decoder.ts.
 * Invalid input throws RangeError; every GPU problem is a `GpuFailure`.
 */
import { makePlane, type Plane } from "../core/image";
import type { RealTransform } from "../core/realdecode";
import { checkLimits } from "./buffers";
import { TRANSFORM_BYTES } from "./decodelayout";
import { gpuLossFailure, withErrorScopes, type GpuFailure, type GpuSuccess, type ScopedResult } from "./device";
import type { GpuDecoder } from "./decoder";
import {
  buildCellMap,
  ladderDispatch,
  LADDER_PARAMS_BYTES,
  packLadderParams,
  requiredLadderLimits,
} from "./ladderlayout";
import ladderSrc from "./shaders/ladder.wgsl?raw";

const USAGE = { MAP_READ: 0x1, COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80 } as const;
const MAP_READ = 0x1;
const STAGE_COMPUTE = 0x4;

export const LADDER_ENTRY_POINT = "ladder";
const LEVEL_MAX = 10;

/** Bind group layout of ladder.wgsl (group 0, bindings 0 to 5). */
export function ladderBindGroupLayoutEntries(): GPUBindGroupLayoutEntry[] {
  const ro = { type: "read-only-storage" } as const;
  return [
    { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
    { binding: 1, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 2, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 3, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 4, visibility: STAGE_COMPUTE, buffer: ro },
    { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: "storage" } },
  ];
}

export interface LadderRun {
  /** Level L, 0 to 10. */
  readonly L: number;
  readonly ox: number;
  readonly oy: number;
  readonly outW: number;
  readonly outH: number;
  /** zoom * 64, integer. */
  readonly z64: number;
  /** 0 (default) luma; 1 for a half-size chroma plane read at the luma window position (colour spec D3). */
  readonly shift?: 0 | 1;
}

export type CreateLadderResult = { readonly ok: true; readonly ladder: LadderView } | GpuFailure;

function buf(device: GPUDevice, label: string, bytes: number, usage: number): GPUBuffer {
  return device.createBuffer({ label, size: Math.max(16, bytes), usage });
}

function limitFailure(shortfalls: ReturnType<typeof checkLimits>): GpuFailure {
  return {
    ok: false,
    code: "limit-insufficient",
    message: `This GPU does not meet the limits the ladder view needs (${shortfalls
      .map((s) => `${s.limit}: required ${s.required}, actual ${s.actual}`)
      .join("; ")}). Try a smaller image or a smaller view.`,
    details: shortfalls,
  };
}

export class LadderView {
  private out: GPUBuffer;
  private outW = 1;
  private outH = 1;
  private groups: readonly [GPUBindGroup, GPUBindGroup];
  private boundTransforms: GPUBuffer;
  private destroyed = false;

  private constructor(
    private readonly gpu: GpuSuccess,
    private readonly decoder: GpuDecoder,
    private readonly pipeline: GPUComputePipeline,
    private readonly layout: GPUBindGroupLayout,
    private readonly params: GPUBuffer,
    private readonly cellMap: GPUBuffer,
    private readonly cellsPerRow: number,
    private readonly count: number,
  ) {
    this.out = buf(gpu.device, "ladder-out", 4, USAGE.STORAGE | USAGE.COPY_SRC);
    this.boundTransforms = decoder.transformBuffer;
    this.groups = this.makeGroups(this.out);
  }

  /** Both bind groups for the current decoder buffers and the given output. */
  private makeGroups(out: GPUBuffer): readonly [GPUBindGroup, GPUBindGroup] {
    const d = this.decoder;
    const make = (image: GPUBuffer, label: string): GPUBindGroup =>
      this.gpu.device.createBindGroup({
        label,
        layout: this.layout,
        entries: [this.params, this.cellMap, d.transformBuffer, d.soBuffer, image, out].map((buffer, binding) => ({
          binding,
          resource: { buffer },
        })),
      });
    const [a, b] = d.imageBuffers;
    return [make(a, "ladder-reads-A"), make(b, "ladder-reads-B")];
  }

  static async create(
    gpu: GpuSuccess,
    decoder: GpuDecoder,
    ts: readonly RealTransform[],
  ): Promise<CreateLadderResult> {
    if (decoder.zoom !== 1) throw new RangeError(`LadderView reads the zoom-1 decoder image, got zoom ${decoder.zoom}`);
    if (ts.length !== decoder.transformCount) {
      throw new RangeError(`expected ${decoder.transformCount} transforms, got ${ts.length}`);
    }
    const { width, height } = decoder;
    const cellMapData = buildCellMap(width, height, ts); // RangeError on bad tiling, before any GPU work
    const lost = gpuLossFailure(gpu);
    if (lost) return lost;
    const short = checkLimits(requiredLadderLimits(width, height, ts.length, 1, 1), gpu.limits);
    if (short.length > 0) return limitFailure(short);

    const { device } = gpu;
    let made: LadderView | null = null;
    const scoped = await withErrorScopes(device, () => {
      const layout = device.createBindGroupLayout({ label: "ladder-layout", entries: ladderBindGroupLayoutEntries() });
      const pipeline = device.createComputePipeline({
        label: "ladder",
        layout: device.createPipelineLayout({ label: "ladder-pipeline-layout", bindGroupLayouts: [layout] }),
        compute: { module: device.createShaderModule({ label: "ladder.wgsl", code: ladderSrc }), entryPoint: LADDER_ENTRY_POINT },
      });
      const params = buf(device, "ladder-params", LADDER_PARAMS_BYTES, USAGE.UNIFORM | USAGE.COPY_DST);
      const cellMap = buf(device, "ladder-cellMap", cellMapData.byteLength, USAGE.STORAGE | USAGE.COPY_DST);
      device.queue.writeBuffer(cellMap, 0, cellMapData as Uint32Array<ArrayBuffer>);
      made = new LadderView(gpu, decoder, pipeline, layout, params, cellMap, Math.ceil(width / 4), ts.length);
    });
    if (!scoped.ok) {
      (made as LadderView | null)?.destroy();
      return scoped;
    }
    return { ok: true, ladder: made as unknown as LadderView };
  }

  private assertLive(): void {
    if (this.destroyed) throw new Error("LadderView is destroyed");
  }

  /** The f32 output buffer (outW x outH). Replaced by a successful `resize`. */
  get output(): GPUBuffer { this.assertLive(); return this.out; }
  get outputWidth(): number { return this.outW; }
  get outputHeight(): number { return this.outH; }

  /**
   * Allocate the output for outW x outH. On failure the old output stays.
   * Throws RangeError for a non-positive or non-integer size.
   */
  async resize(outW: number, outH: number): Promise<ScopedResult<void>> {
    this.assertLive();
    ladderDispatch(outW, outH); // validates
    const lost = gpuLossFailure(this.gpu);
    if (lost) return lost;
    const { width, height } = this.decoder;
    const short = checkLimits(requiredLadderLimits(width, height, this.count, outW, outH), this.gpu.limits);
    if (short.length > 0) return limitFailure(short);
    const { device } = this.gpu;
    let made: GPUBuffer | null = null;
    const scoped = await withErrorScopes(device, () => {
      made = buf(device, "ladder-out", outW * outH * 4, USAGE.STORAGE | USAGE.COPY_SRC);
    });
    if (!scoped.ok) {
      (made as GPUBuffer | null)?.destroy();
      return scoped;
    }
    const next = made as unknown as GPUBuffer;
    this.out.destroy();
    this.out = next;
    this.outW = outW;
    this.outH = outH;
    this.groups = this.makeGroups(next);
    this.boundTransforms = this.decoder.transformBuffer;
    return { ok: true, value: undefined };
  }

  /** Record one compute dispatch reading `decoder.currentImage`. Throws RangeError for L > 10 or a bad window. */
  run(enc: GPUCommandEncoder, p: LadderRun): void {
    this.assertLive();
    if (!Number.isInteger(p.L) || p.L < 0 || p.L > LEVEL_MAX) throw new RangeError(`L must be an integer in [0, ${LEVEL_MAX}], got ${p.L}`);
    if (p.outW > this.outW || p.outH > this.outH) {
      throw new RangeError(`window ${p.outW}x${p.outH} exceeds the allocated output ${this.outW}x${this.outH}; call resize first`);
    }
    const { x, y } = ladderDispatch(p.outW, p.outH);
    const { width, height } = this.decoder;
    const words = packLadderParams({
      width, height, level: p.L, ox: p.ox, oy: p.oy, outW: p.outW, outH: p.outH, z64: p.z64,
      cellsPerRow: this.cellsPerRow, baseW: this.decoder.canvasWidth, shift: p.shift ?? 0,
    });
    if (this.decoder.transformBuffer !== this.boundTransforms) {
      this.groups = this.makeGroups(this.out);
      this.boundTransforms = this.decoder.transformBuffer;
    }
    this.gpu.device.queue.writeBuffer(this.params, 0, words as Uint32Array<ArrayBuffer>);
    const group = this.decoder.currentImage === this.decoder.imageBuffers[0] ? this.groups[0] : this.groups[1];
    const pass = enc.beginComputePass({ label: `ladder-L${p.L}` });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(x, y);
    pass.end();
  }

  /** The output as a Plane (one staging buffer, one `mapAsync`). */
  async readback(): Promise<ScopedResult<Plane>> {
    this.assertLive();
    const lost = gpuLossFailure(this.gpu);
    if (lost) return lost;
    const { device } = this.gpu;
    const bytes = this.outW * this.outH * 4;
    const [w, h, src] = [this.outW, this.outH, this.out];
    type Out = { readonly plane: Plane } | { readonly failure: GpuFailure };
    const scoped = await withErrorScopes(device, async (): Promise<Out> => {
      const staging = buf(device, "ladder-staging", bytes, USAGE.MAP_READ | USAGE.COPY_DST);
      const enc = device.createCommandEncoder({ label: "ladder-readback" });
      enc.copyBufferToBuffer(src, 0, staging, 0, bytes);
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

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const b of [this.out, this.params, this.cellMap]) b.destroy();
  }
}

export { TRANSFORM_BYTES as LADDER_TRANSFORM_BYTES };
