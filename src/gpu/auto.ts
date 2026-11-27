/**
 * `encodeAuto` (design D9, requirements R2 and R10): encode on the GPU when
 * possible, otherwise on the CPU, and say which backend ran and why.
 *
 * Pure with respect to WebGPU globals: this file only imports WebGPU *types*
 * and `device.ts`, so it loads in Node. The real GPU encoder (`encodeGpu`, which
 * imports `?raw` shaders) is loaded lazily by a dynamic import, and only when no
 * `encode` function is injected. Tests inject fakes for acquisition, encoding
 * and the clock.
 *
 * Device reuse: acquire the device ONCE and pass it as `options.gpu` for every
 * encode (the /selftest page does this). If `options.gpu` is omitted, each call
 * acquires its own device through `options.acquire` (default `requestGpuDevice`),
 * which is correct but slow; use it for one-off calls only.
 *
 * Device loss (R1.6): a lost device stays in the `GpuSuccess` you pass in, so
 * every later call returns `fallback.code === "device-lost"` and runs on the CPU.
 *
 * Invalid input (size not a multiple of 8, no domain fits) throws the CPU
 * encoder's RangeError (R2.4). It is never a reason to fall back: on the GPU
 * path `encodeGpu` throws it, on every fallback path `encodeGrey` throws it.
 */
import { DEFAULT_ENCODE_PARAMS, encodeGrey, type EncodeParams, type Encoding } from "../core/encoder";
import type { Plane } from "../core/image";
import {
  gpuLossFailure,
  requestGpuDevice,
  type AdapterSummary,
  type FallbackCode,
  type GpuFailure,
  type GpuResult,
  type GpuSuccess,
} from "./device";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree, type QuadtreeParams } from "../core/quadtree";
import type { EncodeGpuOptions, GpuEncodeResult } from "./encoder";
import type { QuadtreeEncodeSuccess, QuadtreeLevelReport } from "./qtencoder";

/** Every Fallback_Code, for `?forceFallback=` validation. Kept in sync with `FallbackCode` by the type check below. */
export const FALLBACK_CODES = [
  "no-webgpu",
  "no-adapter",
  "device-request-failed",
  "limit-insufficient",
  "unsupported-params",
  "device-lost",
  "validation-error",
  "readback-failed",
] as const satisfies readonly FallbackCode[];

// Compile-time check: fails to type-check if a FallbackCode is missing from the list above.
type _AllCodesListed = Exclude<FallbackCode, (typeof FALLBACK_CODES)[number]> extends never ? true : never;
export const _allCodesListed: _AllCodesListed = true;

export function isFallbackCode(s: string | null | undefined): s is FallbackCode {
  return (FALLBACK_CODES as readonly string[]).includes(s ?? "");
}

export interface EncodeTimings {
  /** Wall clock of the GPU encode (upload to Transform[], including readback and host refit); null if the GPU did not encode. */
  readonly gpuMs: number | null;
  /** Wall clock of `encodeGrey`; null if the CPU did not encode. Never summed with gpuMs. */
  readonly cpuMs: number | null;
}

export interface GpuEncodeDetail {
  readonly unresolvedBlocks: number;
  readonly dispatches: number;
  readonly deviceMs: number;
  readonly hostMs: number;
}

export interface AutoEncodeResult {
  readonly encoding: Encoding;
  readonly backend: "gpu" | "cpu";
  /** Present only when the CPU ran because the GPU path could not (R2.1, R2.2, R2.6). */
  readonly fallback?: { readonly code: FallbackCode; readonly message: string };
  readonly timings: EncodeTimings;
  /** Present only when backend is "gpu". For adaptive encodes the sums over the levels. */
  readonly gpuDetail?: GpuEncodeDetail;
  /** Present only for an adaptive GPU encode: the per-level report. */
  readonly levels?: readonly QuadtreeLevelReport[];
  readonly environment: { readonly adapter?: AdapterSummary; readonly userAgent: string };
}

export type GpuEncodeFn = (
  gpu: GpuSuccess,
  plane: Plane,
  params: EncodeParams,
  options: EncodeGpuOptions,
) => Promise<GpuEncodeResult>;

export type GpuQuadtreeFn = (
  gpu: GpuSuccess,
  plane: Plane,
  params: QuadtreeParams,
  options: EncodeGpuOptions,
) => Promise<QuadtreeEncodeSuccess | GpuFailure>;

export interface AutoEncodeOptions {
  /**
   * Adaptive blocks (16/8/4 quadtree). `true` uses `DEFAULT_QUADTREE_PARAMS`; an
   * object gives the parameters (the `params` argument is then ignored). The
   * GPU path runs `encodeGpuQuadtree`; every failure path runs the CPU
   * `encodeQuadtree` with the same fallback code (D13). Omitted: unchanged.
   */
  readonly adaptive?: boolean | QuadtreeParams;
  /** Default: `encodeGpuQuadtree`, imported lazily. Tests inject a fake. */
  readonly encodeQuadtreeGpu?: GpuQuadtreeFn;
  /** An already-acquired device (preferred: acquire once, reuse). */
  readonly gpu?: GpuResult;
  /** Used only when `gpu` is omitted. Default: `requestGpuDevice()`. */
  readonly acquire?: () => Promise<GpuResult>;
  /** Default: `encodeGpu`, imported lazily. Tests inject a fake. */
  readonly encode?: GpuEncodeFn;
  /** Behave as though this failure occurred (R2.5). */
  readonly forceFallback?: FallbackCode;
  /** Passed to `encodeGpu` (dispatch caps for tests). */
  readonly encodeOptions?: EncodeGpuOptions;
  /** Milliseconds clock for `cpuMs`. Default `performance.now()`. */
  readonly clock?: () => number;
  readonly userAgent?: string;
}

function defaultUserAgent(): string {
  return (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? "unknown";
}

async function defaultEncode(
  gpu: GpuSuccess,
  plane: Plane,
  params: EncodeParams,
  options: EncodeGpuOptions,
): Promise<GpuEncodeResult> {
  const mod = await import("./encoder");
  return mod.encodeGpu(gpu, plane, params, options);
}

async function defaultEncodeQuadtree(
  gpu: GpuSuccess,
  plane: Plane,
  params: QuadtreeParams,
  options: EncodeGpuOptions,
): Promise<QuadtreeEncodeSuccess | GpuFailure> {
  const mod = await import("./qtencoder");
  return mod.encodeGpuQuadtree(gpu, plane, params, options);
}

export async function encodeAuto(
  plane: Plane,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  options: AutoEncodeOptions = {},
): Promise<AutoEncodeResult> {
  const clock = options.clock ?? (() => performance.now());
  const userAgent = options.userAgent ?? defaultUserAgent();
  const qtParams: QuadtreeParams | null =
    options.adaptive === undefined || options.adaptive === false
      ? null
      : options.adaptive === true
        ? DEFAULT_QUADTREE_PARAMS
        : options.adaptive;

  // 1. Decide whether the GPU path can run, and with which device.
  let gpu: GpuSuccess | null = null;
  let failure: GpuFailure | null = null;
  if (options.forceFallback) {
    failure = {
      ok: false,
      code: options.forceFallback,
      message: `Forced by forceFallback=${options.forceFallback}; the GPU path was not tried.`,
    };
  } else {
    const acquired = options.gpu ?? (await (options.acquire ?? (() => requestGpuDevice()))());
    if (acquired.ok) gpu = acquired;
    else failure = acquired;
  }

  // 2. GPU path. RangeError (invalid input) propagates; anything else unexpected becomes a fallback.
  if (gpu) {
    failure = gpuLossFailure(gpu);
    if (!failure) {
      const encode = options.encode ?? defaultEncode;
      try {
        if (qtParams) {
          const q = await (options.encodeQuadtreeGpu ?? defaultEncodeQuadtree)(
            gpu,
            plane,
            qtParams,
            options.encodeOptions ?? {},
          );
          if (q.ok) {
            const sum = (f: (l: QuadtreeLevelReport) => number): number => q.levels.reduce((a, l) => a + f(l), 0);
            return {
              encoding: q.encoding,
              backend: "gpu",
              timings: { gpuMs: q.gpuMs, cpuMs: null },
              gpuDetail: {
                unresolvedBlocks: sum((l) => l.unresolved),
                dispatches: sum((l) => l.dispatches),
                deviceMs: sum((l) => l.deviceMs),
                hostMs: sum((l) => l.hostMs),
              },
              levels: q.levels,
              environment: { adapter: gpu.adapter, userAgent },
            };
          }
          failure = q;
        } else {
          const r = await encode(gpu, plane, params, options.encodeOptions ?? {});
          if (r.ok) {
            return {
              encoding: r.encoding,
              backend: "gpu",
              timings: { gpuMs: r.gpuMs, cpuMs: null },
              gpuDetail: {
                unresolvedBlocks: r.unresolvedBlocks,
                dispatches: r.dispatches,
                deviceMs: r.deviceMs,
                hostMs: r.hostMs,
              },
              environment: { adapter: gpu.adapter, userAgent },
            };
          }
          failure = r;
        }
      } catch (e) {
        if (e instanceof RangeError) throw e;
        failure = { ok: false, code: "validation-error", message: e instanceof Error ? e.message : String(e) };
      }
    }
  }

  // 3. CPU fallback (encodeGrey throws the same RangeErrors for invalid input).
  const t0 = clock();
  const encoding = qtParams ? encodeQuadtree(plane, qtParams) : encodeGrey(plane, params);
  const cpuMs = clock() - t0;
  return {
    encoding,
    backend: "cpu",
    fallback: { code: failure!.code, message: failure!.message },
    timings: { gpuMs: null, cpuMs },
    environment: gpu ? { adapter: gpu.adapter, userAgent } : { userAgent },
  };
}
