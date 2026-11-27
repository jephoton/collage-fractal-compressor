/**
 * `encodeColour` (colour spec task 6.2; R2; design D1, D2): encode Y, Cb and Cr with
 * `encodeAuto`, GPU when possible and CPU otherwise, one plane at a time on ONE device.
 *
 * Why three independent encodes: in 4:2:0 a chroma block is a shrunk copy of somewhere else
 * in the CHROMA plane, so each plane has its own domain pool and the existing grey encoders
 * apply unchanged. The result is three one-channel Encodings, not a 3-channel Encoding
 * (the type has one width and height).
 *
 * Failure model: a plane whose GPU path fails is encoded on the CPU and the next plane still
 * tries the GPU, except after device loss. A lost device stays in the `GpuSuccess` passed to
 * every call, so `encodeAuto` reports `device-lost` and uses the CPU for the later planes
 * without any special handling here. Invalid input throws RangeError and is never a reason
 * to fall back (the same rule as `encodeAuto`).
 *
 * Node-safe: imports only `auto.ts` and `device.ts`, whose WebGPU use is lazy.
 */
import { checkColourSize, type ColourEncoding, type ColourPlanes } from "../core/colour";
import { DEFAULT_ENCODE_PARAMS, type EncodeParams } from "../core/encoder";
import { encodeAuto, type AutoEncodeOptions, type AutoEncodeResult } from "./auto";
import { requestGpuDevice, type FallbackCode, type GpuResult } from "./device";

export type ColourPlaneName = "y" | "cb" | "cr";

export interface ColourEncodeResult {
  readonly encoding: ColourEncoding;
  /** Per-plane results in the order Y, Cb, Cr (backend, timings, fallback, GPU detail). */
  readonly planes: readonly [AutoEncodeResult, AutoEncodeResult, AutoEncodeResult];
  /** Sums over the planes that ran on the GPU (`gpuDetail.deviceMs`, `gpuDetail.hostMs`). */
  readonly totalDeviceMs: number;
  readonly totalHostMs: number;
  /** Sum of the CPU wall clock of the planes that ran on the CPU. */
  readonly totalCpuMs: number;
  /** The first plane (in Y, Cb, Cr order) that fell back to the CPU, with the reason. */
  readonly firstFallback?: { readonly plane: ColourPlaneName; readonly code: FallbackCode; readonly message: string };
}

const NAMES: readonly ColourPlaneName[] = ["y", "cb", "cr"];

export async function encodeColour(
  planes: ColourPlanes,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
  options: AutoEncodeOptions = {},
): Promise<ColourEncodeResult> {
  const { y, cb, cr } = planes;
  checkColourSize(y.width, y.height);
  for (const [name, c] of [["cb", cb], ["cr", cr]] as const) {
    if (c.width * 2 !== y.width || c.height * 2 !== y.height) {
      throw new RangeError(`${name} plane is ${c.width}x${c.height}, expected ${y.width / 2}x${y.height / 2} for a ${y.width}x${y.height} luma plane`);
    }
  }

  // Acquire the device ONCE and hand the same result to every plane. A failed acquisition is
  // passed on as a GpuFailure, which encodeAuto turns into a CPU fallback with that code.
  let gpu: GpuResult | undefined = options.gpu;
  if (gpu === undefined && !options.forceFallback) {
    gpu = await (options.acquire ?? (() => requestGpuDevice()))();
  }
  const perPlane: AutoEncodeOptions = gpu === undefined ? options : { ...options, gpu };

  const results: AutoEncodeResult[] = [];
  for (const plane of [y, cb, cr]) {
    results.push(await encodeAuto(plane, params, perPlane));
  }
  const [ry, rcb, rcr] = results as [AutoEncodeResult, AutoEncodeResult, AutoEncodeResult];

  let totalDeviceMs = 0;
  let totalHostMs = 0;
  let totalCpuMs = 0;
  let firstFallback: ColourEncodeResult["firstFallback"];
  results.forEach((r, i) => {
    totalDeviceMs += r.gpuDetail?.deviceMs ?? 0;
    totalHostMs += r.gpuDetail?.hostMs ?? 0;
    totalCpuMs += r.timings.cpuMs ?? 0;
    if (firstFallback === undefined && r.fallback) {
      firstFallback = { plane: NAMES[i]!, code: r.fallback.code, message: r.fallback.message };
    }
  });

  return {
    encoding: { width: y.width, height: y.height, y: ry.encoding, cb: rcb.encoding, cr: rcr.encoding },
    planes: [ry, rcb, rcr],
    totalDeviceMs,
    totalHostMs,
    totalCpuMs,
    ...(firstFallback ? { firstFallback } : {}),
  };
}
