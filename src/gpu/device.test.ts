import { describe, expect, it } from "vitest";
import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { requiredLimits } from "./buffers";
import { gpuLossFailure, requestGpuDevice, withErrorScopes } from "./device";

const REQ = requiredLimits(64, 64, DEFAULT_ENCODE_PARAMS);

interface FakeOpts {
  adapter?: null | "throw";
  adapterLimits?: Record<string, number>;
  deviceLimits?: Record<string, number>;
  requestDeviceError?: Error;
  info?: Record<string, string>;
}

function fakeGpu(o: FakeOpts = {}) {
  let resolveLost!: (v: { reason: string; message: string }) => void;
  const lost = new Promise<{ reason: string; message: string }>((r) => (resolveLost = r));
  const requested: unknown[] = [];
  const device = { limits: o.deviceLimits ?? { ...REQ }, lost };
  const adapter = {
    info: o.info ?? { vendor: "acme", architecture: "x1", device: "", description: "Fake GPU" },
    limits: o.adapterLimits ?? { ...REQ },
    requestDevice: async (d: unknown) => {
      requested.push(d);
      if (o.requestDeviceError) throw o.requestDeviceError;
      return device;
    },
  };
  const gpu = {
    requestAdapter: async () => {
      if (o.adapter === "throw") throw new Error("boom");
      return o.adapter === null ? null : adapter;
    },
  };
  return { gpu: gpu as unknown as GPU, resolveLost, requested };
}

describe("requestGpuDevice", () => {
  it("returns no-webgpu when the entry point is missing", async () => {
    const r = await requestGpuDevice(undefined, { required: REQ });
    expect(r).toMatchObject({ ok: false, code: "no-webgpu" });
    expect((r as { message: string }).message).toMatch(/WebGPU-capable browser/);
  });

  it("does not crash in Node when called with no arguments", async () => {
    const r = await requestGpuDevice();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("no-webgpu");
  });

  it("returns no-adapter when requestAdapter gives null", async () => {
    const r = await requestGpuDevice(fakeGpu({ adapter: null }).gpu, { required: REQ });
    expect(r).toMatchObject({ ok: false, code: "no-adapter" });
  });

  it("returns device-request-failed with the rejection message", async () => {
    const f = fakeGpu({ requestDeviceError: new Error("denied by policy") });
    const r = await requestGpuDevice(f.gpu, { required: REQ });
    expect(r).toMatchObject({ ok: false, code: "device-request-failed" });
    expect((r as { message: string }).message).toContain("denied by policy");
  });

  it("returns limit-insufficient naming each short limit with required and actual", async () => {
    const f = fakeGpu({
      adapterLimits: { ...REQ, maxComputeInvocationsPerWorkgroup: 128, maxStorageBuffersPerShaderStage: 4 },
    });
    const r = await requestGpuDevice(f.gpu, { required: REQ });
    expect(r).toMatchObject({ ok: false, code: "limit-insufficient" });
    if (r.ok) throw new Error("unreachable");
    expect(r.message).toContain("maxComputeInvocationsPerWorkgroup: required 256, actual 128");
    expect(r.message).toContain("maxStorageBuffersPerShaderStage: required 6, actual 4");
    expect(r.details).toHaveLength(2);
    expect(f.requested).toHaveLength(0); // no device requested when the adapter is short
  });

  it("succeeds with adapter summary, limits and requested limits", async () => {
    const f = fakeGpu();
    const r = await requestGpuDevice(f.gpu, { required: REQ });
    if (!r.ok) throw new Error(r.message);
    expect(r.adapter).toEqual({
      vendor: "acme",
      architecture: "x1",
      device: "",
      description: "Fake GPU",
      label: "acme / x1 / Fake GPU",
    });
    expect(r.limits.maxComputeInvocationsPerWorkgroup).toBe(256);
    expect(r.health.lost).toBeNull();
    expect(f.requested).toEqual([{ requiredLimits: REQ }]);
    expect(gpuLossFailure(r)).toBeNull();
  });

  it("records device loss and reports device-lost afterwards", async () => {
    const f = fakeGpu();
    const r = await requestGpuDevice(f.gpu, { required: REQ });
    if (!r.ok) throw new Error(r.message);
    f.resolveLost({ reason: "destroyed", message: "tab closed" });
    await Promise.resolve();
    await Promise.resolve();
    expect(r.health.lost).toEqual({ reason: "destroyed", message: "tab closed" });
    const failure = gpuLossFailure(r);
    expect(failure).toMatchObject({ ok: false, code: "device-lost" });
    expect(failure?.message).toContain("destroyed");
  });
});

describe("withErrorScopes", () => {
  function fakeScopedDevice(errors: { validation?: string; oom?: string }) {
    const stack: string[] = [];
    const popped: string[] = [];
    const device = {
      pushErrorScope: (f: string) => void stack.push(f),
      popErrorScope: async () => {
        const f = stack.pop()!;
        popped.push(f);
        const msg = f === "validation" ? errors.validation : errors.oom;
        return msg ? { message: msg } : null;
      },
    };
    return { device: device as unknown as GPUDevice, stack, popped };
  }

  it("returns the value when no error is reported", async () => {
    const d = fakeScopedDevice({});
    expect(await withErrorScopes(d.device, () => 42)).toEqual({ ok: true, value: 42 });
    expect(d.stack).toEqual([]);
  });

  it("maps a validation error to validation-error with its message", async () => {
    const d = fakeScopedDevice({ validation: "bad bind group" });
    const r = await withErrorScopes(d.device, () => 1);
    expect(r).toMatchObject({ ok: false, code: "validation-error" });
    expect((r as { message: string }).message).toContain("bad bind group");
    expect(d.popped).toEqual(["validation", "out-of-memory"]);
  });

  it("maps an out-of-memory error to validation-error", async () => {
    const d = fakeScopedDevice({ oom: "allocation failed" });
    const r = await withErrorScopes(d.device, () => 1);
    expect(r).toMatchObject({ ok: false, code: "validation-error" });
    expect((r as { message: string }).message).toContain("allocation failed");
  });

  it("pops both scopes and rethrows when fn throws", async () => {
    const d = fakeScopedDevice({});
    await expect(
      withErrorScopes(d.device, () => {
        throw new Error("x");
      }),
    ).rejects.toThrow("x");
    expect(d.stack).toEqual([]);
  });
});
