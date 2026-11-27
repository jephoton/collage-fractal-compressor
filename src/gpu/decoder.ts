/**
 * GPU decoder host code (gpu-decoder spec, R8 to R13; design D3, D5, D8 to D11, D13).
 *
 * `GpuDecoder` owns the GPU resources between frames: params, range map,
 * transform geometry, s/o, and two ping-pong image buffers. A slider handler is
 * `updateSO(so)` then `step(m)`: the current image is kept (warm start).
 *
 * The shader (decode.wgsl) is author-owned. While its body is empty a step
 * writes nothing and the image stays at the UNWRITTEN sentinel; that is how
 * `probeDecodeShader` detects "waiting for author" (design D10).
 *
 * Node-safe: only WebGPU types are used at module level. Usage flags and the
 * shader stage are spec constants defined below instead of the browser globals,
 * so fake-device tests run under Vitest. The `?raw` shader import is handled by
 * Vite (and Vitest).
 *
 * Invalid input throws a RangeError (as `encodeGpu` does); every GPU problem is
 * a `GpuFailure` with a Fallback_Code.
 */
import type { Encoding } from "../core/encoder";
import { makePlane, type Plane } from "../core/image";
import type { Isometry } from "../core/isometry";
import { enlarge, toRealTransforms, type RealTransform } from "../core/realdecode";
import { checkLimits } from "./buffers";
import {
  buildRangeMap,
  canvasSize,
  DECODE_WG,
  packDecodeParams,
  packSO,
  packTransforms,
  PARAMS_BYTES,
  planCaptures,
  requiredDecodeLimits,
  SO_BYTES,
  TRANSFORM_BYTES,
  UNWRITTEN,
  validateTransforms,
} from "./decodelayout";
import {
  gpuLossFailure,
  withErrorScopes,
  type GpuFailure,
  type GpuSuccess,
  type ScopedResult,
} from "./device";
import decodeSrc from "./shaders/decode.wgsl?raw";

// WebGPU spec constants (GPUBufferUsage, GPUMapMode, GPUShaderStage), inlined so Node never needs the globals.
const USAGE = { MAP_READ: 0x1, COPY_SRC: 0x4, COPY_DST: 0x8, UNIFORM: 0x40, STORAGE: 0x80 } as const;
const MAP_READ = 0x1;
const STAGE_COMPUTE = 0x4;

export const DECODE_ENTRY_POINT = "decode_step";

/** The bind group layout of design D3 (group 0, bindings 0 to 5). Explicit, never `layout: "auto"` (D5). */
export function decodeBindGroupLayoutEntries(): GPUBindGroupLayoutEntry[] {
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

export interface GpuDecoderInit {
  /** Encoding size (not canvas size). */
  readonly width: number;
  readonly height: number;
  readonly transforms: readonly RealTransform[];
  readonly zoom: number;
  /** Start image, encoding size; enlarged by pixel repeat to canvas size. */
  readonly start: Plane;
}

export type CreateDecoderResult = { readonly ok: true; readonly decoder: GpuDecoder } | GpuFailure;

interface Resources {
  readonly zoom: number;
  readonly canvasW: number;
  readonly canvasH: number;
  readonly count: number;
  readonly params: GPUBuffer;
  readonly rangeMap: GPUBuffer;
  readonly transforms: GPUBuffer;
  readonly so: GPUBuffer;
  readonly images: readonly [GPUBuffer, GPUBuffer];
  readonly bindGroups: readonly [GPUBindGroup, GPUBindGroup];
  startCanvas: Plane;
  readonly sentinel: Float32Array;
}

function buf(device: GPUDevice, label: string, bytes: number, usage: number): GPUBuffer {
  return device.createBuffer({ label, size: Math.max(16, bytes), usage });
}

function readbackFailure(e: unknown): GpuFailure {
  return { ok: false, code: "readback-failed", message: e instanceof Error ? e.message : String(e) };
}

function checkZoom(zoom: number): void {
  if (!Number.isInteger(zoom) || zoom < 1) throw new RangeError(`zoom must be an integer >= 1, got ${zoom}`);
}

function limitFailure(shortfalls: ReturnType<typeof checkLimits>): GpuFailure {
  return {
    ok: false,
    code: "limit-insufficient",
    message: `This GPU does not meet the limits the decoder needs (${shortfalls
      .map((s) => `${s.limit}: required ${s.required}, actual ${s.actual}`)
      .join("; ")}). Try a smaller image or a lower zoom.`,
    details: shortfalls,
  };
}

function maxAbs(so: Float32Array): number {
  let m = 0;
  for (let i = 0; i < so.length; i += 2) m = Math.max(m, Math.abs(so[i]!));
  return m;
}

export class GpuDecoder {
  private res: Resources | null = null;
  private transformList: readonly RealTransform[];
  /** Packed words of the transform buffer as last written (null before the first allocation). */
  private packed: Uint32Array | null = null;
  /** Isos written by `updateIsos` over `transformList` (null when none). */
  private isoOverride: Uint8Array | null = null;
  private startPlane: Plane;
  private current: 0 | 1 = 0;
  private iter = 0;
  private sAbsMax = 0;

  /** @internal use `createGpuDecoder`. */
  constructor(
    private readonly gpu: GpuSuccess,
    private readonly pipeline: GPUComputePipeline,
    private readonly layout: GPUBindGroupLayout,
    readonly width: number,
    readonly height: number,
    transforms: readonly RealTransform[],
    start: Plane,
  ) {
    this.transformList = transforms;
    this.startPlane = start;
  }

  private get r(): Resources {
    if (!this.res) throw new Error("GpuDecoder is destroyed or not initialised");
    return this.res;
  }

  get zoom(): number { return this.r.zoom; }
  get canvasWidth(): number { return this.r.canvasW; }
  get canvasHeight(): number { return this.r.canvasH; }
  get transformCount(): number { return this.r.count; }
  /** Iterations done since the last reset. */
  get iteration(): number { return this.iter; }
  /** The buffer holding the current image (read-only accessor; it changes after each `step`). */
  get currentImage(): GPUBuffer { return this.r.images[this.current]; }
  /** Largest |s| of the current s/o; UIs can warn when it exceeds sMax (design D13). */
  get maxAbsS(): number { return this.sAbsMax; }

  /**
   * Build all canvas-dependent resources for (zoom, transforms) and swap them in
   * on success. On failure the previous resources stay. Throws RangeErrors.
   * @internal
   */
  async allocate(zoom: number, ts: readonly RealTransform[], start: Plane): Promise<ScopedResult<void>> {
    checkZoom(zoom);
    if (start.width !== this.width || start.height !== this.height) {
      throw new RangeError(`start is ${start.width}x${start.height} but the encoding is ${this.width}x${this.height}`);
    }
    validateTransforms(this.width, this.height, ts);
    const { width: cw, height: ch } = canvasSize(this.width, this.height, zoom);
    const lost = gpuLossFailure(this.gpu);
    if (lost) return lost;
    const short = checkLimits(requiredDecodeLimits(cw, ch, ts.length), this.gpu.limits);
    if (short.length > 0) return limitFailure(short);
    // Host-side validation and arrays (a RangeError here allocates nothing on the GPU).
    const rangeMap = buildRangeMap(this.width, this.height, ts, zoom);
    const startCanvas = enlarge(start, zoom);

    const { device } = this.gpu;
    let made: Resources | null = null;
    let packedT: Uint32Array | null = null;
    const scoped = await withErrorScopes(device, () => {
      const params = buf(device, "decode-params", PARAMS_BYTES, USAGE.UNIFORM | USAGE.COPY_DST);
      const rm = buf(device, "decode-rangeMap", rangeMap.byteLength, USAGE.STORAGE | USAGE.COPY_DST);
      const tr = buf(device, "decode-transforms", ts.length * TRANSFORM_BYTES, USAGE.STORAGE | USAGE.COPY_DST);
      const so = buf(device, "decode-so", ts.length * SO_BYTES, USAGE.STORAGE | USAGE.COPY_DST);
      const imgUsage = USAGE.STORAGE | USAGE.COPY_SRC | USAGE.COPY_DST;
      const a = buf(device, "decode-imageA", cw * ch * 4, imgUsage);
      const b = buf(device, "decode-imageB", cw * ch * 4, imgUsage);
      const soData = packSO(ts);
      const sentinel = new Float32Array(cw * ch).fill(UNWRITTEN);
      device.queue.writeBuffer(params, 0, packDecodeParams({ canvasW: cw, canvasH: ch, zoom, transformCount: ts.length }) as Uint32Array<ArrayBuffer>);
      device.queue.writeBuffer(rm, 0, rangeMap as Uint32Array<ArrayBuffer>);
      packedT = packTransforms(ts);
      device.queue.writeBuffer(tr, 0, packedT as Uint32Array<ArrayBuffer>);
      device.queue.writeBuffer(so, 0, soData as Float32Array<ArrayBuffer>);
      device.queue.writeBuffer(a, 0, startCanvas.data as Float32Array<ArrayBuffer>);
      device.queue.writeBuffer(b, 0, sentinel as Float32Array<ArrayBuffer>);
      const group = (prev: GPUBuffer, next: GPUBuffer, label: string): GPUBindGroup =>
        device.createBindGroup({
          label,
          layout: this.layout,
          entries: [params, rm, tr, so, prev, next].map((buffer, binding) => ({ binding, resource: { buffer } })),
        });
      made = {
        zoom, canvasW: cw, canvasH: ch, count: ts.length,
        params, rangeMap: rm, transforms: tr, so,
        images: [a, b],
        bindGroups: [group(a, b, "decode-A-to-B"), group(b, a, "decode-B-to-A")],
        startCanvas, sentinel,
      };
      this.sAbsMax = maxAbs(soData);
    });
    if (!scoped.ok) {
      if (made) this.destroyResources(made);
      return scoped;
    }
    if (this.res) this.destroyResources(this.res);
    this.res = made;
    this.transformList = ts;
    this.packed = packedT;
    this.isoOverride = null;
    this.startPlane = start;
    this.current = 0;
    this.iter = 0;
    return { ok: true, value: undefined };
  }

  private destroyResources(r: Resources): void {
    for (const b of [r.params, r.rangeMap, r.transforms, r.so, ...r.images]) b.destroy();
  }

  /** Rewrite ONLY the s/o buffer (one `writeBuffer`); the image is untouched (R3.7, D8). */
  updateSO(so: Float32Array): void {
    const r = this.r;
    if (so.length !== 2 * r.count) {
      throw new RangeError(`so needs ${2 * r.count} floats (2 per transform), got ${so.length}`);
    }
    this.gpu.device.queue.writeBuffer(r.so, 0, so as Float32Array<ArrayBuffer>);
    this.sAbsMax = maxAbs(so);
  }

  /**
   * Rewrite ONLY the transform buffer (one `writeBuffer`) for isometry effects. Geometry
   * (rx, ry, size, dx, dy) must equal the current one; only `iso` may change. The range
   * map, image and iteration count are untouched.
   */
  updateTransforms(ts: readonly RealTransform[]): void {
    const r = this.r;
    if (ts.length !== r.count) throw new RangeError(`updateTransforms needs ${r.count} transforms, got ${ts.length}`);
    const cur = this.transformList;
    ts.forEach((t, i) => {
      const c = cur[i]!;
      for (const f of ["rx", "ry", "size", "dx", "dy"] as const) {
        if (t[f] !== c[f]) throw new RangeError(`transform ${i}: ${f} changed (${c[f]} to ${t[f]}); only iso may change`);
      }
    });
    validateTransforms(this.width, this.height, ts);
    const packed = packTransforms(ts);
    this.gpu.device.queue.writeBuffer(r.transforms, 0, packed as Uint32Array<ArrayBuffer>);
    this.transformList = ts;
    this.packed = packed;
    this.isoOverride = null;
  }

  /**
   * Rewrite only the iso word of every transform (one `writeBuffer`), for an animated kaleidoscope.
   * Unlike `updateTransforms` there is no geometry check or repack: the packed words are kept and
   * word 5 of each transform is patched. The isos persist through `setZoom` until the next
   * `updateTransforms` or `setTransforms`.
   */
  updateIsos(isos: ArrayLike<number>): void {
    const r = this.r;
    if (isos.length !== r.count) throw new RangeError(`updateIsos needs ${r.count} isos, got ${isos.length}`);
    for (let i = 0; i < isos.length; i++) {
      const v = isos[i]!;
      if (!Number.isInteger(v) || v < 0 || v > 7) throw new RangeError(`iso ${i} must be an integer 0..7, got ${v}`);
    }
    const packed = (this.packed ??= packTransforms(this.effectiveTransforms()));
    for (let i = 0; i < isos.length; i++) packed[6 * i + 5] = isos[i]!;
    this.gpu.device.queue.writeBuffer(r.transforms, 0, packed as Uint32Array<ArrayBuffer>);
    this.isoOverride = Uint8Array.from(isos);
  }

  /** The transforms the buffer holds: the list with any `updateIsos` isos written in. */
  private effectiveTransforms(): readonly RealTransform[] {
    const o = this.isoOverride;
    return o ? this.transformList.map((t, i) => ({ ...t, iso: o[i] as Isometry })) : this.transformList;
  }

  /** The live transform buffer (replaced by `setZoom` and `setTransforms`). */
  get transformBuffer(): GPUBuffer { return this.r.transforms; }
  /** Both ping-pong image buffers (replaced by `setZoom` and `setTransforms`); lets hosts pre-build bind groups. */
  get imageBuffers(): readonly [GPUBuffer, GPUBuffer] { return this.r.images; }
  /** The live s/o buffer (replaced by `setZoom` and `setTransforms`). */
  get soBuffer(): GPUBuffer { return this.r.so; }

  /** New geometry and s/o at the same canvas size; rebuilds the range map. Resets the image. */
  setTransforms(ts: readonly RealTransform[]): Promise<ScopedResult<void>> {
    return this.allocate(this.r.zoom, ts, this.startPlane);
  }

  /** Reallocate for zoom k and reset the image from the stored start. */
  async setZoom(k: number): Promise<ScopedResult<void>> {
    checkZoom(k);
    return this.allocate(k, this.effectiveTransforms(), this.startPlane);
  }

  /** Cold start: upload the (optionally new) start image, enlarged; image 1 gets the sentinel again. */
  reset(start?: Plane): void {
    const r = this.r;
    let canvas = r.startCanvas;
    if (start) {
      if (start.width !== this.width || start.height !== this.height) {
        throw new RangeError(`start is ${start.width}x${start.height} but the encoding is ${this.width}x${this.height}`);
      }
      this.startPlane = start;
      canvas = enlarge(start, r.zoom);
      r.startCanvas = canvas;
    }
    const q = this.gpu.device.queue;
    q.writeBuffer(r.images[0], 0, canvas.data as Float32Array<ArrayBuffer>);
    q.writeBuffer(r.images[1], 0, r.sentinel as Float32Array<ArrayBuffer>);
    this.current = 0;
    this.iter = 0;
  }

  /** Record n iterations (one compute pass each, alternating bind groups) and flip `current`. */
  private recordPasses(enc: GPUCommandEncoder, n: number): void {
    const r = this.r;
    const gx = Math.ceil(r.canvasW / DECODE_WG);
    const gy = Math.ceil(r.canvasH / DECODE_WG);
    for (let i = 0; i < n; i++) {
      const pass = enc.beginComputePass({ label: `decode-iteration-${this.iter + 1}` });
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, r.bindGroups[this.current]);
      pass.dispatchWorkgroups(gx, gy);
      pass.end();
      this.current = this.current === 0 ? 1 : 0;
      this.iter++;
    }
  }

  /**
   * n iterations in one command encoder and one submit. Resolves with the
   * wall-clock milliseconds from submit to `onSubmittedWorkDone` (no readback).
   */
  async step(n: number): Promise<ScopedResult<number>> {
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`n must be a non-negative integer, got ${n}`);
    void this.r; // throws if destroyed
    const lost = gpuLossFailure(this.gpu);
    if (lost) return lost;
    const { device } = this.gpu;
    return withErrorScopes(device, async () => {
      const enc = device.createCommandEncoder({ label: "decode-step" });
      this.recordPasses(enc, n);
      const t0 = performance.now();
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
      return performance.now() - t0;
    });
  }

  /** The current image as a Plane (one staging buffer, one `mapAsync`). */
  async readback(): Promise<ScopedResult<Plane>> {
    const r = this.r;
    const lost = gpuLossFailure(this.gpu);
    if (lost) return lost;
    const { device } = this.gpu;
    const bytes = r.canvasW * r.canvasH * 4;
    type Out = { readonly plane: Plane } | { readonly failure: GpuFailure };
    const scoped = await withErrorScopes(device, async (): Promise<Out> => {
      const staging = buf(device, "decode-staging", bytes, USAGE.MAP_READ | USAGE.COPY_DST);
      const enc = device.createCommandEncoder({ label: "decode-readback" });
      enc.copyBufferToBuffer(r.images[this.current], 0, staging, 0, bytes);
      device.queue.submit([enc.finish()]);
      let out: Out;
      try {
        await staging.mapAsync(MAP_READ);
        const data = new Float32Array(staging.getMappedRange().slice(0, bytes));
        staging.unmap();
        out = { plane: makePlane(r.canvasW, r.canvasH, data) };
      } catch (e) {
        out = { failure: readbackFailure(e) };
      }
      staging.destroy();
      return out;
    });
    if (!scoped.ok) return scoped;
    return "failure" in scoped.value ? scoped.value.failure : { ok: true, value: scoped.value.plane };
  }

  /**
   * Chosen iterates, counted from a reset (0 = enlarged start). Resets, runs up
   * to the largest requested iterate in one command encoder, copies each kept
   * iterate into one staging buffer, one `mapAsync`. Iterate 0 is produced on
   * the host without the shader (R12.3). Leaves the decoder at the last iterate.
   */
  async capture(iterations: readonly number[]): Promise<ScopedResult<Map<number, Plane>>> {
    const r = this.r;
    const bytes = r.canvasW * r.canvasH * 4;
    planCaptures(iterations, bytes); // validates the request
    const wanted = planCaptures(iterations.filter((i) => i > 0), bytes);
    const out = new Map<number, Plane>();
    if (iterations.includes(0)) out.set(0, makePlane(r.canvasW, r.canvasH, Float32Array.from(r.startCanvas.data)));
    this.reset();
    if (wanted.slots.length === 0) return { ok: true, value: out };
    const lost = gpuLossFailure(this.gpu);
    if (lost) return lost;
    const short = checkLimits({ maxBufferSize: wanted.totalBytes }, this.gpu.limits);
    if (short.length > 0) return limitFailure(short);

    const { device } = this.gpu;
    type Out = { readonly words: Float32Array } | { readonly failure: GpuFailure };
    const scoped = await withErrorScopes(device, async (): Promise<Out> => {
      const staging = buf(device, "decode-capture-staging", wanted.totalBytes, USAGE.MAP_READ | USAGE.COPY_DST);
      const enc = device.createCommandEncoder({ label: "decode-capture" });
      let done = 0;
      for (const slot of wanted.slots) {
        this.recordPasses(enc, slot.iteration - done);
        done = slot.iteration;
        enc.copyBufferToBuffer(r.images[this.current], 0, staging, slot.offset, bytes);
      }
      device.queue.submit([enc.finish()]);
      let res: Out;
      try {
        await staging.mapAsync(MAP_READ);
        const words = new Float32Array(staging.getMappedRange().slice(0, wanted.totalBytes));
        staging.unmap();
        res = { words };
      } catch (e) {
        res = { failure: readbackFailure(e) };
      }
      staging.destroy();
      return res;
    });
    if (!scoped.ok) return scoped;
    if ("failure" in scoped.value) return scoped.value.failure;
    const per = r.canvasW * r.canvasH;
    for (const slot of wanted.slots) {
      const from = slot.offset / 4;
      out.set(slot.iteration, makePlane(r.canvasW, r.canvasH, scoped.value.words.slice(from, from + per)));
    }
    return { ok: true, value: out };
  }

  /** Release every buffer. Later calls throw. */
  destroy(): void {
    if (this.res) this.destroyResources(this.res);
    this.res = null;
  }
}

/**
 * Create the pipeline (explicit layouts) and the decoder's buffers.
 * Throws RangeErrors for invalid input; GPU problems come back as a `GpuFailure`.
 */
export async function createGpuDecoder(gpu: GpuSuccess, init: GpuDecoderInit): Promise<CreateDecoderResult> {
  checkZoom(init.zoom);
  if (init.start.width !== init.width || init.start.height !== init.height) {
    throw new RangeError(`start is ${init.start.width}x${init.start.height} but the encoding is ${init.width}x${init.height}`);
  }
  validateTransforms(init.width, init.height, init.transforms);
  const lost = gpuLossFailure(gpu);
  if (lost) return lost;
  const { device } = gpu;

  let made: { pipeline: GPUComputePipeline; layout: GPUBindGroupLayout } | null = null;
  const scoped = await withErrorScopes(device, () => {
    const layout = device.createBindGroupLayout({ label: "decode-layout", entries: decodeBindGroupLayoutEntries() });
    const pipeline = device.createComputePipeline({
      label: "decode",
      layout: device.createPipelineLayout({ label: "decode-pipeline-layout", bindGroupLayouts: [layout] }),
      compute: { module: device.createShaderModule({ label: "decode.wgsl", code: decodeSrc }), entryPoint: DECODE_ENTRY_POINT },
    });
    made = { pipeline, layout };
  });
  if (!scoped.ok) return scoped;

  const m = made as unknown as { pipeline: GPUComputePipeline; layout: GPUBindGroupLayout };
  const decoder = new GpuDecoder(gpu, m.pipeline, m.layout, init.width, init.height, init.transforms, init.start);
  const r = await decoder.allocate(init.zoom, init.transforms, init.start);
  if (!r.ok) return r;
  return { ok: true, decoder };
}

export interface DecodeGpuOptions {
  /** Iterates to capture (counted from the start; 0 = enlarged start). */
  readonly capture?: readonly number[];
}

export type DecodeGpuResult =
  | {
      readonly ok: true;
      readonly plane: Plane;
      readonly captured?: ReadonlyMap<number, Plane>;
      /** Milliseconds of the stepping (submit to onSubmittedWorkDone); null when captured. */
      readonly stepMs: number | null;
    }
  | GpuFailure;

/** One-shot decode of an encoding's quantised codes (channel 0) on the GPU. */
export async function decodeGpu(
  gpu: GpuSuccess,
  encoding: Encoding,
  start: Plane,
  zoom: number,
  iterations: number,
  options: DecodeGpuOptions = {},
): Promise<DecodeGpuResult> {
  if (!Number.isInteger(iterations) || iterations < 0) {
    throw new RangeError(`iterations must be a non-negative integer, got ${iterations}`);
  }
  const created = await createGpuDecoder(gpu, {
    width: encoding.width,
    height: encoding.height,
    transforms: toRealTransforms(encoding),
    zoom,
    start,
  });
  if (!created.ok) return created;
  const d = created.decoder;
  try {
    if (options.capture) {
      const cap = await d.capture([...options.capture, iterations]);
      if (!cap.ok) return cap;
      return { ok: true, plane: cap.value.get(iterations)!, captured: cap.value, stepMs: null };
    }
    const stepped = await d.step(iterations);
    if (!stepped.ok) return stepped;
    const read = await d.readback();
    if (!read.ok) return read;
    return { ok: true, plane: read.value, stepMs: stepped.value };
  } finally {
    d.destroy();
  }
}

export type ProbeResult =
  | { readonly implemented: true }
  | { readonly implemented: false; readonly reason: string; readonly failure?: GpuFailure };

export const PROBE_EMPTY_REASON = "decode.wgsl body is empty or incomplete";

/**
 * Decode a 16x16 flat image for one iteration. `implemented` only if every
 * pixel is finite and in [0, 255], i.e. none keeps the UNWRITTEN sentinel (D10).
 */
export async function probeDecodeShader(gpu: GpuSuccess): Promise<ProbeResult> {
  const flat = makePlane(16, 16, new Float32Array(256).fill(128));
  const transforms: RealTransform[] = [];
  for (const ry of [0, 8]) {
    for (const rx of [0, 8]) transforms.push({ rx, ry, size: 8, dx: 0, dy: 0, iso: 0, s: 0.5, o: 10 });
  }
  const fail = (failure: GpuFailure): ProbeResult => ({ implemented: false, reason: failure.message, failure });
  const created = await createGpuDecoder(gpu, { width: 16, height: 16, transforms, zoom: 1, start: flat });
  if (!created.ok) return fail(created);
  const d = created.decoder;
  try {
    const stepped = await d.step(1);
    if (!stepped.ok) return fail(stepped);
    const read = await d.readback();
    if (!read.ok) return fail(read);
    for (const v of read.value.data) {
      if (!Number.isFinite(v) || v < 0 || v > 255) return { implemented: false, reason: PROBE_EMPTY_REASON };
    }
    return { implemented: true };
  } finally {
    d.destroy();
  }
}
