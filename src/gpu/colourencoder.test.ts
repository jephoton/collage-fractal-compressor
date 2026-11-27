// Tests of encodeColour (colour spec task 6.1; R2.1 to R2.6; design D1, D2).
// Fake encoders are injected through the encodeAuto options, so nothing here needs WebGPU.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { rgbaToPlanes } from "../core/colour";
import { DEFAULT_ENCODE_PARAMS, encodeGrey } from "../core/encoder";
import { toRealTransforms } from "../core/realdecode";
import { syntheticColour } from "../core/synthetic";
import type { GpuEncodeFn } from "./auto";
import { encodeColour } from "./colourencoder";
import type { FallbackCode, GpuFailure, GpuSuccess } from "./device";

const planes64 = rgbaToPlanes(syntheticColour(64, 64, 11), 64, 64);

function fakeGpu(): GpuSuccess {
  return {
    ok: true,
    device: {} as GPUDevice,
    adapter: { vendor: "acme", architecture: "x", device: "", description: "Fake", label: "acme / x / Fake" },
    limits: {},
    health: { lost: null },
  };
}

/** A fake GPU encoder returning the CPU encoding, and recording the plane sizes it saw. */
function recordingEncode(seen: Array<[number, number]> = []): GpuEncodeFn {
  return async (_g, p, params) => {
    seen.push([p.width, p.height]);
    return { ok: true, encoding: encodeGrey(p, params), unresolvedBlocks: 2, dispatches: 1, gpuMs: 7, deviceMs: 5, hostMs: 2 };
  };
}

/** Coverage count per pixel of a plane by the transforms' range rectangles. */
function coverage(width: number, height: number, ts: ReturnType<typeof toRealTransforms>): Uint8Array {
  const c = new Uint8Array(width * height);
  for (const t of ts) {
    for (let y = t.ry; y < t.ry + t.size; y++) for (let x = t.rx; x < t.rx + t.size; x++) c[y * width + x]!++;
  }
  return c;
}

describe("encodeColour", () => {
  it("encodes Y at full size and Cb, Cr at half size, one encode per plane, all on the GPU", async () => {
    const seen: Array<[number, number]> = [];
    const r = await encodeColour(planes64, DEFAULT_ENCODE_PARAMS, { gpu: fakeGpu(), encode: recordingEncode(seen) });
    expect(seen).toEqual([[64, 64], [32, 32], [32, 32]]);
    expect(r.encoding.width).toBe(64);
    expect(r.encoding.height).toBe(64);
    expect([r.encoding.y.width, r.encoding.y.height]).toEqual([64, 64]);
    expect([r.encoding.cb.width, r.encoding.cb.height]).toEqual([32, 32]);
    expect([r.encoding.cr.width, r.encoding.cr.height]).toEqual([32, 32]);
    for (const e of [r.encoding.y, r.encoding.cb, r.encoding.cr]) expect(e.channels).toBe(1);
    expect(r.planes.map((p) => p.backend)).toEqual(["gpu", "gpu", "gpu"]);
    expect(r.firstFallback).toBeUndefined();
    // aggregates: three planes of deviceMs 5 and hostMs 2
    expect(r.totalDeviceMs).toBe(15);
    expect(r.totalHostMs).toBe(6);
    expect(r.totalCpuMs).toBe(0);
  });

  it("when only the Cb plane fails, Cb is encoded on the CPU, Y and Cr stay on the GPU and nothing is re-encoded", async () => {
    let calls = 0;
    const encode: GpuEncodeFn = async (g, p, params, o) => {
      const n = calls++;
      if (n === 1) return { ok: false, code: "validation-error", message: "fake cb failure" };
      return recordingEncode()(g, p, params, o);
    };
    const r = await encodeColour(planes64, DEFAULT_ENCODE_PARAMS, { gpu: fakeGpu(), encode });
    expect(calls).toBe(3); // one GPU attempt per plane, Y not retried
    expect(r.planes.map((p) => p.backend)).toEqual(["gpu", "cpu", "gpu"]);
    expect(r.planes[1]!.fallback?.code).toBe("validation-error");
    expect(r.firstFallback).toEqual({ plane: "cb", code: "validation-error", message: "fake cb failure" });
    // the CPU result is the real CPU encoding of the Cb plane
    expect(r.encoding.cb).toEqual(encodeGrey(planes64.cb, DEFAULT_ENCODE_PARAMS));
    expect(r.totalCpuMs).toBeGreaterThanOrEqual(0);
    expect(r.totalDeviceMs).toBe(10); // Y and Cr only
  });

  it("forceFallback sends all three planes to the CPU with that code and never calls the GPU encoder", async () => {
    let called = 0;
    const encode: GpuEncodeFn = async () => {
      called++;
      throw new Error("must not be called");
    };
    const r = await encodeColour(planes64, DEFAULT_ENCODE_PARAMS, { forceFallback: "no-adapter", encode });
    expect(called).toBe(0);
    expect(r.planes.map((p) => p.backend)).toEqual(["cpu", "cpu", "cpu"]);
    for (const p of r.planes) expect(p.fallback?.code).toBe("no-adapter");
    expect(r.firstFallback?.plane).toBe("y");
    expect(r.firstFallback?.code).toBe("no-adapter");
    expect(r.encoding.y).toEqual(encodeGrey(planes64.y, DEFAULT_ENCODE_PARAMS));
  });

  it("a device lost during the Y encode sends Cb and Cr to the CPU with the same code, without more GPU calls", async () => {
    const gpu = fakeGpu();
    let calls = 0;
    const encode: GpuEncodeFn = async () => {
      calls++;
      (gpu.health as { lost: { reason: string; message: string } | null }).lost = { reason: "destroyed", message: "gone" };
      return { ok: false, code: "device-lost", message: "gone" };
    };
    const r = await encodeColour(planes64, DEFAULT_ENCODE_PARAMS, { gpu, encode });
    expect(calls).toBe(1);
    expect(r.planes.map((p) => p.backend)).toEqual(["cpu", "cpu", "cpu"]);
    for (const p of r.planes) expect(p.fallback?.code).toBe("device-lost");
    expect(r.firstFallback?.plane).toBe("y");
  });

  it("acquires the device once for all three planes when none is passed", async () => {
    let acquired = 0;
    const gpu = fakeGpu();
    const r = await encodeColour(planes64, DEFAULT_ENCODE_PARAMS, {
      acquire: async () => {
        acquired++;
        return gpu;
      },
      encode: recordingEncode(),
    });
    expect(acquired).toBe(1);
    expect(r.planes.map((p) => p.backend)).toEqual(["gpu", "gpu", "gpu"]);
  });

  it("when the device cannot be acquired, all planes use the CPU with that code and acquisition is tried once", async () => {
    let acquired = 0;
    const failure: GpuFailure = { ok: false, code: "no-adapter" as FallbackCode, message: "no adapter here" };
    const r = await encodeColour(planes64, DEFAULT_ENCODE_PARAMS, {
      acquire: async () => {
        acquired++;
        return failure;
      },
    });
    expect(acquired).toBe(1);
    expect(r.planes.map((p) => p.backend)).toEqual(["cpu", "cpu", "cpu"]);
    expect(r.firstFallback).toEqual({ plane: "y", code: "no-adapter", message: "no adapter here" });
  });

  it("uses the same encode parameters for all three planes", async () => {
    const seenParams: unknown[] = [];
    const encode: GpuEncodeFn = async (_g, p, params) => {
      seenParams.push(params);
      return { ok: true, encoding: encodeGrey(p, params), unresolvedBlocks: 0, dispatches: 1, gpuMs: 1, deviceMs: 1, hostMs: 0 };
    };
    const params = { ...DEFAULT_ENCODE_PARAMS, domainStride: 4 };
    await encodeColour(planes64, params, { gpu: fakeGpu(), encode });
    expect(seenParams).toHaveLength(3);
    for (const p of seenParams) expect(p).toBe(params);
  });

  it("throws RangeError for a size that breaks the colour rule or chroma planes that are not half size", async () => {
    const small = rgbaToPlanes(syntheticColour(32, 32, 1), 32, 32); // below 64
    await expect(encodeColour(small, DEFAULT_ENCODE_PARAMS, { forceFallback: "no-webgpu" })).rejects.toBeInstanceOf(RangeError);
    await expect(
      encodeColour({ ...planes64, cb: planes64.y }, DEFAULT_ENCODE_PARAMS, { forceFallback: "no-webgpu" }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  // Feature: colour, Property 5: a colour encode tiles every plane
  // **Validates: Requirements 2.1, 2.2, 2.6**
  it("[P] Property 5: the CPU encode of Y, Cb and Cr tiles each plane exactly, all |s| <= sMax, in the right sizes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(64, 96), fc.constantFrom(64, 96), fc.integer({ min: 0, max: 0x7fffffff }), async (w, h, seed) => {
        const planes = rgbaToPlanes(syntheticColour(w, h, seed), w, h);
        const r = await encodeColour(planes, DEFAULT_ENCODE_PARAMS, { forceFallback: "no-webgpu" });
        const sMax = r.encoding.y.params.quant.sMax;
        const sizes: Array<[string, number, number]> = [["y", w, h], ["cb", w / 2, h / 2], ["cr", w / 2, h / 2]];
        for (const [name, pw, ph] of sizes) {
          const enc = r.encoding[name as "y" | "cb" | "cr"];
          expect([enc.width, enc.height]).toEqual([pw, ph]);
          const ts = toRealTransforms(enc);
          const cover = coverage(pw, ph, ts);
          expect(cover.every((c) => c === 1), `${name} tiles ${pw}x${ph} exactly`).toBe(true);
          for (const t of ts) expect(Math.abs(t.s)).toBeLessThanOrEqual(sMax + 1e-9);
        }
      }),
      { numRuns: 6 },
    );
  });
});
