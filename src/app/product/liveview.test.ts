import { describe, expect, it } from "vitest";
import { NO_ANIMATION } from "../../core/animate";
import { colourWindow, rgbaToPlanes, yccToRgb8, type ColourPlanes } from "../../core/colour";
import { composeIsos, composeSO, DEFAULT_SETTINGS, domainMeans, type EffectSettings } from "../../core/effects";
import { makePlane, type Plane } from "../../core/image";
import { ladderView } from "../../core/ladder";
import { encodeQuadtree } from "../../core/quadtree";
import { decodeReal, toRealTransforms } from "../../core/realdecode";
import { syntheticColour } from "../../core/synthetic";
import type { Isometry } from "../../core/isometry";
import { PRODUCT_EFFECTS } from "./config";
import { CPU_ITERATIONS, CpuLiveView, GpuLiveView, greyToRgba, windowsToRgba, type LiveViewerLike } from "./liveview";

// product-ui task 6.1 (R3.3, R3.5, R3.7; design D5, D8).

describe("snapshot conversions", () => {
  it("greyToRgba rounds and clamps each value to R = G = B, alpha 255", () => {
    const p = makePlane(2, 2, Float32Array.from([-3, 12.4, 12.6, 300]));
    expect(Array.from(greyToRgba(p))).toEqual([0, 0, 0, 255, 12, 12, 12, 255, 13, 13, 13, 255, 255, 255, 255, 255]);
  });

  it("windowsToRgba converts three equal-size windows with yccToRgb8", () => {
    const y = makePlane(2, 1, Float32Array.from([100, 200]));
    const cb = makePlane(2, 1, Float32Array.from([128, 60]));
    const cr = makePlane(2, 1, Float32Array.from([200, 128]));
    const out = windowsToRgba({ y, cb, cr });
    expect(Array.from(out.slice(0, 3))).toEqual([...yccToRgb8(100, 128, 200)]);
    expect(Array.from(out.slice(4, 7))).toEqual([...yccToRgb8(200, 60, 128)]);
    expect(out[3]).toBe(255);
  });

  it("windowsToRgba throws RangeError for windows of different sizes", () => {
    const a = makePlane(2, 1);
    expect(() => windowsToRgba({ y: a, cb: makePlane(1, 1), cr: a })).toThrow(RangeError);
  });
});

/** A sink that records what the CPU view would draw. */
function sink() {
  const frames: Uint8ClampedArray[] = [];
  return { frames, draw: (rgba: Uint8ClampedArray) => frames.push(Uint8ClampedArray.from(rgba)) };
}

describe("CpuLiveView", () => {
  const rgba = syntheticColour(64, 64, 4);
  const planes: ColourPlanes = rgbaToPlanes(rgba, 64, 64);
  const enc = { width: 64, height: 64, y: encodeQuadtree(planes.y), cb: encodeQuadtree(planes.cb), cr: encodeQuadtree(planes.cr) };
  const greyPlane: Plane = planes.y;
  const greyEnc = enc.y;

  /** The reference image for settings s: the core decode and colour window, as R3.7 requires. */
  function reference(s: EffectSettings): Uint8ClampedArray {
    const comp = (k: "y" | "cb" | "cr") => {
      const ts = toRealTransforms(enc[k]);
      const set = k === "y" ? s : { ...s, lambda: 0, negative: 0, shimmer: { ...s.shimmer, on: false } }; // default chroma switches keep kaleidoscope
      const so = composeSO(ts, domainMeans(ts, planes[k]), set, 0, enc[k].params.quant.sMax, PRODUCT_EFFECTS);
      const isos = composeIsos(ts, set, PRODUCT_EFFECTS);
      return ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]!, iso: isos[i] as Isometry }));
    };
    const ts = { y: comp("y"), cb: comp("cb"), cr: comp("cr") };
    const bases = {
      y: decodeReal(64, 64, ts.y, planes.y, 1, CPU_ITERATIONS),
      cb: decodeReal(32, 32, ts.cb, planes.cb, 1, CPU_ITERATIONS),
      cr: decodeReal(32, 32, ts.cr, planes.cr, 1, CPU_ITERATIONS),
    };
    return colourWindow({ bases, ts, view: { L: 0, ox: 0, oy: 0, outW: 64, outH: 64, z64: 64 } });
  }

  it("colour: the first frame draws exactly the core colour window, and equal inputs give equal pixels", async () => {
    const out = sink();
    const v = new CpuLiveView({ kind: "colour", encoding: enc, planes }, 64, 64, out.draw, PRODUCT_EFFECTS);
    expect((await v.frame(0)).worked).toBe(true);
    expect(Array.from(out.frames[0]!)).toEqual(Array.from(reference(DEFAULT_SETTINGS)));
    const dream = { ...DEFAULT_SETTINGS, lambda: 0.8 };
    v.setSettings(dream);
    await v.frame(16);
    expect(Array.from(out.frames[1]!)).toEqual(Array.from(reference(dream)));
    v.setSettings(dream);
    await v.frame(32);
    expect(Array.from(out.frames[2]!)).toEqual(Array.from(out.frames[1]!));
    expect(Array.from((await v.snapshotRgba()).data)).toEqual(Array.from(out.frames[2]!));
  });

  it("does no work without input when nothing is animated, and works every frame when something is", async () => {
    const out = sink();
    const v = new CpuLiveView({ kind: "grey", encoding: greyEnc, plane: greyPlane }, 64, 64, out.draw, PRODUCT_EFFECTS);
    await v.frame(0);
    expect((await v.frame(16)).worked).toBe(false);
    v.setSettings({ ...DEFAULT_SETTINGS, lambda: 0.6 });
    v.setAnimation({ ...NO_ANIMATION, dream: true, hz: 0.5 });
    expect((await v.frame(32)).worked).toBe(true);
    expect((await v.frame(48)).worked).toBe(true);
    v.setReducedMotion(true);
    await v.frame(64);
    expect((await v.frame(80)).worked).toBe(false);
    v.stepClock(0.5);
    const r = await v.frame(96);
    expect(r.worked).toBe(true);
  });

  // Author, 2026-11-27: shimmer has its own Animate switch like the other effects.
  it("a frozen shimmer draws a fixed pattern and asks for no frames; an animated one moves", async () => {
    const out = sink();
    const v = new CpuLiveView({ kind: "grey", encoding: greyEnc, plane: greyPlane }, 64, 64, out.draw, PRODUCT_EFFECTS);
    const shimmer = { ...DEFAULT_SETTINGS, shimmer: { ...DEFAULT_SETTINGS.shimmer, on: true, amplitude: 0.8 } };
    v.setSettings(shimmer);
    v.setAnimation({ ...NO_ANIMATION, shimmer: false });
    expect((await v.frame(0)).worked).toBe(true);
    const frozen = out.frames.at(-1)!;
    expect((await v.frame(500)).worked).toBe(false); // nothing moves, so no work
    v.setAnimation({ ...NO_ANIMATION, shimmer: false }); // an input change redraws the same pattern
    await v.frame(1000);
    expect(Array.from(out.frames.at(-1)!)).toEqual(Array.from(frozen));
    v.setAnimation({ ...NO_ANIMATION, shimmer: true, hz: 0.5 });
    expect((await v.frame(1100)).worked).toBe(true);
    expect((await v.frame(1600)).worked).toBe(true);
    expect(Array.from(out.frames.at(-1)!)).not.toEqual(Array.from(frozen));
  });

  it("grey: the frame equals the core ladder window rounded to grey", async () => {
    const out = sink();
    const v = new CpuLiveView({ kind: "grey", encoding: greyEnc, plane: greyPlane }, 64, 64, out.draw, PRODUCT_EFFECTS);
    await v.frame(0);
    const ts = toRealTransforms(greyEnc);
    const so = composeSO(ts, domainMeans(ts, greyPlane), DEFAULT_SETTINGS, 0, greyEnc.params.quant.sMax, PRODUCT_EFFECTS);
    const t2 = ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]! }));
    const base = decodeReal(64, 64, t2, greyPlane, 1, CPU_ITERATIONS);
    const want = greyToRgba(ladderView(base, t2, 64, 64, { L: 0, ox: 0, oy: 0, outW: 64, outH: 64, z64: 64 }));
    expect(Array.from(out.frames[0]!)).toEqual(Array.from(want));
  });
});

describe("GpuLiveView", () => {
  function fakeViewer() {
    const calls: string[] = [];
    const plane = (v: number) => makePlane(2, 1, Float32Array.from([v, v]));
    const viewer: LiveViewerLike = {
      setSettings: () => calls.push("settings"),
      setView: () => calls.push("view"),
      setReducedMotion: () => calls.push("reduced"),
      setAnimation: () => calls.push("animation"),
      stepClock: () => calls.push("step"),
      frame: async () => ({ worked: true, iterations: 8, stepMs: 1, totalMs: 2, timeSec: 0 }),
      readDisplayed: async () => ({ ok: true, value: plane(100) }),
      readDisplayedColour: async () => ({ ok: true, value: { y: plane(100), cb: plane(128), cr: plane(200) } }),
      destroy: () => calls.push("destroy"),
    };
    return { viewer, calls };
  }

  it("forwards every control and destroys the viewer", async () => {
    const f = fakeViewer();
    const v = new GpuLiveView(f.viewer, false);
    v.setSettings(DEFAULT_SETTINGS);
    v.setAnimation(NO_ANIMATION);
    v.setView({ zoom: 2, cx: 1, cy: 1 });
    v.setReducedMotion(true);
    v.stepClock(0.25);
    expect((await v.frame(0)).worked).toBe(true);
    v.destroy();
    expect(f.calls).toEqual(["settings", "animation", "view", "reduced", "step", "destroy"]);
  });

  it("snapshotRgba converts grey and colour windows like the core", async () => {
    const f = fakeViewer();
    const grey = await new GpuLiveView(f.viewer, false).snapshotRgba();
    expect(Array.from(grey.data)).toEqual([100, 100, 100, 255, 100, 100, 100, 255]);
    const col = await new GpuLiveView(f.viewer, true).snapshotRgba();
    expect(Array.from(col.data.slice(0, 3))).toEqual([...yccToRgb8(100, 128, 200)]);
  });
});
