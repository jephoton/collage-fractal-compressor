/**
 * Encode_Job (product-ui task 5.2; R2.1 to R2.4; design D4).
 *
 * GPU path: the adaptive quadtree encoder on the main thread, one plane at a time (Y, Cb, Cr for
 * colour), with the host refit yielding every ENCODE_YIELD_MS so the page stays responsive. Any
 * failure is returned as is: the GPU job never falls back to the CPU itself, because a CPU encode
 * at the GPU size (512) would take minutes on the main thread. The page re-prepares the photo at
 * the CPU size and calls `runCpuJob`, which encodes in a Web Worker that can be terminated.
 *
 * Imports no DOM and no shader module, so it runs in Node tests and inside the worker.
 */
import type { ColourEncoding, ColourPlanes } from "../../core/colour";
import type { Encoding } from "../../core/encoder";
import type { Plane } from "../../core/image";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree, type QuadtreeParams } from "../../core/quadtree";
import { gpuLossFailure, type GpuFailure, type GpuResult, type GpuSuccess } from "../../gpu/device";
import type { EncodeGpuOptions } from "../../gpu/encoder";
import type { QuadtreeEncodeSuccess } from "../../gpu/qtencoder";
import { ENCODE_YIELD_MS } from "./config";

export type EncodeRequest = { readonly kind: "grey"; readonly plane: Plane } | { readonly kind: "colour"; readonly planes: ColourPlanes };
export type EncodeOutput = { readonly kind: "grey"; readonly encoding: Encoding } | { readonly kind: "colour"; readonly encoding: ColourEncoding };

export type JobResult =
  | { readonly ok: true; readonly result: EncodeOutput; readonly ms: number; readonly adapter?: string }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly cancelled?: true };

/** The parts of a browser Worker the job uses (a fake in tests). */
export interface WorkerLike {
  postMessage(msg: EncodeRequest): void;
  terminate(): void;
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
}

export interface JobDeps {
  acquire(): Promise<GpuResult>;
  gpuEncode(gpu: GpuSuccess, plane: Plane, params: QuadtreeParams, options: EncodeGpuOptions): Promise<QuadtreeEncodeSuccess | GpuFailure>;
  makeWorker(): WorkerLike;
  clock(): number;
}

/** How long a failed encode waits for `device.lost` to settle before trusting the failure's own code. */
const LOSS_GRACE_MS = 100;

/**
 * The failure to report: `device-lost` if the device turns out to be lost, else `f`. A loss
 * mid-encode first shows up as a rejected `mapAsync` or a validation error, and `device.lost`
 * resolves a moment later, so a failure waits up to LOSS_GRACE_MS for it (found by the
 * device-loss probe, 2026-11-27). `device-lost` is session-wide, so later photos go to the CPU.
 */
async function lossOr(gpu: GpuSuccess, f: GpuFailure): Promise<GpuFailure> {
  if (f.code === "device-lost") return f;
  for (let waited = 0; !gpu.health.lost && waited < LOSS_GRACE_MS; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return gpuLossFailure(gpu) ?? f;
}

const CANCELLED: JobResult = { ok: false, cancelled: true, code: "cancelled", message: "Cancelled." };

/**
 * Encode on the GPU. Resolves with the encodings or the first failure; throws only RangeError (bad
 * input). With `signal`, an abort stops the encode at its next host turn or GPU pass (the encoder
 * frees its buffers) and resolves as cancelled; so does an abort that lands after the last plane.
 */
export async function runGpuJob(req: EncodeRequest, deps: JobDeps, signal?: AbortSignal): Promise<JobResult> {
  if (signal?.aborted) return CANCELLED;
  const gpu = await deps.acquire();
  if (signal?.aborted) return CANCELLED;
  if (!gpu.ok) return { ok: false, code: gpu.code, message: gpu.message };
  const t0 = deps.clock();
  const cancelled = Symbol("cancelled");
  const one = async (plane: Plane): Promise<Encoding | GpuFailure | typeof cancelled> => {
    try {
      const r = await deps.gpuEncode(gpu, plane, DEFAULT_QUADTREE_PARAMS, { yieldEvery: ENCODE_YIELD_MS, ...(signal ? { signal } : {}) });
      if (signal?.aborted) return cancelled;
      return r.ok ? r.encoding : await lossOr(gpu, r);
    } catch (e) {
      if (signal?.aborted) return cancelled;
      if (e instanceof RangeError) throw e;
      return lossOr(gpu, { ok: false, code: "validation-error", message: e instanceof Error ? e.message : String(e) });
    }
  };
  const isFailure = (x: Encoding | GpuFailure): x is GpuFailure => "ok" in x && x.ok === false;
  let result: EncodeOutput;
  if (req.kind === "grey") {
    const e = await one(req.plane);
    if (e === cancelled) return CANCELLED;
    if (isFailure(e)) return { ok: false, code: e.code, message: e.message };
    result = { kind: "grey", encoding: e };
  } else {
    const out: Encoding[] = [];
    for (const p of [req.planes.y, req.planes.cb, req.planes.cr]) {
      const e = await one(p);
      if (e === cancelled) return CANCELLED;
      if (isFailure(e)) return { ok: false, code: e.code, message: e.message };
      out.push(e);
    }
    const [y, cb, cr] = out as [Encoding, Encoding, Encoding];
    result = { kind: "colour", encoding: { width: y.width, height: y.height, y, cb, cr } };
  }
  return { ok: true, result, ms: deps.clock() - t0, adapter: gpu.adapter.label };
}

export type WorkerReply = ({ readonly ok: true } & EncodeOutput) | { readonly ok: false; readonly message: string };

/** The worker's whole job: the CPU quadtree on every plane. Never throws. */
export function handleEncodeRequest(req: EncodeRequest): WorkerReply {
  try {
    if (req.kind === "grey") return { ok: true, kind: "grey", encoding: encodeQuadtree(req.plane, DEFAULT_QUADTREE_PARAMS) };
    const [y, cb, cr] = [req.planes.y, req.planes.cb, req.planes.cr].map((p) => encodeQuadtree(p, DEFAULT_QUADTREE_PARAMS)) as [Encoding, Encoding, Encoding];
    return { ok: true, kind: "colour", encoding: { width: y.width, height: y.height, y, cb, cr } };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

export interface CpuJob {
  readonly promise: Promise<JobResult>;
  cancel(): void;
}

/** Encode on the CPU in a worker. `cancel` terminates it at once; the promise then resolves as cancelled. */
export function runCpuJob(req: EncodeRequest, deps: JobDeps): CpuJob {
  const worker = deps.makeWorker();
  const t0 = deps.clock();
  let settle!: (r: JobResult) => void;
  let done = false;
  const promise = new Promise<JobResult>((resolve) => {
    settle = (r) => {
      if (done) return;
      done = true;
      worker.terminate();
      resolve(r);
    };
  });
  worker.onmessage = (e: MessageEvent) => {
    const reply = e.data as WorkerReply;
    if (!reply.ok) {
      settle({ ok: false, code: "cpu-encode-failed", message: reply.message });
      return;
    }
    const result: EncodeOutput = reply.kind === "grey" ? { kind: "grey", encoding: reply.encoding } : { kind: "colour", encoding: reply.encoding };
    settle({ ok: true, result, ms: deps.clock() - t0 });
  };
  worker.onerror = (e: ErrorEvent) => settle({ ok: false, code: "worker-error", message: e.message || "The encoder worker stopped." });
  worker.postMessage(req);
  return { promise, cancel: () => settle({ ok: false, cancelled: true, code: "cancelled", message: "Cancelled." }) };
}
