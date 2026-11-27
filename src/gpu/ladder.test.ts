// Host-side tests of LadderView (effects spec task 10.1; R5.7, R10.4, R10.7).
// Fake device, no WebGPU: records what the host asks for. The oracle against the
// core reference runs on the real GPU in /selftest (src/app/selftest-ladder.ts).
// These tests fail until src/gpu/ladder.ts exists (task 10.3).
import { describe, expect, it } from "vitest";
import { makePlane } from "../core/image";
import { toRealTransforms } from "../core/realdecode";
import { syntheticEncoding } from "../core/synthetic";
import { createGpuDecoder } from "./decoder";
import { requiredDecodeLimits } from "./decodelayout";
import type { GpuSuccess } from "./device";
import { LadderView } from "./ladder";
import { ladderDispatch, requiredLadderLimits } from "./ladderlayout";

const W = 32;
const H = 32;
const enc = syntheticEncoding(W, H, 7, { forceMixed: true });
const ts = toRealTransforms(enc);
const start = makePlane(W, H, new Float32Array(W * H).fill(100));

interface FakeBuffer { label?: string | undefined; size: number }
interface FakeGroup { desc: GPUBindGroupDescriptor }

function maxMerge(...maps: Record<string, number>[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of maps) for (const [k, v] of Object.entries(m)) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}

/** Limits that fit a 32x32 decoder and a small ladder output, but not a 2048x2048 output. */
function smallLimits(): Record<string, number> {
  const l = maxMerge(requiredDecodeLimits(W, H, ts.length), requiredLadderLimits(W, H, ts.length, 128, 128));
  return { ...l, maxStorageBufferBindingSize: Math.max(l.maxStorageBufferBindingSize!, 1 << 20) };
}

function fake(limits: Record<string, number>) {
  const log = {
    layouts: [] as GPUBindGroupLayoutDescriptor[],
    pipelines: [] as GPUComputePipelineDescriptor[],
    groups: [] as FakeGroup[],
    passes: 0,
    dispatches: [] as [number, number][],
    boundGroups: [] as FakeGroup[],
    submits: 0,
    buffers: [] as FakeBuffer[],
    writes: [] as { label: string; data: ArrayBufferView }[],
  };
  const st = { failScopes: false };
  const device = {
    createBuffer(d: GPUBufferDescriptor) {
      const b = { label: d.label, size: d.size, destroy() {}, unmap() {}, mapAsync: async () => {}, getMappedRange: () => new Float32Array(d.size / 4).buffer };
      log.buffers.push(b);
      return b;
    },
    createShaderModule: () => ({}),
    createBindGroupLayout(d: GPUBindGroupLayoutDescriptor) { log.layouts.push(d); return {}; },
    createPipelineLayout: () => ({}),
    createComputePipeline(d: GPUComputePipelineDescriptor) { log.pipelines.push(d); return {}; },
    createBindGroup(d: GPUBindGroupDescriptor) { const g = { desc: d }; log.groups.push(g); return g; },
    createCommandEncoder: () => ({
      beginComputePass() {
        log.passes++;
        return {
          setPipeline() {},
          setBindGroup(_i: number, g: FakeGroup) { log.boundGroups.push(g); },
          dispatchWorkgroups(x: number, y: number) { log.dispatches.push([x, y]); },
          end() {},
        };
      },
      copyBufferToBuffer() {},
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(b: FakeBuffer, _offset: number, data: ArrayBufferView) { log.writes.push({ label: b.label ?? "", data }); },
      submit() { log.submits++; },
      onSubmittedWorkDone: async () => {},
    },
    pushErrorScope() {},
    popErrorScope: async () => (st.failScopes ? { message: "fake validation failure" } : null),
  };
  const health = { lost: null as null | { reason: string; message: string } };
  const gpu = {
    ok: true, device, health, limits,
    adapter: { vendor: "", architecture: "", device: "", description: "", label: "fake" },
  } as unknown as GpuSuccess;
  return { gpu, log, st, health };
}

async function make(limits = smallLimits()) {
  const f = fake(limits);
  const dc = await createGpuDecoder(f.gpu, { width: W, height: H, transforms: ts, zoom: 1, start });
  if (!dc.ok) throw new Error(`decoder failed: ${dc.message}`);
  const lc = await LadderView.create(f.gpu, dc.decoder, ts);
  if (!lc.ok) throw new Error(`ladder failed: ${lc.message}`);
  return { ...f, d: dc.decoder, ladder: lc.ladder };
}

const P = { L: 3, ox: 0, oy: 0, outW: 64, outH: 48, z64: 8 * 64 };

/** Buffer bound at `binding` in a recorded bind group. */
function bound(g: FakeGroup, binding: number): unknown {
  return (g.desc.entries as GPUBindGroupEntry[]).find((e) => e.binding === binding)?.resource
    && ((g.desc.entries as GPUBindGroupEntry[]).find((e) => e.binding === binding)!.resource as GPUBufferBinding).buffer;
}

describe("LadderView host code", () => {
  it("uses an explicit layout, never auto, and binds the decoder's buffers without copying", async () => {
    const m = await make();
    const mine = m.log.pipelines[m.log.pipelines.length - 1]!;
    expect(mine.layout).not.toBe("auto");
    const groups = m.log.groups.slice(-2);
    expect(groups).toHaveLength(2); // one bind group per decoder ping-pong buffer
    for (const g of groups) {
      expect(bound(g, 2)).toBe(m.d.transformBuffer);
      expect(bound(g, 3)).toBe(m.d.soBuffer);
    }
    // The two groups read different base images (bindings 4).
    expect(bound(groups[0]!, 4)).not.toBe(bound(groups[1]!, 4));
  });

  it("records exactly one compute dispatch of ladderDispatch(outW, outH) per run", async () => {
    const m = await make();
    expect((await m.ladder.resize(P.outW, P.outH)).ok).toBe(true);
    m.log.passes = 0;
    m.log.dispatches.length = 0;
    const e = m.gpu.device.createCommandEncoder();
    m.ladder.run(e, P);
    expect(m.log.passes).toBe(1);
    const { x, y } = ladderDispatch(P.outW, P.outH);
    expect(m.log.dispatches).toEqual([[x, y]]);
  });

  it("binds the bind group that reads the decoder's current image, before and after step", async () => {
    const m = await make();
    await m.ladder.resize(P.outW, P.outH);
    const readNow = (): unknown => {
      m.log.boundGroups.length = 0;
      m.ladder.run(m.gpu.device.createCommandEncoder(), P);
      expect(m.log.boundGroups).toHaveLength(1);
      return bound(m.log.boundGroups[0]!, 4);
    };
    const before = m.d.currentImage;
    expect(readNow()).toBe(before);
    expect((await m.d.step(1)).ok).toBe(true);
    const after = m.d.currentImage;
    expect(after).not.toBe(before);
    expect(readNow()).toBe(after);
    expect((await m.d.step(2)).ok).toBe(true); // two flips: back to the first buffer
    expect(readNow()).toBe(m.d.currentImage);
  });

  it("exposes the f32 output buffer sized outW * outH * 4 after resize", async () => {
    const m = await make();
    expect((await m.ladder.resize(70, 30)).ok).toBe(true);
    expect((m.ladder.output as unknown as FakeBuffer).size).toBe(70 * 30 * 4);
  });

  it("returns limit-insufficient naming the limit for an oversize output, and keeps the old output", async () => {
    const m = await make();
    await m.ladder.resize(64, 64);
    const old = m.ladder.output;
    const r = await m.ladder.resize(2048, 2048);
    expect(r).toMatchObject({ ok: false, code: "limit-insufficient" });
    if (!r.ok) expect(r.message).toMatch(/maxStorageBufferBindingSize|maxBufferSize/);
    expect(m.ladder.output).toBe(old);
  });

  it("returns limit-insufficient from create when the device cannot hold the ladder buffers", async () => {
    const f = fake(smallLimits());
    const dc = await createGpuDecoder(f.gpu, { width: W, height: H, transforms: ts, zoom: 1, start });
    if (!dc.ok) throw new Error(dc.message);
    const poor = fake({ ...smallLimits(), maxStorageBuffersPerShaderStage: 4 });
    const r = await LadderView.create(poor.gpu, dc.decoder, ts);
    expect(r).toMatchObject({ ok: false, code: "limit-insufficient" });
    if (!r.ok) expect(r.message).toMatch(/maxStorageBuffersPerShaderStage: required 5, actual 4/);
  });

  it("throws RangeError for a level beyond LEVEL_MAX", async () => {
    const m = await make();
    await m.ladder.resize(P.outW, P.outH);
    expect(() => m.ladder.run(m.gpu.device.createCommandEncoder(), { ...P, L: 11 })).toThrow(RangeError);
  });

  it("returns device-lost for resize and readback after the device is lost", async () => {
    const m = await make();
    m.health.lost = { reason: "unknown", message: "gone" };
    expect(await m.ladder.resize(64, 64)).toMatchObject({ ok: false, code: "device-lost" });
    expect(await m.ladder.readback()).toMatchObject({ ok: false, code: "device-lost" });
  });

  it("returns device-lost from create when the device was already lost", async () => {
    const f = fake(smallLimits());
    const dc = await createGpuDecoder(f.gpu, { width: W, height: H, transforms: ts, zoom: 1, start });
    if (!dc.ok) throw new Error(dc.message);
    f.health.lost = { reason: "destroyed", message: "bye" };
    expect(await LadderView.create(f.gpu, dc.decoder, ts)).toMatchObject({ ok: false, code: "device-lost" });
  });

  it("returns validation-error when an error scope reports one", async () => {
    const m = await make();
    m.st.failScopes = true;
    expect(await m.ladder.resize(64, 64)).toMatchObject({ ok: false, code: "validation-error" });
  });
});

describe("LadderView chroma shift (colour spec R5.1)", () => {
  /** The words of the last write to the params uniform. */
  const lastParams = (m: Awaited<ReturnType<typeof make>>): Uint32Array => {
    const w = [...m.log.writes].reverse().find((x) => x.label === "ladder-params");
    if (!w) throw new Error("no params write recorded");
    return new Uint32Array(w.data.buffer, w.data.byteOffset, w.data.byteLength / 4);
  };

  it("writes the shift into word 10 of the params uniform; omitted means 0", async () => {
    const m = await make();
    await m.ladder.resize(P.outW, P.outH);
    m.ladder.run(m.gpu.device.createCommandEncoder(), P);
    expect(lastParams(m)[10]).toBe(0);
    m.ladder.run(m.gpu.device.createCommandEncoder(), { ...P, shift: 1 });
    expect(lastParams(m)[10]).toBe(1);
    m.ladder.run(m.gpu.device.createCommandEncoder(), { ...P, shift: 0 });
    expect(lastParams(m)[10]).toBe(0);
  });

  it("throws RangeError for a shift other than 0 and 1", async () => {
    const m = await make();
    await m.ladder.resize(P.outW, P.outH);
    expect(() => m.ladder.run(m.gpu.device.createCommandEncoder(), { ...P, shift: 2 as unknown as 0 })).toThrow(RangeError);
  });
});
