import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { makePlane } from "../core/image";
import { OVERLAP_SHIFTS, type OverlappedEncoding } from "../core/overlap";
import { syntheticEncoding } from "../core/synthetic";
import type { GpuSuccess } from "./device";
import { OverlapDecoder, blendBindGroupLayoutEntries } from "./overlapdecoder";
import {
  BLEND_PARAMS_BYTES,
  blendOffsets,
  packBlendParams,
  packWeights,
  requiredOverlapLimits,
  unpackBlendParams,
} from "./overlaplayout";

const W = 32;
const H = 32;
const PAD = 16;

function makeEnc(): OverlappedEncoding {
  return {
    width: W,
    height: H,
    pad: PAD,
    shifts: OVERLAP_SHIFTS,
    grids: OVERLAP_SHIFTS.map((_, g) => syntheticEncoding(W + PAD, H + PAD, 10 + g, { forceMixed: true })),
  };
}

function fake(limits?: Record<string, number>) {
  const log = {
    buffers: [] as { label?: string | undefined; size: number }[],
    writes: [] as { label?: string | undefined; bytes: number }[],
    passes: [] as { label?: string | undefined; dispatch?: [number, number] }[],
    submits: 0,
  };
  const device = {
    createBuffer(d: GPUBufferDescriptor) {
      log.buffers.push({ label: d.label, size: d.size });
      return {
        label: d.label,
        destroy() {},
        unmap() {},
        mapAsync: async () => {},
        getMappedRange: () => new Float32Array(d.size / 4).buffer,
      };
    },
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass(d: GPUComputePassDescriptor) {
        const p: { label?: string | undefined; dispatch?: [number, number] } = { label: d.label };
        log.passes.push(p);
        return {
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups(x: number, y: number) { p.dispatch = [x, y]; },
          end() {},
        };
      },
      copyBufferToBuffer() {},
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(b: { label?: string }, _o: number, data: ArrayBufferView) {
        log.writes.push({ label: b.label, bytes: data.byteLength });
      },
      submit() { log.submits++; },
      onSubmittedWorkDone: async () => {},
    },
    pushErrorScope() {},
    popErrorScope: async () => null,
  };
  const big = requiredOverlapLimits(W, H, PAD, 4, 100000);
  const gpu = {
    ok: true,
    device,
    adapter: { vendor: "", architecture: "", device: "", description: "", label: "fake" },
    limits: limits ?? big,
    health: { lost: null },
  } as unknown as GpuSuccess;
  return { gpu, log };
}

describe("overlaplayout", () => {
  it("Feature: adaptive-blocks, Property 17: blend params round-trip", () => {
    const n = fc.integer({ min: 0, max: 1 << 20 });
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1 << 20 }),
        fc.integer({ min: 1, max: 1 << 20 }),
        fc.integer({ min: 1, max: 1 << 20 }),
        fc.array(fc.tuple(n, n), { minLength: 4, maxLength: 4 }),
        (outW, outH, srcW, offs) => {
          const offsets = offs as [number, number][];
          const w = packBlendParams({ outW, outH, srcW, offsets });
          expect(w.byteLength).toBe(BLEND_PARAMS_BYTES);
          expect(unpackBlendParams(w)).toEqual({ outW, outH, srcW, offsets });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("Feature: adaptive-blocks, Property 17: required limits are monotone", () => {
    const a = fc.record({
      w: fc.integer({ min: 16, max: 2048 }),
      h: fc.integer({ min: 16, max: 2048 }),
      k: fc.integer({ min: 1, max: 8 }),
      t: fc.integer({ min: 1, max: 100000 }),
    });
    fc.assert(
      fc.property(a, a, (x, y) => {
        const lo = requiredOverlapLimits(Math.min(x.w, y.w), Math.min(x.h, y.h), PAD, Math.min(x.k, y.k), Math.min(x.t, y.t));
        const hi = requiredOverlapLimits(Math.max(x.w, y.w), Math.max(x.h, y.h), PAD, Math.max(x.k, y.k), Math.max(x.t, y.t));
        for (const key of Object.keys(lo)) expect(hi[key]!).toBeGreaterThanOrEqual(lo[key]!);
      }),
      { numRuns: 100 },
    );
  });

  it("offsets are k * shift; weights pack plane by plane; bad input throws", () => {
    expect(blendOffsets(OVERLAP_SHIFTS, 2)).toEqual([[0, 0], [16, 0], [0, 16], [16, 16]]);
    const packed = packWeights([1, 2, 3, 4].map((v) => new Float32Array(3).fill(v)));
    expect([...packed]).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4]);
    expect(() => packWeights([new Float32Array(1)])).toThrow(RangeError);
    expect(() => packBlendParams({ outW: 0, outH: 1, srcW: 1, offsets: [[0, 0], [0, 0], [0, 0], [0, 0]] })).toThrow(RangeError);
  });

  it("blend bind group layout matches blend.wgsl bindings", () => {
    expect(blendBindGroupLayoutEntries().map((e) => [e.binding, e.buffer?.type])).toEqual([
      [0, "uniform"], [1, "read-only-storage"], [2, "read-only-storage"], [3, "read-only-storage"],
      [4, "read-only-storage"], [5, "read-only-storage"], [6, "storage"],
    ]);
  });
});

describe("OverlapDecoder (fake device)", () => {
  const enc = makeEnc();
  const start = makePlane(W, H, new Float32Array(W * H).fill(90));

  async function make() {
    const f = fake();
    const r = await OverlapDecoder.create(f.gpu, enc, 2, start);
    if (!r.ok) throw new Error(r.message);
    return { ...f, d: r.decoder };
  }

  it("creates four decoders, uploads the weights once and the blend params once", async () => {
    const m = await make();
    expect(m.log.buffers.filter((b) => b.label === "decode-so")).toHaveLength(4);
    const w = m.log.writes.filter((x) => x.label === "blend-weights");
    expect(w).toHaveLength(1);
    expect(w[0]!.bytes).toBe(4 * (W * 2) * (H * 2) * 4);
    expect(m.log.writes.filter((x) => x.label === "blend-params")[0]!.bytes).toBe(BLEND_PARAMS_BYTES);
    expect(m.d.outputWidth).toBe(W * 2);
  });

  it("updateSO writes the four s/o buffers and nothing else", async () => {
    const m = await make();
    const buffers = m.log.buffers.length;
    const writes = m.log.writes.length;
    const submits = m.log.submits;
    m.d.updateSO(enc.grids.map((g) => new Float32Array(2 * g.transforms[0]!.length)));
    const added = m.log.writes.slice(writes);
    expect(added.map((x) => x.label)).toEqual(["decode-so", "decode-so", "decode-so", "decode-so"]);
    expect(added.map((x) => x.bytes)).toEqual(enc.grids.map((g) => 8 * g.transforms[0]!.length));
    expect(m.log.buffers).toHaveLength(buffers);
    expect(m.log.submits).toBe(submits);
    expect(() => m.d.updateSO([new Float32Array(2)])).toThrow(RangeError);
    expect(() => m.d.updateSO(enc.grids.map(() => new Float32Array(3)))).toThrow(RangeError);
  });

  it("step(n) runs n iterations per grid, one submit each, then one blend", async () => {
    const m = await make();
    const passes0 = m.log.passes.length;
    const submits0 = m.log.submits;
    const r = await m.d.step(3);
    expect(r.ok).toBe(true);
    const passes = m.log.passes.slice(passes0);
    expect(passes.filter((p) => p.label?.startsWith("decode-iteration"))).toHaveLength(12);
    const blends = passes.filter((p) => p.label === "blend");
    expect(blends).toHaveLength(1);
    expect(passes.at(-1)!.label).toBe("blend");
    expect(blends[0]!.dispatch).toEqual([8, 8]);
    expect(m.log.submits - submits0).toBe(5);
    expect(m.d.iteration).toBe(3);
    await expect(m.d.step(-1)).rejects.toThrow(RangeError);
  });

  it("readback returns the output size; destroy makes later calls throw", async () => {
    const m = await make();
    const r = await m.d.readback();
    expect(r.ok && [r.value.width, r.value.height]).toEqual([W * 2, H * 2]);
    m.d.destroy();
    expect(() => m.d.updateSO([])).toThrow();
  });

  it("returns limit-insufficient naming the limit and allocates nothing", async () => {
    const lim = { ...requiredOverlapLimits(W, H, PAD, 2, 100000), maxStorageBuffersPerShaderStage: 5 };
    const f = fake(lim);
    const r = await OverlapDecoder.create(f.gpu, enc, 2, start);
    expect(r).toMatchObject({ ok: false, code: "limit-insufficient" });
    if (!r.ok) expect(r.message).toMatch(/maxStorageBuffersPerShaderStage: required 6, actual 5/);
    expect(f.log.buffers).toHaveLength(0);
  });

  it("throws RangeError for bad zoom and start size", async () => {
    const f = fake();
    await expect(OverlapDecoder.create(f.gpu, enc, 0)).rejects.toThrow(RangeError);
    await expect(OverlapDecoder.create(f.gpu, enc, 1, makePlane(16, 16, new Float32Array(256)))).rejects.toThrow(RangeError);
  });
});
