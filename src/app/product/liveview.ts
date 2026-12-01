/**
 * Live_View (product-ui task 6.2; R3.3, R3.5, R3.7; design D5, D8): one interface over the GPU
 * `LiveViewer` and the CPU renderer, so the page drives both the same way.
 *
 * CPU path: every change re-decodes each plane from the photo with `decodeReal` (CPU_ITERATIONS)
 * and builds the window with the core references (`ladderView`, `colourWindow`), so equal inputs
 * give equal pixels and the result is the specification the GPU path is checked against.
 * Snapshots (Download, tests) use the same conversions as the core.
 */
import { animateSettings, needsFrames, NO_ANIMATION, shimmerTime, type AnimationSpec } from "../../core/animate";
import {
  chromaSettings,
  colourWindow,
  DEFAULT_CHROMA_SWITCHES,
  yccToRgb8,
  type ChromaSwitches,
  type ColourEncoding,
  type ColourPlanes,
} from "../../core/colour";
import { composeIsos, composeSO, DEFAULT_SETTINGS, domainMeans, type EffectFlags, type EffectSettings } from "../../core/effects";
import type { Encoding } from "../../core/encoder";
import type { Plane } from "../../core/image";
import type { Isometry } from "../../core/isometry";
import { ladderView } from "../../core/ladder";
import { decodeReal, toRealTransforms, type RealTransform } from "../../core/realdecode";
import { advanceClock } from "../../core/shimmer";
import { BASE_ZOOM, clampView, scaleLevelFor, toZ64, viewOrigin, type View } from "../../core/viewport";
import type { GpuFailure, ScopedResult } from "../../gpu/device";
import type { FrameReport } from "../../gpu/liveviewer";

export const CPU_ITERATIONS = 16;

export interface Snapshot {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface LiveView {
  setSettings(s: EffectSettings): void;
  setAnimation(a: AnimationSpec): void;
  setView(v: View): void;
  setReducedMotion(r: boolean): void;
  stepClock(sec: number): void;
  /** `totalMs`: time of a working frame up to the GPU finishing it (or the CPU render), for measurements. */
  frame(nowMs: number): Promise<{ readonly worked: boolean; readonly failure?: GpuFailure; readonly timeSec: number; readonly totalMs?: number }>;
  snapshotRgba(): Promise<Snapshot>;
  destroy(): void;
}

/** R = G = B = round(clamp(v)), alpha 255. */
export function greyToRgba(p: Plane): Uint8ClampedArray {
  const out = new Uint8ClampedArray(p.data.length * 4);
  for (let i = 0; i < p.data.length; i++) {
    const g = Math.round(Math.min(255, Math.max(0, p.data[i]!)));
    out[4 * i] = g;
    out[4 * i + 1] = g;
    out[4 * i + 2] = g;
    out[4 * i + 3] = 255;
  }
  return out;
}

/** Three windows of the same size (chroma already at output resolution) to RGBA. */
export function windowsToRgba(w: ColourPlanes): Uint8ClampedArray {
  const { width, height } = w.y;
  for (const p of [w.cb, w.cr]) {
    if (p.width !== width || p.height !== height) throw new RangeError(`windows differ in size: ${width}x${height} and ${p.width}x${p.height}`);
  }
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const [r, g, b] = yccToRgb8(w.y.data[i]!, w.cb.data[i]!, w.cr.data[i]!);
    out[4 * i] = r;
    out[4 * i + 1] = g;
    out[4 * i + 2] = b;
    out[4 * i + 3] = 255;
  }
  return out;
}

// ---------------------------------------------------------------------------
// GPU
// ---------------------------------------------------------------------------

/** The parts of `LiveViewer` this wrapper uses (a fake in tests). */
export interface LiveViewerLike {
  setSettings(s: EffectSettings): void;
  setView(v: View): void;
  setReducedMotion(r: boolean): void;
  setAnimation(a: AnimationSpec): void;
  stepClock(sec: number): void;
  frame(nowMs: number): Promise<FrameReport>;
  readDisplayed(): Promise<ScopedResult<Plane>>;
  readDisplayedColour(): Promise<ScopedResult<ColourPlanes>>;
  destroy(): void;
}

export class GpuLiveView implements LiveView {
  constructor(private readonly viewer: LiveViewerLike, private readonly colour: boolean) {}
  setSettings(s: EffectSettings): void { this.viewer.setSettings(s); }
  setAnimation(a: AnimationSpec): void { this.viewer.setAnimation(a); }
  setView(v: View): void { this.viewer.setView(v); }
  setReducedMotion(r: boolean): void { this.viewer.setReducedMotion(r); }
  stepClock(sec: number): void { this.viewer.stepClock(sec); }
  async frame(nowMs: number) {
    const r = await this.viewer.frame(nowMs);
    return { worked: r.worked, timeSec: r.timeSec, totalMs: r.totalMs, ...(r.failure ? { failure: r.failure } : {}) };
  }
  async snapshotRgba(): Promise<Snapshot> {
    if (this.colour) {
      const r = await this.viewer.readDisplayedColour();
      if (!r.ok) throw new Error(`[${r.code}] ${r.message}`);
      return { width: r.value.y.width, height: r.value.y.height, data: windowsToRgba(r.value) };
    }
    const r = await this.viewer.readDisplayed();
    if (!r.ok) throw new Error(`[${r.code}] ${r.message}`);
    return { width: r.value.width, height: r.value.height, data: greyToRgba(r.value) };
  }
  destroy(): void { this.viewer.destroy(); }
}

// ---------------------------------------------------------------------------
// CPU
// ---------------------------------------------------------------------------

export type CpuSource =
  | { readonly kind: "grey"; readonly encoding: Encoding; readonly plane: Plane }
  | { readonly kind: "colour"; readonly encoding: ColourEncoding; readonly planes: ColourPlanes };

interface CpuRig {
  readonly ts: readonly RealTransform[];
  readonly means: Float32Array;
  readonly sMax: number;
  readonly plane: Plane;
  readonly chroma: boolean;
}

export class CpuLiveView implements LiveView {
  private settings: EffectSettings = DEFAULT_SETTINGS;
  private anim: AnimationSpec = NO_ANIMATION;
  private view: View;
  private reducedMotion = false;
  private dirty = true;
  private timeSec = 0;
  private pendingStep = 0;
  private lastNow: number | undefined;
  private last: Uint8ClampedArray | null = null;
  private readonly rigs: readonly CpuRig[];
  private readonly width: number;
  private readonly height: number;

  constructor(
    source: CpuSource,
    private readonly outW: number,
    private readonly outH: number,
    private readonly draw: (rgba: Uint8ClampedArray) => void,
    private readonly flags: EffectFlags,
    private readonly switches: ChromaSwitches = DEFAULT_CHROMA_SWITCHES,
  ) {
    const rig = (enc: Encoding, plane: Plane, chroma: boolean): CpuRig => {
      const ts = toRealTransforms(enc, 0);
      return { ts, means: domainMeans(ts, plane), sMax: enc.params.quant.sMax, plane, chroma };
    };
    if (source.kind === "grey") {
      this.rigs = [rig(source.encoding, source.plane, false)];
    } else {
      this.rigs = [
        rig(source.encoding.y, source.planes.y, false),
        rig(source.encoding.cb, source.planes.cb, true),
        rig(source.encoding.cr, source.planes.cr, true),
      ];
    }
    this.width = this.rigs[0]!.plane.width;
    this.height = this.rigs[0]!.plane.height;
    this.view = { zoom: BASE_ZOOM, cx: this.width / 2, cy: this.height / 2 };
  }

  setSettings(s: EffectSettings): void { this.settings = s; this.dirty = true; }
  setAnimation(a: AnimationSpec): void { this.anim = a; this.dirty = true; }
  setView(v: View): void { this.view = v; this.dirty = true; }
  setReducedMotion(r: boolean): void { this.reducedMotion = r; this.dirty = true; }
  stepClock(sec: number): void { this.pendingStep += sec; this.dirty = true; }

  private activeAnimation(): AnimationSpec {
    const a = this.anim;
    return {
      dream: a.dream && this.flags.dream,
      negative: a.negative && this.flags.negative,
      kaleidoscope: a.kaleidoscope && this.flags.kaleidoscope,
      ...(a.shimmer !== undefined ? { shimmer: a.shimmer && this.flags.shimmer } : {}),
      hz: a.hz,
      ...(a.phases ? { phases: a.phases } : {}),
    };
  }

  async frame(nowMs: number) {
    const dt = this.lastNow === undefined ? 0 : nowMs - this.lastNow;
    this.lastNow = nowMs;
    const step = this.pendingStep;
    this.pendingStep = 0;
    this.timeSec = advanceClock({ timeSec: this.timeSec }, dt, { reducedMotion: this.reducedMotion, ...(step !== 0 ? { userStepSec: step } : {}) }).timeSec;
    const shimmerOn = this.flags.shimmer && this.settings.shimmer.on;
    const animating = needsFrames({ shimmer: { on: shimmerOn } }, this.activeAnimation(), this.reducedMotion);
    if (!this.dirty && !animating) return { worked: false, timeSec: this.timeSec };
    // (shimmerTime is applied in render, so a frozen shimmer still draws its fixed pattern.)
    this.dirty = false;
    const t0 = performance.now();
    this.last = this.render();
    this.draw(this.last);
    return { worked: true, timeSec: this.timeSec, totalMs: performance.now() - t0 };
  }

  private render(): Uint8ClampedArray {
    const effective = animateSettings(this.settings, this.activeAnimation(), this.timeSec);
    const composed = this.rigs.map((r) => {
      const s = r.chroma ? chromaSettings(effective, this.switches) : effective;
      const so = composeSO(r.ts, r.means, s, shimmerTime(this.activeAnimation(), this.timeSec), r.sMax, this.flags);
      const isos = composeIsos(r.ts, s, this.flags);
      return r.ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]!, iso: isos[i] as Isometry }));
    });
    const bases = this.rigs.map((r, i) => decodeReal(r.plane.width, r.plane.height, composed[i]!, r.plane, 1, CPU_ITERATIONS));
    const v = clampView(this.view, this.width, this.height, this.outW, this.outH);
    const L = scaleLevelFor(v.zoom);
    const o = viewOrigin(v, BASE_ZOOM * 2 ** L, this.outW, this.outH);
    const params = { L, ox: Math.max(0, o.ox), oy: Math.max(0, o.oy), outW: this.outW, outH: this.outH, z64: toZ64(v.zoom) };
    if (this.rigs.length === 3) {
      return colourWindow({ bases: { y: bases[0]!, cb: bases[1]!, cr: bases[2]! }, ts: { y: composed[0]!, cb: composed[1]!, cr: composed[2]! }, view: params });
    }
    return greyToRgba(ladderView(bases[0]!, composed[0]!, this.width, this.height, params));
  }

  async snapshotRgba(): Promise<Snapshot> {
    if (!this.last) this.last = this.render();
    return { width: this.outW, height: this.outH, data: Uint8ClampedArray.from(this.last) };
  }

  destroy(): void {
    this.last = null;
  }
}
