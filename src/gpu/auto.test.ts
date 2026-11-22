import { describe, expect, it } from "vitest";
import { generateImage } from "../app/selftest-cases";
import { DEFAULT_ENCODE_PARAMS, encodeGrey, type EncodeParams } from "../core/encoder";
import { makePlane } from "../core/image";
import { FALLBACK_CODES, encodeAuto, isFallbackCode, type GpuEncodeFn } from "./auto";
import type { FallbackCode, GpuFailure, GpuSuccess } from "./device";

const plane = generateImage("noise", 32, 32, 4242);
const cpuRef = encodeGrey(plane, DEFAULT_ENCODE_PARAMS);

function fakeGpu(): GpuSuccess {
  return {
    ok: true,
    device: {} as GPUDevice,
    adapter: { vendor: "acme", architecture: "x", device: "", description: "Fake", label: "acme / x / Fake" },
    limits: {},
    health: { lost: null },
  };
}

/** A fake encoder that returns the CPU encoding as if the GPU had produced it. */
const okEncode: GpuEncodeFn = async (_g, p, params) => ({
  ok: true,
  encoding: encodeGrey(p, params),
  unresolvedBlocks: 2,
  dispatches: 1,
  gpuMs: 7,
  deviceMs: 5,
  hostMs: 2,
});

const failing =
  (code: FallbackCode): GpuEncodeFn =>
  async () => ({ ok: false, code, message: `fake ${code}` });

function steppingClock(): () => number {
  let t = 100;
  return () => (t += 10);
}

describe("encodeAuto", () => {
  it("returns the GPU result without a fallback field on success", async () => {
    const r = await encodeAuto(plane, DEFAULT_ENCODE_PARAMS, { gpu: fakeGpu(), encode: okEncode, userAgent: "UA" });
    expect(r.backend).toBe("gpu");
    expect("fallback" in r).toBe(false);
    expect(r.timings).toEqual({ gpuMs: 7, cpuMs: null });
    expect(r.gpuDetail?.unresolvedBlocks).toBe(2);
    expect(r.environment).toEqual({ adapter: fakeGpu().adapter, userAgent: "UA" });
  });

  it.each(["unsupported-params", "device-lost", "validation-error", "readback-failed", "limit-insufficient"] as const)(
    "falls back to encodeGrey with reason %s when the GPU encode fails",
    async (code) => {
      const r = await encodeAuto(plane, DEFAULT_ENCODE_PARAMS, {
        gpu: fakeGpu(),
        encode: failing(code),
        clock: steppingClock(),
      });
      expect(r.backend).toBe("cpu");
      expect(r.fallback).toEqual({ code, message: `fake ${code}` });
      expect(r.encoding).toEqual(cpuRef);
      expect(r.timings).toEqual({ gpuMs: null, cpuMs: 10 });
    },
  );

  it.each(["no-webgpu", "no-adapter", "device-request-failed", "limit-insufficient"] as const)(
    "falls back with the acquisition failure %s and never calls encode",
    async (code) => {
      const failure: GpuFailure = { ok: false, code, message: `acq ${code}` };
      let called = false;
      const r = await encodeAuto(plane, DEFAULT_ENCODE_PARAMS, {
        acquire: async () => failure,
        encode: async () => {
          called = true;
          throw new Error("must not run");
        },
      });
      expect(called).toBe(false);
      expect(r.backend).toBe("cpu");
      expect(r.fallback).toEqual({ code, message: `acq ${code}` });
      expect(r.encoding).toEqual(cpuRef);
      expect(r.timings.gpuMs).toBeNull();
      expect(r.timings.cpuMs).not.toBeNull();
    },
  );

  it("reuses a passed device and does not acquire", async () => {
    let acquired = 0;
    await encodeAuto(plane, DEFAULT_ENCODE_PARAMS, {
      gpu: fakeGpu(),
      encode: okEncode,
      acquire: async () => {
        acquired++;
        return fakeGpu();
      },
    });
    expect(acquired).toBe(0);
  });

  it("returns device-lost for every encode after the device is lost (R1.6)", async () => {
    const gpu = fakeGpu();
    gpu.health.lost = { reason: "destroyed", message: "test" };
    let called = false;
    for (let i = 0; i < 2; i++) {
      const r = await encodeAuto(plane, DEFAULT_ENCODE_PARAMS, {
        gpu,
        encode: async (...a) => {
          called = true;
          return okEncode(...a);
        },
      });
      expect(r.backend).toBe("cpu");
      expect(r.fallback?.code).toBe("device-lost");
      expect(r.fallback?.message).toContain("destroyed");
      expect(r.encoding).toEqual(cpuRef);
    }
    expect(called).toBe(false);
  });

  it("forceFallback skips the GPU entirely and reports that code (R2.5)", async () => {
    const r = await encodeAuto(plane, DEFAULT_ENCODE_PARAMS, {
      gpu: fakeGpu(),
      forceFallback: "no-adapter",
      encode: okEncode,
    });
    expect(r.backend).toBe("cpu");
    expect(r.fallback?.code).toBe("no-adapter");
    expect(r.fallback?.message).toContain("forceFallback=no-adapter");
    expect(r.encoding).toEqual(cpuRef);
  });

  it("reports unsupported-params for an odd stride through the real parameter rule", async () => {
    // Fake encode mirrors encodeGpu's rule so the mapping, not the shader, is under test.
    const rule: GpuEncodeFn = async (_g, _p, params) =>
      params.domainStride < 2 || params.domainStride % 2 !== 0
        ? { ok: false, code: "unsupported-params", message: `domainStride ${params.domainStride}` }
        : okEncode(_g, _p, params, {});
    const odd: EncodeParams = { ...DEFAULT_ENCODE_PARAMS, domainStride: 3 };
    const r = await encodeAuto(plane, odd, { gpu: fakeGpu(), encode: rule });
    expect(r.backend).toBe("cpu");
    expect(r.fallback?.code).toBe("unsupported-params");
    expect(r.encoding).toEqual(encodeGrey(plane, odd));
  });

  it("converts an unexpected non-RangeError throw into validation-error", async () => {
    const r = await encodeAuto(plane, DEFAULT_ENCODE_PARAMS, {
      gpu: fakeGpu(),
      encode: async () => {
        throw new Error("surprise");
      },
    });
    expect(r.fallback).toEqual({ code: "validation-error", message: "surprise" });
  });

  it("throws RangeError for invalid sizes instead of falling back (R2.4)", async () => {
    const bad = makePlane(30, 32);
    const tooSmall = makePlane(8, 8);
    for (const p of [bad, tooSmall]) {
      // GPU path: the real encoder throws; simulate with the CPU's own error.
      await expect(
        encodeAuto(p, DEFAULT_ENCODE_PARAMS, {
          gpu: fakeGpu(),
          encode: async () => {
            throw new RangeError("invalid");
          },
        }),
      ).rejects.toBeInstanceOf(RangeError);
      // Fallback paths: encodeGrey throws.
      await expect(encodeAuto(p, DEFAULT_ENCODE_PARAMS, { forceFallback: "no-webgpu" })).rejects.toBeInstanceOf(RangeError);
      await expect(
        encodeAuto(p, DEFAULT_ENCODE_PARAMS, { acquire: async () => ({ ok: false, code: "no-adapter", message: "x" }) }),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  it("FALLBACK_CODES validates forceFallback values", () => {
    expect(FALLBACK_CODES).toHaveLength(8);
    expect(isFallbackCode("no-adapter")).toBe(true);
    expect(isFallbackCode("nope")).toBe(false);
    expect(isFallbackCode(null)).toBe(false);
  });
});
