import { describe, expect, it } from "vitest";
import { makePlane } from "../core/image";
import { toRealTransforms } from "../core/realdecode";
import { syntheticEncoding } from "../core/synthetic";
import {
  createGpuDecoder,
  decodeBindGroupLayoutEntries,
  decodeGpu,
  GpuDecoder,
  probeDecodeShader,
  PROBE_EMPTY_REASON,
} from "./decoder";
import { requiredDecodeLimits } from "./decodelayout";
import type { GpuSuccess } from "./device";

interface FakeOpts {
  limits?: Record<string, number>;
  /** Value every mapped readback word has (as f32). */
  mappedFill?: number;
}

function fake(o: FakeOpts = {}) {
  const log = {
    buffers: [] as { label?: string | undefined; size: number; usage: number }[],
    writes: [] as { label?: string | undefined; offset: number; bytes: number; words?: Uint32Array }[],
    passes: 0,
    dispatches: [] as [number, number][],
    submits: 0,
    copies: 0,
    layouts: [] as GPUBindGroupLayoutDescriptor[],
    pipelines: [] as GPUComputePipelineDescriptor[],
    groups: 0,
  };
  const st = { failScopes: false, mapFails: false };
  const device = {
    createBuffer(d: GPUBufferDescriptor) {
      log.buffers.push({ label: d.label, size: d.size, usage: d.usage });
      return {
        label: d.label,
        destroy() {},
        unmap() {},
        mapAsync: async () => {
          if (st.mapFails) throw new Error("map rejected");
        },
        getMappedRange: () => {
          const f = new Float32Array(d.size / 4).fill(o.mappedFill ?? 0);
          return f.buffer;
        },
      };
    },
    createShaderModule: () => ({}),
    createBindGroupLayout(d: GPUBindGroupLayoutDescriptor) { log.layouts.push(d); return {}; },
    createPipelineLayout: () => ({}),
    createComputePipeline(d: GPUComputePipelineDescriptor) { log.pipelines.push(d); return {}; },
    createBindGroup() { log.groups++; return {}; },
    createCommandEncoder: () => ({
      beginComputePass() {
        log.passes++;
        return {
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups(x: number, y: number) { log.dispatches.push([x, y]); },
          end() {},
        };
      },
      copyBufferToBuffer() { log.copies++; },
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(b: { label?: string }, offset: number, data: ArrayBufferView) {
        const words = data.byteLength % 4 === 0 ? new Uint32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) : undefined;
        log.writes.push({ label: b.label, offset, bytes: data.byteLength, ...(words ? { words } : {}) });
      },
      submit() { log.submits++; },
      onSubmittedWorkDone: async () => {},
    },
    pushErrorScope() {},
    popErrorScope: async () => (st.failScopes ? { message: "fake validation failure" } : null),
  };
  const limits = o.limits ?? requiredDecodeLimits(4096, 4096, 4096);
  const gpu = {
    ok: true,
    device,
    adapter: { vendor: "", architecture: "", device: "", description: "", label: "fake" },
    limits,
    health: { lost: null as null | { reason: string; message: string } },
  } as unknown as GpuSuccess;
  return { gpu, log, st, health: (gpu as { health: { lost: unknown } }).health };
}

const W = 32;
const H = 32;
const enc = syntheticEncoding(W, H, 7, { forceMixed: true });
const ts = toRealTransforms(enc);
const start = makePlane(W, H, new Float32Array(W * H).fill(100));
const init = { width: W, height: H, transforms: ts, zoom: 2, start };

async function make(o: FakeOpts = {}) {
  const f = fake(o);
  const r = await createGpuDecoder(f.gpu, init);
  if (!r.ok) throw new Error(`create failed: ${r.message}`);
  return { ...f, d: r.decoder };
}

describe("decodeBindGroupLayoutEntries", () => {
  it("equals the D3 binding table", () => {
    const e = decodeBindGroupLayoutEntries();
    expect(e.map((x) => [x.binding, x.buffer?.type])).toEqual([
      [0, "uniform"],
      [1, "read-only-storage"],
      [2, "read-only-storage"],
      [3, "read-only-storage"],
      [4, "read-only-storage"],
      [5, "storage"],
    ]);
    expect(e.every((x) => x.visibility === 4)).toBe(true);
  });
});

describe("createGpuDecoder", () => {
  it("uses an explicit layout (never auto) and creates two ping-pong bind groups", async () => {
    const { log, d } = await make();
    expect(log.layouts).toHaveLength(1);
    expect(log.pipelines[0]!.layout).not.toBe("auto");
    expect(log.groups).toBe(2);
    expect(d).toBeInstanceOf(GpuDecoder);
    expect(d.canvasWidth).toBe(W * 2);
  });

  it("returns limit-insufficient naming the limits and allocates no buffers", async () => {
    const f = fake({ limits: { ...requiredDecodeLimits(W * 2, H * 2, ts.length), maxStorageBuffersPerShaderStage: 4 } });
    const r = await createGpuDecoder(f.gpu, init);
    expect(r).toMatchObject({ ok: false, code: "limit-insufficient" });
    if (!r.ok) expect(r.message).toMatch(/maxStorageBuffersPerShaderStage: required 5, actual 4/);
    expect(f.log.buffers).toHaveLength(0);
  });

  it("returns device-lost when the device was lost before and after creation", async () => {
    const f = fake();
    f.health.lost = { reason: "destroyed", message: "bye" };
    expect(await createGpuDecoder(f.gpu, init)).toMatchObject({ ok: false, code: "device-lost" });

    const m = await make();
    m.health.lost = { reason: "unknown", message: "gone" };
    expect(await m.d.step(1)).toMatchObject({ ok: false, code: "device-lost" });
    expect(await m.d.readback()).toMatchObject({ ok: false, code: "device-lost" });
  });

  it("returns validation-error when an error scope reports one", async () => {
    const f = fake();
    f.st.failScopes = true;
    expect(await createGpuDecoder(f.gpu, init)).toMatchObject({ ok: false, code: "validation-error" });
    const m = await make();
    m.st.failScopes = true;
    const r = await m.d.step(1);
    expect(r).toMatchObject({ ok: false, code: "validation-error" });
  });

  it("throws RangeError for invalid zoom, start size, bad tiling and wrong so length", async () => {
    const f = fake();
    await expect(createGpuDecoder(f.gpu, { ...init, zoom: 0 })).rejects.toThrow(RangeError);
    await expect(createGpuDecoder(f.gpu, { ...init, zoom: 1.5 })).rejects.toThrow(RangeError);
    await expect(
      createGpuDecoder(f.gpu, { ...init, start: makePlane(16, 16, new Float32Array(256)) }),
    ).rejects.toThrow(/start is 16x16/);
    await expect(createGpuDecoder(f.gpu, { ...init, transforms: ts.slice(1) })).rejects.toThrow(/uncovered/);
    await expect(createGpuDecoder(f.gpu, { ...init, transforms: [...ts, ts[0]!] })).rejects.toThrow(/twice/);
    const bad = [{ ...ts[0]!, dx: W }, ...ts.slice(1)];
    await expect(createGpuDecoder(f.gpu, { ...init, transforms: bad })).rejects.toThrow(/domain rectangle/);
    const m = await make();
    expect(() => m.d.updateSO(new Float32Array(3))).toThrow(RangeError);
    await expect(m.d.step(-1)).rejects.toThrow(RangeError);
    await expect(m.d.setZoom(0)).rejects.toThrow(RangeError);
  });
});

describe("GpuDecoder", () => {
  it("updateSO records exactly one writeBuffer of 8 bytes per transform and nothing else", async () => {
    const m = await make();
    const buffers = m.log.buffers.length;
    const writes = m.log.writes.length;
    m.d.updateSO(new Float32Array(2 * ts.length));
    expect(m.log.writes).toHaveLength(writes + 1);
    expect(m.log.writes.at(-1)).toMatchObject({ label: "decode-so", offset: 0, bytes: 8 * ts.length });
    expect(m.log.buffers).toHaveLength(buffers);
    expect(m.log.submits).toBe(0);
  });

  it("step(n) records n passes in one submit with ceil(canvas/8) workgroups", async () => {
    const m = await make();
    const r = await m.d.step(3);
    expect(r.ok).toBe(true);
    expect(m.log.passes).toBe(3);
    expect(m.log.submits).toBe(1);
    expect(m.log.dispatches).toEqual([[8, 8], [8, 8], [8, 8]]);
    expect(m.d.iteration).toBe(3);
  });

  it("readback uses one staging buffer and maps rejection to readback-failed", async () => {
    const m = await make();
    const before = m.log.buffers.length;
    const ok = await m.d.readback();
    expect(ok.ok).toBe(true);
    if (ok.ok) expect([ok.value.width, ok.value.height]).toEqual([W * 2, H * 2]);
    expect(m.log.buffers.length).toBe(before + 1);
    m.st.mapFails = true;
    expect(await m.d.readback()).toMatchObject({ ok: false, code: "readback-failed", message: "map rejected" });
  });

  it("capture: iterate 0 needs no shader; others use one staging buffer and one submit", async () => {
    const m = await make();
    const zero = await m.d.capture([0]);
    expect(zero.ok && [...zero.value.keys()]).toEqual([0]);
    expect(m.log.passes).toBe(0);
    expect(m.log.submits).toBe(0);

    const before = m.log.buffers.length;
    const r = await m.d.capture([4, 0, 2, 2]);
    expect(r.ok && [...r.value.keys()].sort()).toEqual([0, 2, 4]);
    expect(m.log.passes).toBe(4);
    expect(m.log.submits).toBe(1);
    expect(m.log.copies).toBe(2);
    expect(m.log.buffers.length).toBe(before + 1);
    await expect(m.d.capture([-1])).rejects.toThrow(RangeError);
  });

  it("destroy makes later calls throw", async () => {
    const m = await make();
    m.d.destroy();
    expect(() => m.d.updateSO(new Float32Array(2 * ts.length))).toThrow();
  });

  it("setZoom and setTransforms rebuild resources and reset the iteration count", async () => {
    const m = await make();
    await m.d.step(2);
    expect((await m.d.setZoom(1)).ok).toBe(true);
    expect(m.d.canvasWidth).toBe(W);
    expect(m.d.iteration).toBe(0);
    expect((await m.d.setTransforms(ts)).ok).toBe(true);
  });
});

describe("GpuDecoder updateTransforms and buffer accessors (effects 9.1)", () => {
  const flipped = ts.map((t) => ({ ...t, iso: ((t.iso + 1) % 8) as typeof t.iso }));

  it("writes only the transform buffer: one writeBuffer, no allocation, no submit", async () => {
    const m = await make();
    const buffers = m.log.buffers.length;
    const writes = m.log.writes.length;
    const groups = m.log.groups;
    m.d.updateTransforms(flipped);
    expect(m.log.writes).toHaveLength(writes + 1);
    expect(m.log.writes.at(-1)).toMatchObject({ label: "decode-transforms", offset: 0, bytes: 24 * ts.length });
    expect(m.log.buffers).toHaveLength(buffers);
    expect(m.log.groups).toBe(groups);
    expect(m.log.submits).toBe(0);
  });

  it("keeps the image and the iteration count", async () => {
    const m = await make();
    await m.d.step(2);
    const image = m.d.currentImage;
    const rangeMapWrites = m.log.writes.filter((w) => w.label === "decode-rangeMap").length;
    m.d.updateTransforms(flipped);
    expect(m.d.iteration).toBe(2);
    expect(m.d.currentImage).toBe(image);
    expect(m.log.writes.filter((w) => w.label === "decode-rangeMap")).toHaveLength(rangeMapWrites);
    expect(m.log.writes.some((w) => w.label === "decode-imageA" && w.offset !== 0)).toBe(false);
  });

  it("accepts the unchanged geometry (same iso) too", async () => {
    const m = await make();
    expect(() => m.d.updateTransforms(ts)).not.toThrow();
  });

  it("throws RangeError when a field other than iso differs", async () => {
    const m = await make();
    const writes = m.log.writes.length;
    for (const field of ["rx", "ry", "size", "dx", "dy"] as const) {
      const bad = ts.map((t, i) => (i === 0 ? { ...t, [field]: t[field] + 4 } : t));
      expect(() => m.d.updateTransforms(bad), field).toThrow(RangeError);
    }
    expect(m.log.writes).toHaveLength(writes);
  });

  it("throws RangeError for a wrong length", async () => {
    const m = await make();
    expect(() => m.d.updateTransforms(ts.slice(1))).toThrow(RangeError);
    expect(() => m.d.updateTransforms([...ts, ts[0]!])).toThrow(RangeError);
  });

  it("transformBuffer and soBuffer return the live buffers", async () => {
    const m = await make();
    const t = m.d.transformBuffer as unknown as { label?: string };
    const s = m.d.soBuffer as unknown as { label?: string };
    expect(t.label).toBe("decode-transforms");
    expect(s.label).toBe("decode-so");
    expect(m.d.transformBuffer).toBe(m.d.transformBuffer);
    expect(m.d.soBuffer).toBe(m.d.soBuffer);
    m.d.updateTransforms(flipped);
    expect(m.d.transformBuffer).toBe(t);
    await m.d.setZoom(1);
    expect(m.d.transformBuffer).not.toBe(t);
    expect(m.d.soBuffer).not.toBe(s);
    m.d.destroy();
    expect(() => m.d.transformBuffer).toThrow();
    expect(() => m.d.soBuffer).toThrow();
  });
});

// Low review item (product-ui task 12): an animated kaleidoscope amount rewrote every transform
// through updateTransforms (geometry check, validation, repack) on most frames; measured 20.7 ms
// median frames against 15.5 ms for an animated dream. updateIsos patches only the iso words.
describe("GpuDecoder updateIsos", () => {
  const isosOf = (k: number) => Uint8Array.from(ts, (t, i) => (t.iso + k + i) % 8);
  const lastTransformWrite = (m: { log: { writes: { label?: string | undefined; words?: Uint32Array }[] } }) =>
    m.log.writes.filter((w) => w.label === "decode-transforms").at(-1)!;

  it("one writeBuffer of the transform buffer: iso words replaced, geometry words unchanged", async () => {
    const m = await make();
    const before = lastTransformWrite(m).words!;
    const writes = m.log.writes.length;
    const isos = isosOf(3);
    m.d.updateIsos(isos);
    expect(m.log.writes).toHaveLength(writes + 1);
    const w = lastTransformWrite(m);
    expect(w).toMatchObject({ offset: 0, bytes: 24 * ts.length });
    for (let i = 0; i < ts.length; i++) {
      expect(w.words![6 * i + 5]).toBe(isos[i]);
      for (let k = 0; k < 5; k++) expect(w.words![6 * i + k]).toBe(before[6 * i + k]);
    }
    expect(m.log.submits).toBe(0);
  });

  it("the isos survive setZoom, and a later updateTransforms replaces them", async () => {
    const m = await make();
    const isos = isosOf(5);
    m.d.updateIsos(isos);
    await m.d.setZoom(1);
    const z = lastTransformWrite(m).words!;
    for (let i = 0; i < ts.length; i++) expect(z[6 * i + 5]).toBe(isos[i]);
    m.d.updateTransforms(ts);
    await m.d.setZoom(1);
    const back = lastTransformWrite(m).words!;
    for (let i = 0; i < ts.length; i++) expect(back[6 * i + 5]).toBe(ts[i]!.iso);
  });

  it("throws RangeError for a wrong length or an iso outside 0..7, and writes nothing", async () => {
    const m = await make();
    const writes = m.log.writes.length;
    expect(() => m.d.updateIsos(isosOf(0).slice(1))).toThrow(RangeError);
    for (const bad of [8, -1, 1.5]) {
      const a = Array.from(isosOf(0));
      a[0] = bad;
      expect(() => m.d.updateIsos(a), String(bad)).toThrow(RangeError);
    }
    expect(m.log.writes).toHaveLength(writes);
  });
});

describe("decodeGpu and probeDecodeShader", () => {
  it("decodeGpu returns a canvas-size plane", async () => {
    const f = fake();
    const r = await decodeGpu(f.gpu, enc, start, 2, 2);
    expect(r.ok && [r.plane.width, r.plane.height]).toEqual([64, 64]);
    const c = await decodeGpu(f.gpu, enc, start, 1, 1, { capture: [0, 1] });
    expect(c.ok && [...c.captured!.keys()].sort()).toEqual([0, 1]);
  });

  it("probe reports waiting while pixels keep the sentinel, implemented when all are in range", async () => {
    const empty = await probeDecodeShader(fake({ mappedFill: -1 }).gpu);
    expect(empty).toEqual({ implemented: false, reason: PROBE_EMPTY_REASON });
    expect(await probeDecodeShader(fake({ mappedFill: 5 }).gpu)).toEqual({ implemented: true });
    expect(await probeDecodeShader(fake({ mappedFill: NaN }).gpu)).toMatchObject({ implemented: false });
  });
});
