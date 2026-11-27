// Host-side tests of Present (effects spec task 10.1; R11.1). Fake device and canvas
// context. Fails until src/gpu/present.ts exists (task 10.3).
import { describe, expect, it } from "vitest";
import type { GpuSuccess } from "./device";
import { Present } from "./present";

function fake() {
  const log = {
    renderPasses: 0,
    computePasses: 0,
    draws: [] as number[],
    copies: 0,
    mapAsync: 0,
    mapReadBuffers: 0,
    pipelines: [] as GPURenderPipelineDescriptor[],
    configured: [] as GPUCanvasConfiguration[],
    submits: 0,
    layouts: [] as GPUBindGroupLayoutDescriptor[],
    groups: [] as GPUBindGroupDescriptor[],
    writes: [] as { label: string; data: ArrayBufferView }[],
    modules: 0,
  };
  const st = { failScopes: false };
  const device = {
    createBuffer(d: GPUBufferDescriptor) {
      if (d.usage & 0x1) log.mapReadBuffers++; // GPUBufferUsage.MAP_READ
      return { label: d.label, size: d.size, destroy() {}, mapAsync: async () => { log.mapAsync++; } };
    },
    createShaderModule: () => { log.modules++; return {}; },
    createPipelineLayout: () => ({}),
    createRenderPipeline(d: GPURenderPipelineDescriptor) { log.pipelines.push(d); return {}; },
    createBindGroupLayout(d: GPUBindGroupLayoutDescriptor) { log.layouts.push(d); return {}; },
    createBindGroup(d: GPUBindGroupDescriptor) { log.groups.push(d); return {}; },
    createCommandEncoder: () => ({
      beginRenderPass() {
        log.renderPasses++;
        return { setPipeline() {}, setBindGroup() {}, draw(n: number) { log.draws.push(n); }, end() {} };
      },
      beginComputePass() { log.computePasses++; return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }; },
      copyBufferToBuffer() { log.copies++; },
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(b: { label?: string }, _o: number, data: ArrayBufferView) { log.writes.push({ label: b.label ?? "", data }); },
      submit() { log.submits++; },
      onSubmittedWorkDone: async () => {},
    },
    pushErrorScope() {},
    popErrorScope: async () => (st.failScopes ? { message: "fake validation failure" } : null),
  };
  const health = { lost: null as null | { reason: string; message: string } };
  const gpu = {
    ok: true, device, health, limits: {},
    adapter: { vendor: "", architecture: "", device: "", description: "", label: "fake" },
  } as unknown as GpuSuccess;
  const context = {
    configure(c: GPUCanvasConfiguration) { log.configured.push(c); },
    getCurrentTexture: () => ({ createView: () => ({}) }),
  } as unknown as GPUCanvasContext;
  return { gpu, log, st, health, context };
}

async function make() {
  const f = fake();
  const r = await Present.create(f.gpu, f.context, "bgra8unorm");
  if (!r.ok) throw new Error(`present failed: ${r.message}`);
  const image = f.gpu.device.createBuffer({ size: 64 * 48 * 4, usage: 0x80 });
  return { ...f, present: r.present, image };
}

describe("Present", () => {
  it("builds a render pipeline for the canvas format with an explicit layout", async () => {
    const m = await make();
    expect(m.log.pipelines).toHaveLength(1);
    expect(m.log.pipelines[0]!.layout).not.toBe("auto");
    const target = (m.log.pipelines[0]!.fragment as GPUFragmentState).targets[0] as GPUColorTargetState;
    expect(target.format).toBe("bgra8unorm");
  });

  it("records one render pass with one fullscreen-triangle draw and no readback", async () => {
    const m = await make();
    const before = { mapRead: m.log.mapReadBuffers };
    const e = m.gpu.device.createCommandEncoder();
    m.present.draw(e, m.image, 64, 48);
    expect(m.log.renderPasses).toBe(1);
    expect(m.log.draws).toEqual([3]);
    expect(m.log.computePasses).toBe(0);
    expect(m.log.copies).toBe(0);
    expect(m.log.mapAsync).toBe(0);
    expect(m.log.mapReadBuffers).toBe(before.mapRead);
  });

  it("returns device-lost from create when the device was already lost", async () => {
    const f = fake();
    f.health.lost = { reason: "destroyed", message: "bye" };
    expect(await Present.create(f.gpu, f.context, "bgra8unorm")).toMatchObject({ ok: false, code: "device-lost" });
  });

  it("returns validation-error from create when an error scope reports one", async () => {
    const f = fake();
    f.st.failScopes = true;
    expect(await Present.create(f.gpu, f.context, "bgra8unorm")).toMatchObject({ ok: false, code: "validation-error" });
  });

  it("throws RangeError for a non-positive output size", async () => {
    const m = await make();
    expect(() => m.present.draw(m.gpu.device.createCommandEncoder(), m.image, 0, 48)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Colour spec task 7.1 (R5.2): Present.create(..., { colour: true }) builds a second pipeline
// with the fs_colour entry point; drawColour binds Y, Cb and Cr. The grey tests above stay as
// they were: the colour pipeline is only built when asked for, so a grey viewer allocates
// nothing extra.
// ---------------------------------------------------------------------------

async function makeColour() {
  const f = fake();
  const r = await Present.create(f.gpu, f.context, "bgra8unorm", { colour: true });
  if (!r.ok) throw new Error(`present failed: ${r.message}`);
  const buf = () => f.gpu.device.createBuffer({ size: 64 * 48 * 4, usage: 0x80 });
  return { ...f, present: r.present, y: buf(), cb: buf(), cr: buf() };
}

describe("Present colour mode", () => {
  it("builds the grey pipeline only without the option, and two pipelines with { colour: true }", async () => {
    const grey = await make();
    expect(grey.log.pipelines).toHaveLength(1);
    const col = await makeColour();
    expect(col.log.pipelines).toHaveLength(2);
    const [g, c] = col.log.pipelines;
    expect((g!.fragment as GPUFragmentState).entryPoint).toBe("fs");
    expect((c!.fragment as GPUFragmentState).entryPoint).toBe("fs_colour");
    expect(c!.layout).not.toBe("auto");
    expect(((c!.fragment as GPUFragmentState).targets[0] as GPUColorTargetState).format).toBe("bgra8unorm");
  });

  it("the colour layout has a uniform and three read-only storage buffers; the grey layout is unchanged", async () => {
    const col = await makeColour();
    expect(col.log.layouts).toHaveLength(2);
    const [greyLayout, colourLayout] = col.log.layouts;
    expect((greyLayout!.entries as GPUBindGroupLayoutEntry[]).map((e) => e.binding)).toEqual([0, 1]);
    const entries = colourLayout!.entries as GPUBindGroupLayoutEntry[];
    expect(entries.map((e) => e.binding)).toEqual([0, 1, 2, 3]);
    expect(entries[0]!.buffer!.type).toBe("uniform");
    for (const e of entries.slice(1)) expect(e.buffer!.type).toBe("read-only-storage");
  });

  it("drawColour records one render pass and one draw(3), binds Y, Cb and Cr, writes the size, and reads nothing back", async () => {
    const m = await makeColour();
    const e = m.gpu.device.createCommandEncoder();
    m.present.drawColour(e, m.y, m.cb, m.cr, 64, 48);
    expect(m.log.renderPasses).toBe(1);
    expect(m.log.draws).toEqual([3]);
    expect(m.log.computePasses).toBe(0);
    expect(m.log.copies).toBe(0);
    expect(m.log.mapAsync).toBe(0);
    const group = m.log.groups[m.log.groups.length - 1]!;
    const entries = group.entries as GPUBindGroupEntry[];
    expect(entries.map((x) => x.binding)).toEqual([0, 1, 2, 3]);
    expect((entries[1]!.resource as GPUBufferBinding).buffer).toBe(m.y);
    expect((entries[2]!.resource as GPUBufferBinding).buffer).toBe(m.cb);
    expect((entries[3]!.resource as GPUBufferBinding).buffer).toBe(m.cr);
    const w = m.log.writes[m.log.writes.length - 1]!;
    expect(Array.from(new Uint32Array(w.data.buffer, w.data.byteOffset, 4))).toEqual([64, 48, 0, 0]);
  });

  it("drawColour throws a clear Error when the colour pipeline was not requested at create", async () => {
    const m = await make();
    const buf = m.image;
    expect(() => m.present.drawColour(m.gpu.device.createCommandEncoder(), buf, buf, buf, 64, 48)).toThrow(/colour/i);
  });

  it("drawColour throws RangeError for a non-positive or fractional size", async () => {
    const m = await makeColour();
    const e = m.gpu.device.createCommandEncoder();
    expect(() => m.present.drawColour(e, m.y, m.cb, m.cr, 0, 48)).toThrow(RangeError);
    expect(() => m.present.drawColour(e, m.y, m.cb, m.cr, 64, 1.5)).toThrow(RangeError);
  });

  it("the grey draw is unchanged in colour mode: one pass, one draw, the two-entry bind group", async () => {
    const m = await makeColour();
    m.log.groups.length = 0;
    m.present.draw(m.gpu.device.createCommandEncoder(), m.y, 64, 48);
    expect(m.log.renderPasses).toBe(1);
    expect((m.log.groups[0]!.entries as GPUBindGroupEntry[]).map((x) => x.binding)).toEqual([0, 1]);
  });
});
