// Host-side tests of LiveViewer (effects spec task 11.1; design "src/gpu additions", D7;
// R4.5, R5.6, R7.6, R11.2, R12.1). Fake device and fake canvas, no WebGPU: the tests record
// what the viewer asks the device to do and which core functions it calls. They fail until
// src/gpu/liveviewer.ts exists (task 11.2). The real-GPU behaviour is checked in /selftest
// and on the dev viewer page.
//
// Shape decided here (the design lists the method names; these are the details tests rely on):
//
//   LiveViewer.create(gpu, init) -> Promise<{ ok: true; viewer: LiveViewer } | GpuFailure>
//     init = { encoding: Encoding; photo: Plane; canvas: HTMLCanvasElement;
//              effects?: EffectFlags;          // default EFFECTS_ENABLED
//              format?: GPUTextureFormat }     // default navigator.gpu.getPreferredCanvasFormat()
//   - Uses channel 0 of `encoding`, sMax = encoding.params.sMax, means = domainMeans(ts, photo)
//     computed once. Output size is canvas.width x canvas.height (the viewer never resizes it).
//   - The ladder output buffer is allocated in create; a frame never allocates buffers,
//     pipelines or shader modules.
//   - Initial state: scheduler dirty, settings DEFAULT_SETTINGS, view zoom 1 centred, time 0,
//     not reduced-motion. So the first frame renders, then SETTLE_FRAMES settle frames, then idle.
//
//   setSettings(s) / setView(v) mark the scheduler dirty (schedulerNext "input"); setReducedMotion
//   and stepClock do too. Nothing renders until frame().
//
//   frame(nowMs) -> Promise<FrameReport>
//     FrameReport = { worked: boolean; iterations: number; stepMs: number; totalMs: number; timeSec: number }
//     - dt for the clock = nowMs - previous nowMs (0 on the first frame), through advanceClock.
//     - Work happens when schedulerNext says so, or when needsAnimation(settings, reducedMotion).
//     - Work: composeSO + one updateSO when the input changed or time is animating (not on a
//       pure settle tick); updateTransforms only when the effective kaleidoscope isometry changed;
//       step(m) with m = chooseIterations from the last measured step (M_MAX before any);
//       one ladder pass at L = scaleLevelFor(view.zoom); one Present draw.
//     - Two submissions per working frame (decode step, then ladder + present).
//     - An idle frame returns { worked: false, iterations: 0, ... } and touches nothing.
//     - stepMs is the value returned by GpuDecoder.step; totalMs is up to onSubmittedWorkDone.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, EFFECTS_ENABLED, domainMeans, type EffectSettings } from "../core/effects";
import { FRAME_BUDGET_MS, M_MAX, M_MIN, SETTLE_FRAMES, chooseIterations } from "../core/pacer";
import { makePlane } from "../core/image";
import { toRealTransforms } from "../core/realdecode";
import { syntheticEncoding } from "../core/synthetic";
import { requiredDecodeLimits } from "./decodelayout";
import type { GpuSuccess } from "./device";
import { requiredLadderLimits } from "./ladderlayout";
import { LiveViewer } from "./liveviewer";

// Wrap the real functions so the tests can see the calls and still get real values.
vi.mock("../core/effects", async (orig) => {
  const actual = await orig<typeof import("../core/effects")>();
  return {
    ...actual,
    composeSO: vi.fn(actual.composeSO),
    composeIsos: vi.fn(actual.composeIsos),
  };
});
vi.mock("../core/pacer", async (orig) => {
  const actual = await orig<typeof import("../core/pacer")>();
  return { ...actual, chooseIterations: vi.fn(actual.chooseIterations) };
});
const effects = await import("../core/effects");
const composeSOSpy = vi.mocked(effects.composeSO);
const composeIsosSpy = vi.mocked(effects.composeIsos);
const chooseSpy = vi.mocked(chooseIterations);

const W = 32;
const H = 32;
const OUT_W = 64;
const OUT_H = 48;
const enc = syntheticEncoding(W, H, 7, { forceMixed: true });
const ts = toRealTransforms(enc);
const sMax = enc.params.quant.sMax;
const photo = makePlane(W, H, Float32Array.from({ length: W * H }, (_, i) => (i * 37) % 256));
const means = domainMeans(ts, photo);

function maxMerge(...maps: Record<string, number>[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of maps) for (const [k, v] of Object.entries(m)) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}

function smallLimits(): Record<string, number> {
  const l = maxMerge(requiredDecodeLimits(W, H, ts.length), requiredLadderLimits(W, H, ts.length, OUT_W, OUT_H));
  return { ...l, maxStorageBufferBindingSize: Math.max(l.maxStorageBufferBindingSize!, 1 << 20) };
}

interface FakeBuffer { label?: string | undefined; size: number; destroy?: () => void }

function fake() {
  /** Everything the viewer asks the device to do, in order. */
  const events: string[] = [];
  const log = {
    writes: [] as { label: string; data: ArrayBufferView }[],
    computeLabels: [] as string[],
    renderPasses: 0,
    draws: [] as number[],
    submits: 0,
    buffers: 0,
    shaderModules: 0,
    pipelines: 0,
    /** Every buffer created, in creation order (colour tests tell the planes apart by this order). */
    created: [] as FakeBuffer[],
    destroyed: [] as string[],
    /** Writes with the identity of the target buffer. */
    writesTo: [] as { buffer: FakeBuffer; data: ArrayBufferView }[],
    /** Number of decode-step command encoders created so far. */
    steps: 0,
  };
  // failAtStep: the error scope of the decode step with this number (1-based) reports a failure once.
  const st = { failScopes: false, failAtStep: 0 };
  const device = {
    createBuffer(d: GPUBufferDescriptor) {
      log.buffers++;
      const b: FakeBuffer = {
        label: d.label,
        size: d.size,
        destroy() { log.destroyed.push(d.label ?? ""); },
        unmap() {},
        mapAsync: async () => {},
        getMappedRange: () => new Float32Array(d.size / 4).buffer,
      } as FakeBuffer;
      log.created.push(b);
      return b;
    },
    createShaderModule: () => { log.shaderModules++; return {}; },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => { log.pipelines++; return {}; },
    createRenderPipeline: () => { log.pipelines++; return {}; },
    createBindGroup: () => ({}),
    createCommandEncoder: (d?: GPUCommandEncoderDescriptor) => {
      if (d?.label === "decode-step") log.steps++;
      return encoder();
    },
  };
  function encoder() {
    return {
      beginComputePass(d?: GPUComputePassDescriptor) {
        const label = d?.label ?? "";
        log.computeLabels.push(label);
        events.push(`compute:${label}`);
        return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
      },
      beginRenderPass() {
        log.renderPasses++;
        events.push("render");
        return { setPipeline() {}, setBindGroup() {}, draw(n: number) { log.draws.push(n); }, end() {} };
      },
      copyBufferToBuffer() {},
      finish: () => ({}),
    };
  }
  Object.assign(device, {
    queue: {
      writeBuffer(b: FakeBuffer, _offset: number, data: ArrayBufferView) {
        const label = b.label ?? "";
        log.writes.push({ label, data });
        log.writesTo.push({ buffer: b, data });
        events.push(`write:${label}`);
      },
      submit() { log.submits++; events.push("submit"); },
      onSubmittedWorkDone: async () => {},
    },
    pushErrorScope() {},
    popErrorScope: async () => {
      if (st.failScopes) return { message: "fake validation failure" };
      if (st.failAtStep > 0 && log.steps === st.failAtStep) {
        st.failAtStep = 0; // report once
        return { message: "fake step failure" };
      }
      return null;
    },
  });
  const health = { lost: null as null | { reason: string; message: string } };
  const gpu = {
    ok: true, device, health, limits: smallLimits(),
    adapter: { vendor: "", architecture: "", device: "", description: "", label: "fake" },
  } as unknown as GpuSuccess;
  const context = {
    configure() {},
    getCurrentTexture: () => ({ createView: () => ({}) }),
  } as unknown as GPUCanvasContext;
  const canvas = { width: OUT_W, height: OUT_H, getContext: () => context } as unknown as HTMLCanvasElement;
  return { gpu, log, events, st, canvas };
}

async function make(effectFlags?: typeof EFFECTS_ENABLED) {
  const f = fake();
  const r = await LiveViewer.create(f.gpu, {
    encoding: enc, photo, canvas: f.canvas, format: "bgra8unorm",
    ...(effectFlags ? { effects: effectFlags } : {}),
  });
  if (!r.ok) throw new Error(`viewer failed: ${r.message}`);
  return { ...f, viewer: r.viewer, now: 1000, last: undefined as undefined | Awaited<ReturnType<LiveViewer["frame"]>> };
}
type Made = Awaited<ReturnType<typeof make>>;

/** Run one frame 16 ms after the previous one. */
async function tick(m: Made, dt = 16) {
  m.now += dt;
  const report = await m.viewer.frame(m.now);
  if (report.worked) m.last = report;
  return report;
}

/** Frames until the viewer reports idle; returns how many did work. */
async function drain(m: Made): Promise<number> {
  let worked = 0;
  for (let i = 0; i < 40; i++) {
    const r = await tick(m);
    if (!r.worked) return worked;
    worked++;
  }
  throw new Error("viewer never went idle");
}

function clearLogs(m: Made) {
  m.log.writesTo.length = 0;
  m.log.destroyed.length = 0;
  m.log.writes.length = 0;
  m.log.computeLabels.length = 0;
  m.log.renderPasses = 0;
  m.log.draws.length = 0;
  m.log.submits = 0;
  m.events.length = 0;
  composeSOSpy.mockClear();
  composeIsosSpy.mockClear();
  chooseSpy.mockClear();
}

const withLambda = (lambda: number): EffectSettings => ({ ...DEFAULT_SETTINGS, lambda });
const decodePasses = (m: Made) => m.log.computeLabels.filter((l) => l.startsWith("decode-iteration"));
const ladderPasses = (m: Made) => m.log.computeLabels.filter((l) => l.startsWith("ladder-L"));
const writesTo = (m: Made, label: string) => m.log.writes.filter((w) => w.label === label);

let clock = 0;
beforeEach(() => {
  // 40 ms per call: a decode step measures 40 ms, so the Pacer must lower m below M_MAX.
  clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 40));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("LiveViewer frames", () => {
  it("renders the first frame, then exactly SETTLE_FRAMES settle frames, then goes idle", async () => {
    const m = await make();
    expect(await drain(m)).toBe(1 + SETTLE_FRAMES);
  });

  it("a changed lambda: one composeSO, one updateSO, no updateTransforms, step(m) from the Pacer, one ladder run, one present", async () => {
    const m = await make();
    await drain(m);
    const prev = m.last!;
    clearLogs(m);

    m.viewer.setSettings(withLambda(0.5));
    const report = await tick(m);

    expect(report.worked).toBe(true);
    expect(composeSOSpy).toHaveBeenCalledTimes(1);
    const [tsArg, meansArg, settingsArg, , sMaxArg, flagsArg] = composeSOSpy.mock.calls[0]!;
    expect(tsArg).toHaveLength(ts.length);
    expect(Array.from(meansArg)).toEqual(Array.from(means));
    expect(settingsArg.lambda).toBe(0.5);
    expect(sMaxArg).toBe(sMax);
    expect(flagsArg).toEqual(EFFECTS_ENABLED);

    // One s/o write holding exactly the composed values; the transform buffer is not touched.
    const so = writesTo(m, "decode-so");
    expect(so).toHaveLength(1);
    const expected = effects.composeSO(ts, means, withLambda(0.5), 0, sMax);
    expect(Array.from(so[0]!.data as Float32Array)).toEqual(Array.from(expected));
    expect(writesTo(m, "decode-transforms")).toHaveLength(0);

    // m comes from the Pacer, fed with the previous measured step; the 40 ms step forces m < M_MAX.
    const wanted = chooseIterations({
      lastStepMs: prev.stepMs, lastIterations: prev.iterations,
      budgetMs: FRAME_BUDGET_MS, mMin: M_MIN, mMax: M_MAX,
    });
    expect(wanted).toBeLessThan(M_MAX);
    expect(chooseSpy).toHaveBeenCalled();
    expect(chooseSpy.mock.results.at(-1)!.value).toBe(wanted);
    expect(decodePasses(m)).toHaveLength(wanted);
    expect(report.iterations).toBe(wanted);

    // One ladder pass at the level of zoom 1, one present draw, two submissions (decode, view).
    expect(ladderPasses(m)).toEqual(["ladder-L0"]);
    expect(m.log.renderPasses).toBe(1);
    expect(m.log.draws).toEqual([3]);
    expect(m.log.submits).toBe(2);

    // Order: s/o write, then decode iterations, then the ladder, then the present.
    const at = (prefix: string) => m.events.findIndex((e) => e.startsWith(prefix));
    expect(at("write:decode-so")).toBeGreaterThanOrEqual(0);
    expect(at("write:decode-so")).toBeLessThan(at("compute:decode-iteration"));
    expect(at("compute:decode-iteration")).toBeLessThan(at("compute:ladder-L"));
    expect(at("compute:ladder-L")).toBeLessThan(at("render"));
  });

  it("the ladder level follows the view zoom", async () => {
    const m = await make();
    await drain(m);
    clearLogs(m);
    m.viewer.setView({ zoom: 4, cx: W / 2, cy: H / 2 });
    await tick(m);
    expect(ladderPasses(m)).toEqual(["ladder-L2"]);
  });

  it("a settle frame keeps stepping without recomposing s/o (shimmer off)", async () => {
    const m = await make();
    m.viewer.setSettings(withLambda(0.5));
    await tick(m); // input frame
    clearLogs(m);
    const report = await tick(m); // settle frame
    expect(report.worked).toBe(true);
    expect(composeSOSpy).not.toHaveBeenCalled();
    expect(writesTo(m, "decode-so")).toHaveLength(0);
    expect(decodePasses(m).length).toBeGreaterThanOrEqual(M_MIN);
    expect(ladderPasses(m)).toHaveLength(1);
    expect(m.log.renderPasses).toBe(1);
  });

  it("many inputs before one frame coalesce into one update with the latest values", async () => {
    const m = await make();
    await drain(m);
    clearLogs(m);
    for (const l of [0.1, 0.3, 0.9]) m.viewer.setSettings(withLambda(l));
    await tick(m);
    expect(composeSOSpy).toHaveBeenCalledTimes(1);
    expect(composeSOSpy.mock.calls[0]![2].lambda).toBe(0.9);
    expect(writesTo(m, "decode-so")).toHaveLength(1);
  });

  it("a frame with no input outside the settle window does no work at all", async () => {
    const m = await make();
    await drain(m);
    clearLogs(m);
    for (let i = 0; i < 3; i++) {
      const report = await tick(m);
      expect(report.worked).toBe(false);
      expect(report.iterations).toBe(0);
    }
    expect(m.events).toEqual([]);
    expect(composeSOSpy).not.toHaveBeenCalled();
    expect(m.log.submits).toBe(0);
  });
});

describe("LiveViewer kaleidoscope", () => {
  it("a kaleidoscope change writes the transform buffer once and allocates nothing", async () => {
    const m = await make();
    await drain(m);
    clearLogs(m);
    const before = { buffers: m.log.buffers, modules: m.log.shaderModules, pipelines: m.log.pipelines };

    m.viewer.setSettings({ ...DEFAULT_SETTINGS, kaleidoscope: 4 });
    const report = await tick(m);

    expect(report.worked).toBe(true);
    expect(composeIsosSpy).toHaveBeenCalled();
    const t = writesTo(m, "decode-transforms");
    expect(t).toHaveLength(1);
    expect((t[0]!.data as Uint32Array).byteLength).toBe(ts.length * 24);
    // The written iso words are the composed isometries (now via updateIsos).
    const words = t[0]!.data as Uint32Array;
    const isos = effects.composeIsos(ts, { ...DEFAULT_SETTINGS, kaleidoscope: 4 });
    for (let i = 0; i < ts.length; i++) expect(words[6 * i + 5], `block ${i}`).toBe(isos[i]);
    // No range map rebuild, no image rewrite (warm start), no new buffers, modules or pipelines.
    expect(writesTo(m, "decode-rangeMap")).toHaveLength(0);
    expect(writesTo(m, "decode-imageA")).toHaveLength(0);
    expect(writesTo(m, "decode-imageB")).toHaveLength(0);
    expect({ buffers: m.log.buffers, modules: m.log.shaderModules, pipelines: m.log.pipelines }).toEqual(before);
  });

  it("an unchanged kaleidoscope setting does not rewrite the transform buffer", async () => {
    const m = await make();
    m.viewer.setSettings({ ...DEFAULT_SETTINGS, kaleidoscope: 4 });
    await drain(m);
    clearLogs(m);
    m.viewer.setSettings({ ...DEFAULT_SETTINGS, kaleidoscope: 4, lambda: 0.2 });
    await tick(m);
    expect(writesTo(m, "decode-transforms")).toHaveLength(0);
    expect(writesTo(m, "decode-so")).toHaveLength(1);
  });
});

describe("LiveViewer clock and reduced motion", () => {
  const shimmer: EffectSettings = { ...DEFAULT_SETTINGS, shimmer: { on: true, amplitude: 0.5, hz: 0.5, seed: 1 } };
  const times = () => composeSOSpy.mock.calls.map((c) => c[3]);

  it("under reduced motion time is frozen until stepClock is called, then moves by exactly that step", async () => {
    const m = await make();
    m.viewer.setReducedMotion(true);
    m.viewer.setSettings(shimmer);
    for (let i = 0; i < 3; i++) {
      await tick(m, 500); // large dt: wall time must not matter
      m.viewer.setSettings(shimmer);
    }
    const frozen = times();
    expect(frozen.length).toBeGreaterThanOrEqual(3);
    expect(new Set(frozen).size).toBe(1);

    clearLogs(m);
    m.viewer.stepClock(0.25);
    await tick(m, 500);
    expect(times()).toEqual([frozen[0]! + 0.25]);
  });

  it("without reduced motion time follows the frame delta, and shimmer keeps frames coming", async () => {
    const m = await make();
    m.viewer.setSettings(shimmer);
    // Shimmer never lets the viewer idle, so run past the settle window by count (drain would throw).
    for (let i = 0; i < SETTLE_FRAMES + 2; i++) await tick(m, 16);
    clearLogs(m);
    await tick(m, 16);
    await tick(m, 16);
    const t = times();
    expect(t).toHaveLength(2); // still working with no input
    expect(t[1]! - t[0]!).toBeCloseTo(0.016, 6);
  });

  it("under reduced motion with shimmer on, the viewer goes idle after the settle frames", async () => {
    const m = await make();
    m.viewer.setReducedMotion(true);
    m.viewer.setSettings(shimmer);
    await drain(m);
    clearLogs(m);
    expect((await tick(m)).worked).toBe(false);
    expect(m.events).toEqual([]);
  });
});

describe("LiveViewer disabled effects", () => {
  it("a disabled effect's setting has no effect on what is written", async () => {
    const flags = { ...EFFECTS_ENABLED, dream: false, abstraction: false, negative: false, kaleidoscope: false, shimmer: false };
    const m = await make(flags);
    await drain(m);
    clearLogs(m);
    m.viewer.setSettings({
      lambda: 0.8, negative: 0.7, kaleidoscope: 5,
      shimmer: { on: true, amplitude: 0.9, hz: 2, seed: 3 },
    });
    await tick(m);
    expect(composeSOSpy.mock.calls[0]![5]).toEqual(flags);
    const so = writesTo(m, "decode-so");
    expect(so).toHaveLength(1);
    const neutral = effects.composeSO(ts, means, DEFAULT_SETTINGS, 0, sMax, flags);
    expect(Array.from(so[0]!.data as Float32Array)).toEqual(Array.from(neutral));
    expect(writesTo(m, "decode-transforms")).toHaveLength(0);
  });

  it("with shimmer disabled the viewer does not animate and idles after settling", async () => {
    const flags = { ...EFFECTS_ENABLED, shimmer: false };
    const m = await make(flags);
    m.viewer.setSettings({ ...DEFAULT_SETTINGS, shimmer: { on: true, amplitude: 0.5, hz: 0.5, seed: 1 } });
    await drain(m);
    clearLogs(m);
    expect((await tick(m)).worked).toBe(false);
  });
});

describe("LiveViewer failures", () => {
  it("surfaces a GPU validation failure from create as a GpuFailure instead of throwing", async () => {
    const f = fake();
    f.st.failScopes = true;
    const r = await LiveViewer.create(f.gpu, { encoding: enc, photo, canvas: f.canvas, format: "bgra8unorm" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/fake validation failure/);
  });
});

describe("LiveViewer re-entrancy and failure recovery", () => {
  it("a frame called while another is running returns the idle report and touches nothing", async () => {
    const m = await make();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    (m.gpu.device.queue as unknown as { onSubmittedWorkDone: () => Promise<void> }).onSubmittedWorkDone = () => gate;

    const first = m.viewer.frame(2000);
    await Promise.resolve();
    clearLogs(m);
    const second = await m.viewer.frame(5000); // while the first awaits the GPU
    expect(second.worked).toBe(false);
    expect(second.iterations).toBe(0);
    expect(m.events).toEqual([]);
    expect(composeSOSpy).not.toHaveBeenCalled();

    release();
    expect((await first).worked).toBe(true);
    // The clock was not advanced by the rejected call: the next frame's dt is measured from 2000.
    const third = await m.viewer.frame(2016);
    expect(third.timeSec).toBeCloseTo(0.016, 6);
  });

  it("a failed frame leaves the scheduler dirty so the next tick retries", async () => {
    const m = await make();
    await drain(m);
    m.st.failScopes = true;
    m.viewer.setSettings(withLambda(0.4));
    const failed = await tick(m);
    expect(failed.worked).toBe(false);
    expect(failed.failure).toBeDefined();
    m.st.failScopes = false;
    clearLogs(m);
    const retry = await tick(m);
    expect(retry.worked).toBe(true);
    expect(composeSOSpy).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Colour spec task 8.1 (R3.3, R6.1 to R6.7). Three Plane_Rigs: Y at 32 x 32, Cb and Cr at 16 x 16.
// The planes are told apart by buffer identity: rigs are created in the order Y, Cb, Cr, so the
// n-th buffer of a label belongs to the n-th plane.
// ---------------------------------------------------------------------------

import { DEFAULT_CHROMA_SWITCHES, chromaSettings, rgbaToPlanes, type ChromaSwitches } from "../core/colour";
import { syntheticColour } from "../core/synthetic";

const colourPlanes = rgbaToPlanes(syntheticColour(32, 32, 5), 32, 32);
const cbEnc = syntheticEncoding(16, 16, 8, { forceMixed: true });
const crEnc = syntheticEncoding(16, 16, 9, { forceMixed: true });
const cbTs = toRealTransforms(cbEnc);
const crTs = toRealTransforms(crEnc);

async function makeColour(effectFlags?: typeof EFFECTS_ENABLED, switches?: ChromaSwitches) {
  const f = fake();
  const r = await LiveViewer.create(f.gpu, {
    encoding: enc,
    photo: colourPlanes.y,
    canvas: f.canvas,
    format: "bgra8unorm",
    ...(effectFlags ? { effects: effectFlags } : {}),
    colour: {
      cb: { encoding: cbEnc, plane: colourPlanes.cb },
      cr: { encoding: crEnc, plane: colourPlanes.cr },
      ...(switches ? { switches } : {}),
    },
  });
  if (!r.ok) throw new Error(`colour viewer failed: ${r.message}`);
  return { ...f, viewer: r.viewer, now: 1000, last: undefined as undefined | Awaited<ReturnType<LiveViewer["frame"]>> };
}

/** The decode buffers of a label in plane order [Y, Cb, Cr]. */
const planeBuffers = (m: Made, label: string): FakeBuffer[] => m.log.created.filter((b) => b.label === label);
const writesOf = (m: Made, b: FakeBuffer) => m.log.writesTo.filter((w) => w.buffer === b);
const ladderShifts = (m: Made): number[] =>
  writesTo(m, "ladder-params").map((w) => new Uint32Array(w.data.buffer, w.data.byteOffset, w.data.byteLength / 4)[10]!);

describe("LiveViewer colour frames", () => {
  it("creates three decoders, and a frame allocates no buffers, modules or pipelines", async () => {
    const m = await makeColour();
    expect(planeBuffers(m, "decode-so")).toHaveLength(3);
    expect(planeBuffers(m, "decode-transforms")).toHaveLength(3);
    await drain(m);
    const before = { buffers: m.log.buffers, modules: m.log.shaderModules, pipelines: m.log.pipelines };
    m.viewer.setSettings(withLambda(0.5));
    await tick(m);
    expect({ buffers: m.log.buffers, modules: m.log.shaderModules, pipelines: m.log.pipelines }).toEqual(before);
  });

  it("a changed lambda with the default switches updates Y only: three steps, three ladders (shifts 0, 1, 1), one colour draw", async () => {
    const m = await makeColour();
    await drain(m);
    clearLogs(m);
    m.viewer.setSettings(withLambda(0.5));
    const report = await tick(m);

    expect(report.worked).toBe(true);
    const [soY, soCb, soCr] = planeBuffers(m, "decode-so") as [FakeBuffer, FakeBuffer, FakeBuffer];
    expect(writesOf(m, soY)).toHaveLength(1);
    expect(writesOf(m, soCb)).toHaveLength(0); // dream is not switched on for chroma
    expect(writesOf(m, soCr)).toHaveLength(0);
    expect(composeSOSpy).toHaveBeenCalledTimes(1); // chroma is not even composed
    expect(decodePasses(m)).toHaveLength(3 * report.iterations);
    expect(ladderPasses(m)).toEqual(["ladder-L0", "ladder-L0", "ladder-L0"]);
    expect(ladderShifts(m)).toEqual([0, 1, 1]);
    expect(m.log.renderPasses).toBe(1);
    expect(m.log.draws).toEqual([3]);
    expect(m.log.submits).toBe(4); // three decode steps and one view submission
    const at = (prefix: string) => m.events.findIndex((e) => e.startsWith(prefix));
    expect(at("compute:decode-iteration")).toBeLessThan(at("compute:ladder-L"));
    expect(at("compute:ladder-L")).toBeLessThan(at("render"));
  });

  it("switching dream onto chroma writes each chroma s/o buffer once, with the composed chroma values", async () => {
    const m = await makeColour();
    m.viewer.setSettings(withLambda(0.5));
    await drain(m);
    clearLogs(m);
    const sw: ChromaSwitches = { ...DEFAULT_CHROMA_SWITCHES, dream: true };
    m.viewer.setChromaSwitches(sw);
    await tick(m);
    const [, soCb, soCr] = planeBuffers(m, "decode-so") as [FakeBuffer, FakeBuffer, FakeBuffer];
    const wb = writesOf(m, soCb);
    const wr = writesOf(m, soCr);
    expect(wb).toHaveLength(1);
    expect(wr).toHaveLength(1);
    const cs = chromaSettings(withLambda(0.5), sw);
    const sMaxC = cbEnc.params.quant.sMax;
    const wantCb = effects.composeSO(cbTs, domainMeans(cbTs, colourPlanes.cb), cs, 0, sMaxC);
    const wantCr = effects.composeSO(crTs, domainMeans(crTs, colourPlanes.cr), cs, 0, crEnc.params.quant.sMax);
    expect(Array.from(wb[0]!.data as Float32Array)).toEqual(Array.from(wantCb));
    expect(Array.from(wr[0]!.data as Float32Array)).toEqual(Array.from(wantCr));
  });

  it("switching dream back off restores the neutral chroma values (one write), and an unrelated change writes none", async () => {
    const m = await makeColour(undefined, { ...DEFAULT_CHROMA_SWITCHES, dream: true });
    m.viewer.setSettings(withLambda(0.5));
    await drain(m);
    m.viewer.setChromaSwitches(DEFAULT_CHROMA_SWITCHES);
    clearLogs(m);
    await tick(m);
    const [, soCb] = planeBuffers(m, "decode-so") as [FakeBuffer, FakeBuffer, FakeBuffer];
    const w = writesOf(m, soCb);
    expect(w).toHaveLength(1);
    const neutral = effects.composeSO(cbTs, domainMeans(cbTs, colourPlanes.cb), DEFAULT_SETTINGS, 0, cbEnc.params.quant.sMax);
    expect(Array.from(w[0]!.data as Float32Array)).toEqual(Array.from(neutral));
    // An input that chroma ignores (negative is off for chroma) does not rewrite chroma s/o.
    await drain(m);
    clearLogs(m);
    m.viewer.setSettings({ ...withLambda(0.5), negative: 0.3 });
    await tick(m);
    expect(writesOf(m, soCb)).toHaveLength(0);
  });

  it("a kaleidoscope change writes the transform buffer of every plane once when the switch is on, and only Y when it is off", async () => {
    const on = await makeColour();
    await drain(on);
    clearLogs(on);
    const before = { buffers: on.log.buffers, modules: on.log.shaderModules, pipelines: on.log.pipelines };
    on.viewer.setSettings({ ...DEFAULT_SETTINGS, kaleidoscope: 4 });
    await tick(on);
    const trs = planeBuffers(on, "decode-transforms");
    expect(trs.map((b) => writesOf(on, b).length)).toEqual([1, 1, 1]);
    expect((writesOf(on, trs[0]!)[0]!.data as Uint32Array).byteLength).toBe(ts.length * 24);
    expect((writesOf(on, trs[1]!)[0]!.data as Uint32Array).byteLength).toBe(cbTs.length * 24);
    expect((writesOf(on, trs[2]!)[0]!.data as Uint32Array).byteLength).toBe(crTs.length * 24);
    expect({ buffers: on.log.buffers, modules: on.log.shaderModules, pipelines: on.log.pipelines }).toEqual(before);

    const off = await makeColour(undefined, { ...DEFAULT_CHROMA_SWITCHES, kaleidoscope: false });
    await drain(off);
    clearLogs(off);
    off.viewer.setSettings({ ...DEFAULT_SETTINGS, kaleidoscope: 4 });
    await tick(off);
    expect(planeBuffers(off, "decode-transforms").map((b) => writesOf(off, b).length)).toEqual([1, 0, 0]);
  });

  it("all three ladders run at the same level, which follows the view zoom", async () => {
    const m = await makeColour();
    await drain(m);
    clearLogs(m);
    m.viewer.setView({ zoom: 4, cx: W / 2, cy: H / 2 });
    await tick(m);
    expect(ladderPasses(m)).toEqual(["ladder-L2", "ladder-L2", "ladder-L2"]);
    expect(ladderShifts(m)).toEqual([0, 1, 1]);
  });

  it("the Pacer receives the SUM of the three step times", async () => {
    const m = await makeColour();
    await drain(m);
    const prev = m.last!;
    expect(prev.stepMs).toBe(3 * 40); // each step measures 40 ms with the mocked clock
    clearLogs(m);
    m.viewer.setSettings(withLambda(0.5));
    await tick(m);
    const call = chooseSpy.mock.calls.at(-1)![0];
    expect(call.lastStepMs).toBe(prev.stepMs);
    expect(call.lastIterations).toBe(prev.iterations);
  });

  it("readDisplayedColour returns the three windows at output size; readDisplayed returns luma", async () => {
    const m = await makeColour();
    await drain(m);
    const c = await m.viewer.readDisplayedColour();
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    for (const p of [c.value.y, c.value.cb, c.value.cr]) expect([p.width, p.height]).toEqual([OUT_W, OUT_H]);
    const g = await m.viewer.readDisplayed();
    expect(g.ok).toBe(true);
    if (g.ok) expect([g.value.width, g.value.height]).toEqual([OUT_W, OUT_H]);
  });

  it("a failure in the Cb step reports the failure, draws nothing, and the next tick retries", async () => {
    const m = await makeColour();
    await drain(m);
    m.viewer.setSettings(withLambda(0.4));
    m.st.failAtStep = m.log.steps + 2; // the second decode step of the next frame is Cb
    clearLogs(m);
    const failed = await tick(m);
    expect(failed.worked).toBe(false);
    expect(failed.failure).toBeDefined();
    expect(m.log.renderPasses).toBe(0);
    expect(ladderPasses(m)).toEqual([]);
    clearLogs(m);
    const retry = await tick(m);
    expect(retry.worked).toBe(true);
    expect(ladderPasses(m)).toHaveLength(3);
    expect(m.log.renderPasses).toBe(1);
  });

  it("destroy releases all three rigs", async () => {
    const m = await makeColour();
    clearLogs(m);
    m.viewer.destroy();
    for (const label of ["decode-so", "decode-transforms", "decode-imageA", "ladder-params"]) {
      expect(m.log.destroyed.filter((l) => l === label), label).toHaveLength(3);
    }
  });

  it("a frame called while another is running returns the idle report and touches nothing (colour)", async () => {
    const m = await makeColour();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    (m.gpu.device.queue as unknown as { onSubmittedWorkDone: () => Promise<void> }).onSubmittedWorkDone = () => gate;
    const first = m.viewer.frame(2000);
    await Promise.resolve();
    clearLogs(m);
    const second = await m.viewer.frame(5000);
    expect(second.worked).toBe(false);
    expect(m.events).toEqual([]);
    release();
    expect((await first).worked).toBe(true);
  });

  it("throws RangeError when a chroma plane or encoding is not half the luma size", async () => {
    const f = fake();
    const bad = (cb: { encoding: typeof cbEnc; plane: typeof colourPlanes.cb }) =>
      LiveViewer.create(f.gpu, { encoding: enc, photo: colourPlanes.y, canvas: f.canvas, format: "bgra8unorm", colour: { cb, cr: { encoding: crEnc, plane: colourPlanes.cr } } });
    await expect(bad({ encoding: cbEnc, plane: colourPlanes.y })).rejects.toBeInstanceOf(RangeError); // plane 32 x 32
    await expect(bad({ encoding: enc, plane: colourPlanes.cb })).rejects.toBeInstanceOf(RangeError); // encoding 32 x 32
  });
});

// ---------------------------------------------------------------------------
// product-ui task 2b.3 (R4b.5, R4b.8; design D11): animated effects in the live viewer.
// ---------------------------------------------------------------------------

import { animateSettings, NO_ANIMATION } from "../core/animate";

describe("LiveViewer animation", () => {
  const dreamSet: EffectSettings = { ...DEFAULT_SETTINGS, lambda: 0.8 };

  it("an animated dream keeps frames coming without input and writes s/o from animateSettings each frame", async () => {
    const m = await make();
    m.viewer.setSettings(dreamSet);
    m.viewer.setAnimation({ ...NO_ANIMATION, dream: true, hz: 0.5 });
    for (let i = 0; i < SETTLE_FRAMES + 2; i++) await tick(m, 16);
    clearLogs(m);
    const r = await tick(m, 100);
    expect(r.worked).toBe(true);
    const so = writesTo(m, "decode-so");
    expect(so).toHaveLength(1);
    const want = effects.composeSO(ts, means, animateSettings(dreamSet, { ...NO_ANIMATION, dream: true, hz: 0.5 }, r.timeSec), r.timeSec, sMax);
    expect(Array.from(so[0]!.data as Float32Array)).toEqual(Array.from(want));
  });

  it("an animated kaleidoscope amount rewrites the transforms only when the switched set changes, and allocates nothing", async () => {
    const m = await make();
    m.viewer.setSettings({ ...DEFAULT_SETTINGS, kaleidoscope: 4 });
    m.viewer.setAnimation({ ...NO_ANIMATION, kaleidoscope: true, hz: 0.02 });
    await tick(m, 16);
    const before = { buffers: m.log.buffers, modules: m.log.shaderModules, pipelines: m.log.pipelines };
    // 1 ms steps at 0.02 Hz barely move the amount: most frames switch no block.
    clearLogs(m);
    let frames = 0;
    for (let i = 0; i < 20; i++) {
      const r = await tick(m, 1);
      if (r.worked) frames++;
    }
    const writes = writesTo(m, "decode-transforms").length;
    expect(frames).toBe(20);
    expect(writes).toBeLessThan(frames);
    // A big jump in time does switch blocks: one write for that frame.
    clearLogs(m);
    await tick(m, 100);
    for (let i = 0; i < 10; i++) await tick(m, 100);
    expect(writesTo(m, "decode-transforms").length).toBeGreaterThanOrEqual(1);
    expect(writesTo(m, "decode-transforms").length).toBeLessThanOrEqual(11);
    expect({ buffers: m.log.buffers, modules: m.log.shaderModules, pipelines: m.log.pipelines }).toEqual(before);
  });

  it("under reduced motion the animation does not advance by itself; stepClock moves it", async () => {
    const m = await make();
    m.viewer.setReducedMotion(true);
    m.viewer.setSettings(dreamSet);
    m.viewer.setAnimation({ ...NO_ANIMATION, dream: true, hz: 0.5 });
    await drain(m);
    clearLogs(m);
    expect((await tick(m, 500)).worked).toBe(false);
    m.viewer.stepClock(0.5);
    const r = await tick(m, 500);
    expect(r.worked).toBe(true);
    expect(r.timeSec).toBeCloseTo(0.5, 9);
    const so = writesTo(m, "decode-so");
    const want = effects.composeSO(ts, means, animateSettings(dreamSet, { ...NO_ANIMATION, dream: true, hz: 0.5 }, 0.5), 0.5, sMax);
    expect(Array.from(so[0]!.data as Float32Array)).toEqual(Array.from(want));
  });

  it("with nothing animated and shimmer off the viewer idles after settling (unchanged behaviour)", async () => {
    const m = await make();
    m.viewer.setAnimation(NO_ANIMATION);
    m.viewer.setSettings(dreamSet);
    await drain(m);
    clearLogs(m);
    expect((await tick(m)).worked).toBe(false);
  });

  it("colour: an animated dream with the default switches still rewrites Y only", async () => {
    const m = await makeColour();
    m.viewer.setSettings(dreamSet);
    m.viewer.setAnimation({ ...NO_ANIMATION, dream: true, hz: 0.5 });
    for (let i = 0; i < 3; i++) await tick(m, 50);
    clearLogs(m);
    await tick(m, 50);
    const [soY, soCb, soCr] = planeBuffers(m, "decode-so") as [FakeBuffer, FakeBuffer, FakeBuffer];
    expect(writesOf(m, soY)).toHaveLength(1);
    expect(writesOf(m, soCb)).toHaveLength(0);
    expect(writesOf(m, soCr)).toHaveLength(0);
  });
});
