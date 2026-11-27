/**
 * Host-side tests of `encodeGpuQuadtree` with a fake device and a fake level
 * search (adaptive-blocks task 7). Real GPU checking is the /selftest oracle (task 8).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateImage } from "../app/selftest-cases";
import { DEFAULT_QUADTREE_PARAMS } from "../core/quadtree";
import { makePlane } from "../core/image";
import { RESULT_WORDS_PER_RANGE, packFinalists } from "./buffers";
import type { GpuSuccess } from "./device";

const calls: { size: number; ranges: number }[] = [];
let destroyed = 0;

vi.mock("./encoder", () => ({
  uploadAndShrink: () => ({ width: 0, height: 0, imageBuf: {}, halfBuf: {}, halfBytes: 0, destroy: () => void destroyed++ }),
  // One "readback" per call: every block gets the single finalist (domain 0, iso 0).
  searchLevel: async (_d: unknown, _r: unknown, level: { size: number; ranges: unknown[] }) => {
    calls.push({ size: level.size, ranges: level.ranges.length });
    const words = new Uint32Array(level.ranges.length * RESULT_WORDS_PER_RANGE);
    const one = packFinalists([{ key: 0, err: 1 }]);
    for (let i = 0; i < level.ranges.length; i++) words.set(one, i * RESULT_WORDS_PER_RANGE);
    return { ok: true, words, dispatches: 1 };
  },
}));

const { encodeGpuQuadtree } = await import("./qtencoder");

const BIG = 2 ** 31;
function fakeGpu(limits: Record<string, number> = {}): GpuSuccess {
  const device = {
    pushErrorScope: () => undefined,
    popErrorScope: async () => null,
  } as unknown as GPUDevice;
  return {
    ok: true,
    device,
    adapter: { vendor: "acme", architecture: "x", device: "", description: "Fake", label: "acme" },
    limits: {
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeX: 256,
      maxComputeWorkgroupStorageSize: 16384,
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: BIG,
      maxBufferSize: BIG,
      ...limits,
    },
    health: { lost: null },
  };
}

const plane = generateImage("noise", 32, 32, 7);

describe("encodeGpuQuadtree (fake device)", () => {
  beforeEach(() => {
    calls.length = 0;
    destroyed = 0;
  });

  it("reads back once per level, never more, and splits through all three levels", async () => {
    const r = await encodeGpuQuadtree(fakeGpu(), plane, { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: 0 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(calls.map((c) => c.size)).toEqual([16, 8, 4]);
    expect(calls.map((c) => c.ranges)).toEqual([4, 16, 64]);
    expect(r.levels.map((l) => l.size)).toEqual([16, 8, 4]);
    expect(r.levels.map((l) => l.ranges)).toEqual([4, 16, 64]);
    expect(r.encoding.transforms[0]).toHaveLength(64);
    expect(destroyed).toBe(1);
  });

  it("with an infinite threshold searches only the first level", async () => {
    const r = await encodeGpuQuadtree(fakeGpu(), plane, { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: Infinity });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    if (r.ok) expect(r.encoding.transforms[0]).toHaveLength(4);
  });

  it("reports limit-insufficient when a limit is short, before any GPU work", async () => {
    const r = await encodeGpuQuadtree(fakeGpu({ maxComputeWorkgroupStorageSize: 1024 }), plane);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("limit-insufficient");
      expect(r.message).toContain("maxComputeWorkgroupStorageSize");
    }
    expect(calls).toHaveLength(0);
  });

  it("needs a storage buffer for the range list (7 per stage)", async () => {
    const r = await encodeGpuQuadtree(fakeGpu({ maxStorageBuffersPerShaderStage: 6 }), plane);
    expect(!r.ok && r.code).toBe("limit-insufficient");
  });

  it("returns device-lost for a lost device", async () => {
    const gpu = fakeGpu();
    gpu.health.lost = { reason: "destroyed", message: "test" };
    const r = await encodeGpuQuadtree(gpu, plane);
    expect(!r.ok && r.code).toBe("device-lost");
  });

  it("reports unsupported-params for an odd domain stride at some level", async () => {
    const r = await encodeGpuQuadtree(fakeGpu(), plane, { ...DEFAULT_QUADTREE_PARAMS, domainStride: 2 });
    expect(!r.ok && r.code).toBe("unsupported-params");
  });

  it("throws the CPU RangeErrors for invalid input", async () => {
    await expect(encodeGpuQuadtree(fakeGpu(), makePlane(24, 32))).rejects.toBeInstanceOf(RangeError);
    await expect(encodeGpuQuadtree(fakeGpu(), makePlane(16, 16))).rejects.toBeInstanceOf(RangeError);
    await expect(
      encodeGpuQuadtree(fakeGpu(), plane, { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: Number.NaN }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(calls).toHaveLength(0);
  });
});
