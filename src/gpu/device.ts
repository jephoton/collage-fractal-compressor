/**
 * WebGPU adapter and device acquisition (design D8, requirements R1).
 *
 * Only WebGPU *types* are used at module level, so this file imports in Node.
 * The entry point is a parameter (`gpu`), so tests pass fakes. Nothing here
 * touches a global at import time.
 *
 * API:
 *   requestGpuDevice(gpu?, { required? })  -> GpuResult
 *     `required` is a precomputed limits map. Build it with
 *     `requiredLimits(width, height, params)` from buffers.ts for the image
 *     you are about to encode. When omitted, the baseline for the smallest
 *     legal image (16x16, default params) is used, which fixes every limit
 *     except the buffer sizes.
 *   gpuLossFailure(ok)       -> GpuFailure | null   (device-lost after acquisition)
 *   withErrorScopes(device, fn) -> ScopedResult<T>  (validation + out-of-memory)
 */
import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { checkLimits, requiredLimits, type LimitShortfall, type Limits } from "./buffers";

export type FallbackCode =
  | "no-webgpu"
  | "no-adapter"
  | "device-request-failed"
  | "limit-insufficient"
  | "unsupported-params"
  | "device-lost"
  | "validation-error"
  | "readback-failed";

export interface AdapterSummary {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  /** Non-empty fields joined with " / ", or "unknown adapter". */
  readonly label: string;
}

/** Numeric limits of the acquired device, by WebGPU limit name. */
export type LimitSummary = Readonly<Record<string, number>>;

export interface DeviceLoss {
  readonly reason: string;
  readonly message: string;
}

/** Mutable record filled in by the `device.lost` observer. */
export interface DeviceHealth {
  lost: DeviceLoss | null;
}

export interface GpuFailure {
  readonly ok: false;
  readonly code: FallbackCode;
  readonly message: string;
  readonly details?: readonly LimitShortfall[];
}

export interface GpuSuccess {
  readonly ok: true;
  readonly device: GPUDevice;
  readonly adapter: AdapterSummary;
  readonly limits: LimitSummary;
  /** `health.lost` is set once the device is lost (R1.6). */
  readonly health: DeviceHealth;
}

export type GpuResult = GpuSuccess | GpuFailure;

export interface RequestOptions {
  /** Limits the encoder needs; see the file comment. */
  readonly required?: Limits;
}

function fail(code: FallbackCode, message: string, details?: readonly LimitShortfall[]): GpuFailure {
  return details ? { ok: false, code, message, details } : { ok: false, code, message };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Copy the numeric limits. `for..in` because browser limit objects expose prototype getters. */
function numericLimits(src: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (src && typeof src === "object") {
    for (const key in src as Record<string, unknown>) {
      const v = (src as Record<string, unknown>)[key];
      if (typeof v === "number") out[key] = v;
    }
  }
  return out;
}

function summariseAdapter(adapter: GPUAdapter): AdapterSummary {
  const info: Partial<Record<"vendor" | "architecture" | "device" | "description", string>> =
    (adapter as { info?: GPUAdapterInfo }).info ?? {};
  const vendor = info.vendor ?? "";
  const architecture = info.architecture ?? "";
  const device = info.device ?? "";
  const description = info.description ?? "";
  const label = [vendor, architecture, device, description].filter((x) => x).join(" / ");
  return { vendor, architecture, device, description, label: label || "unknown adapter" };
}

/** Message naming each short limit with its required and actual value (R1.5). */
export function describeShortfalls(shortfalls: readonly LimitShortfall[]): string {
  const parts = shortfalls.map((s) => `${s.limit}: required ${s.required}, actual ${s.actual}`);
  return `This GPU does not meet the limits the encoder needs (${parts.join("; ")}). The CPU encoder will be used.`;
}

/** Baseline limits: the smallest legal image (16x16) with default params. */
function baselineRequired(): Limits {
  return requiredLimits(16, 16, DEFAULT_ENCODE_PARAMS);
}

/**
 * Acquire a device. Never throws; every failure is a `GpuFailure` with a code.
 * `gpu` defaults to `navigator.gpu`, read through `globalThis` so Node does not crash.
 */
export async function requestGpuDevice(
  gpu: GPU | undefined = (globalThis as { navigator?: { gpu?: GPU } }).navigator?.gpu,
  options: RequestOptions = {},
): Promise<GpuResult> {
  if (!gpu) {
    return fail("no-webgpu", "WebGPU is not available. Use a WebGPU-capable browser such as a current Chrome or Edge.");
  }

  let adapter: GPUAdapter | null;
  try {
    adapter = await gpu.requestAdapter();
  } catch (e) {
    return fail("no-adapter", `Requesting a WebGPU adapter failed: ${errorMessage(e)}`);
  }
  if (!adapter) {
    return fail("no-adapter", "No WebGPU adapter was found. Check that your browser and graphics driver support WebGPU.");
  }

  const required = options.required ?? baselineRequired();
  const shortfalls = checkLimits(required, numericLimits(adapter.limits));
  if (shortfalls.length > 0) {
    return fail("limit-insufficient", describeShortfalls(shortfalls), shortfalls);
  }

  let device: GPUDevice;
  try {
    device = await adapter.requestDevice({ requiredLimits: { ...required } });
  } catch (e) {
    return fail("device-request-failed", `Requesting a WebGPU device failed: ${errorMessage(e)}`);
  }

  // Re-check against what the device actually granted.
  const limits = numericLimits(device.limits);
  const deviceShort = checkLimits(required, limits);
  if (deviceShort.length > 0) {
    return fail("limit-insufficient", describeShortfalls(deviceShort), deviceShort);
  }

  const health: DeviceHealth = { lost: null };
  void device.lost.then((info) => {
    health.lost = { reason: String(info.reason), message: info.message };
  });

  return { ok: true, device, adapter: summariseAdapter(adapter), limits, health };
}

/** If the device was lost after acquisition, the `device-lost` failure to return for later encodes (R1.6). */
export function gpuLossFailure(handle: Pick<GpuSuccess, "health">): GpuFailure | null {
  const lost = handle.health.lost;
  if (!lost) return null;
  return fail("device-lost", `The GPU device was lost (${lost.reason}): ${lost.message || "no message"}`);
}

export type ScopedResult<T> = { readonly ok: true; readonly value: T } | GpuFailure;

/**
 * Run `fn` (which records and submits GPU work) inside out-of-memory and
 * validation error scopes. A reported error becomes `validation-error` (R1.7).
 * Scopes are always popped, also when `fn` throws; the exception is rethrown.
 */
export async function withErrorScopes<T>(device: GPUDevice, fn: () => T | Promise<T>): Promise<ScopedResult<T>> {
  device.pushErrorScope("out-of-memory");
  device.pushErrorScope("validation");
  let value: T;
  try {
    value = await fn();
  } catch (e) {
    await device.popErrorScope();
    await device.popErrorScope();
    throw e;
  }
  const validation = await device.popErrorScope();
  const oom = await device.popErrorScope();
  const err = validation ?? oom;
  if (err) {
    const kind = validation ? "validation" : "out-of-memory";
    return fail("validation-error", `GPU ${kind} error: ${err.message}`);
  }
  return { ok: true, value };
}
