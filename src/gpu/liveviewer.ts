/**
 * LiveViewer host code (effects spec task 11.2; design D7; R4.5, R5.6, R7.6, R11.2, R12.1 to R12.3;
 * colour spec task 8.2, design D5; R3.3, R6.1 to R6.7).
 *
 * Joins the pure core (composeSO, composeIsos, domainMeans, advanceClock, schedulerNext,
 * chooseIterations, scaleLevelFor) with GpuDecoder, LadderView and Present. One `frame`:
 *
 *   1. advance the clock and ask the scheduler whether to work (or shimmer needs a frame);
 *   2. if inputs changed or time is animating: composeSO and one `updateSO` per plane that needs
 *      it; if a plane's effective kaleidoscope isometry changed: one `updateTransforms` for it;
 *   3. `step(m)` on every plane (decode submissions);
 *   4. one ladder pass per plane at L = scaleLevelFor(zoom) and one Present draw (view submission).
 *
 * Planes. Without `init.colour` there is one Plane_Rig (luma only, the greyscale path, behaviour
 * unchanged). With it there are three: Y at full size and Cb, Cr at half size (4:2:0). Each rig
 * owns its decoder, ladder, transforms and domain means; they share the view, the clock, the
 * scheduler and the Pacer (which sees the SUM of the step times, so the budget is shared). The
 * chroma ladders read the luma window position with `shift = 1` (ladder.wgsl CHROMA SHIFT).
 * Chroma planes get `chromaSettings(settings, switches)`: an effect whose switch is off is
 * neutral for chroma, and chroma s/o are rewritten only when that effective value changes.
 *
 * All buffers, pipelines and shader modules are made in `create`; a frame creates none of them.
 * The one per-frame GPU object is the small bind group `Present` records per draw (as in the
 * grey path), because the ladder output buffer it binds can be replaced by `resize`.
 * Invalid input throws RangeError. Every GPU problem is a `GpuFailure`: `create` returns it,
 * `frame` reports it in `FrameReport.failure` (and in `lastFailure`), never swallowing it.
 */
import { DEFAULT_CHROMA_SWITCHES, chromaSettings, type ChromaSwitches, type ColourPlanes } from "../core/colour";
import type { Encoding } from "../core/encoder";
import {
  composeIsos,
  composeSO,
  DEFAULT_SETTINGS,
  domainMeans,
  EFFECTS_ENABLED,
  type EffectFlags,
  type EffectSettings,
} from "../core/effects";
import type { Plane } from "../core/image";
import { chooseIterations, FRAME_BUDGET_MS, M_MAX, M_MIN, schedulerNext, type SchedulerState } from "../core/pacer";
import { toRealTransforms, type RealTransform } from "../core/realdecode";
import { animateSettings, needsFrames, NO_ANIMATION, shimmerTime, type AnimationSpec } from "../core/animate";
import { advanceClock } from "../core/shimmer";
import { BASE_ZOOM, clampView, scaleLevelFor, toZ64, viewOrigin, type View } from "../core/viewport";
import { createGpuDecoder, type GpuDecoder } from "./decoder";
import { withErrorScopes, type GpuFailure, type GpuSuccess, type ScopedResult } from "./device";
import { LadderView } from "./ladder";
import { Present } from "./present";

export interface ChromaPlaneInit {
  /** One-channel encoding of the chroma plane, at half the luma size. */
  readonly encoding: Encoding;
  /** The chroma plane (domain means and decoder start), same size as the encoding. */
  readonly plane: Plane;
}

export interface LiveViewerInit {
  /** Greyscale: the photo's encoding. Colour: the LUMA encoding. */
  readonly encoding: Encoding;
  /** Greyscale: the photo plane. Colour: the luma plane. */
  readonly photo: Plane;
  readonly canvas: HTMLCanvasElement;
  readonly effects?: EffectFlags;
  readonly format?: GPUTextureFormat;
  /** Present: colour mode with Cb and Cr planes (design D5). Absent: the greyscale path. */
  readonly colour?: {
    readonly cb: ChromaPlaneInit;
    readonly cr: ChromaPlaneInit;
    /** Which effects also apply to chroma. Default `DEFAULT_CHROMA_SWITCHES`. */
    readonly switches?: ChromaSwitches;
  };
}

export interface FrameReport {
  readonly worked: boolean;
  /** Decode iterations run this frame (0 when idle or failed before the step). */
  readonly iterations: number;
  /** Milliseconds of the decode steps (submit to onSubmittedWorkDone); the sum over the planes. */
  readonly stepMs: number;
  /** Milliseconds of the whole working frame, up to onSubmittedWorkDone of the view submission. */
  readonly totalMs: number;
  readonly timeSec: number;
  /** Set when a GPU step failed; the frame did not complete. */
  readonly failure?: GpuFailure;
}

export type CreateLiveViewerResult = { readonly ok: true; readonly viewer: LiveViewer } | GpuFailure;

/** Everything one plane needs per frame: its decoder, ladder, geometry and effect state. */
interface PlaneRig {
  readonly decoder: GpuDecoder;
  readonly ladder: LadderView;
  readonly ts: readonly RealTransform[];
  readonly means: Float32Array;
  readonly sMax: number;
  readonly isChroma: boolean;
  /** 0 for luma, 1 for a half-size chroma plane (ladder CHROMA SHIFT). */
  readonly shift: 0 | 1;
  /** Key of the kaleidoscope state written to the decoder: "0" (encoded isos) or "e:count". */
  isoKey: string;
  /** Chroma only: key of the effective s/o inputs last written (neutral at the start). */
  lastKey: string;
}

/** Key of the chroma settings that influence s and o (kaleidoscope changes isos, not s/o). */
function chromaKey(s: EffectSettings, flags: EffectFlags, timeSec: number): string {
  const shimmer = flags.shimmer && s.shimmer.on ? [s.shimmer.amplitude, s.shimmer.hz, s.shimmer.seed, timeSec] : 0;
  return JSON.stringify([s.lambda, s.negative, shimmer]);
}
const NEUTRAL_KEY = chromaKey(DEFAULT_SETTINGS, EFFECTS_ENABLED, 0);

export class LiveViewer {
  private settings: EffectSettings = DEFAULT_SETTINGS;
  private anim: AnimationSpec = NO_ANIMATION;
  private view: View = { zoom: BASE_ZOOM, cx: 0, cy: 0 };
  private reducedMotion = false;
  private sched: SchedulerState = { dirty: true, settleLeft: 0 };
  private timeSec = 0;
  private pendingStepSec = 0;
  private lastNow: number | undefined;
  private lastStep: { ms: number; iterations: number } | null = null;
  private failure: GpuFailure | null = null;
  private destroyed = false;
  private inFlight = false;

  private constructor(
    private readonly gpu: GpuSuccess,
    private readonly rigs: readonly PlaneRig[],
    private readonly present: Present,
    private readonly flags: EffectFlags,
    private switches: ChromaSwitches,
    private readonly outW: number,
    private readonly outH: number,
    private readonly width: number,
    private readonly height: number,
  ) {
    this.view = { zoom: BASE_ZOOM, cx: width / 2, cy: height / 2 };
  }

  /** Build one rig: decoder, ladder with an output buffer of the window size. */
  private static async makeRig(
    gpu: GpuSuccess,
    encoding: Encoding,
    plane: Plane,
    outW: number,
    outH: number,
    isChroma: boolean,
  ): Promise<{ readonly ok: true; readonly rig: PlaneRig } | GpuFailure> {
    const ts = toRealTransforms(encoding, 0);
    const means = domainMeans(ts, plane); // once (R5.6)
    const created = await createGpuDecoder(gpu, {
      width: encoding.width,
      height: encoding.height,
      transforms: ts,
      zoom: 1,
      start: plane,
    });
    if (!created.ok) return created;
    const decoder = created.decoder;
    const ladderMade = await LadderView.create(gpu, decoder, ts);
    if (!ladderMade.ok) {
      decoder.destroy();
      return ladderMade;
    }
    const ladder = ladderMade.ladder;
    const resized = await ladder.resize(outW, outH);
    if (!resized.ok) {
      ladder.destroy();
      decoder.destroy();
      return resized;
    }
    return {
      ok: true,
      rig: {
        decoder, ladder, ts, means,
        sMax: encoding.params.quant.sMax,
        isChroma,
        shift: isChroma ? 1 : 0,
        isoKey: "0",
        lastKey: NEUTRAL_KEY,
      },
    };
  }

  static async create(gpu: GpuSuccess, init: LiveViewerInit): Promise<CreateLiveViewerResult> {
    const { encoding, photo, canvas } = init;
    const outW = canvas.width;
    const outH = canvas.height;
    const flags = init.effects ?? EFFECTS_ENABLED;

    // Validate the colour init before any GPU work (RangeError, never a fallback).
    if (init.colour) {
      for (const [name, c] of [["cb", init.colour.cb], ["cr", init.colour.cr]] as const) {
        const hw = encoding.width / 2;
        const hh = encoding.height / 2;
        if (c.plane.width !== hw || c.plane.height !== hh) {
          throw new RangeError(`${name} plane is ${c.plane.width}x${c.plane.height}, expected ${hw}x${hh} for a ${encoding.width}x${encoding.height} luma encoding`);
        }
        if (c.encoding.width !== hw || c.encoding.height !== hh) {
          throw new RangeError(`${name} encoding is ${c.encoding.width}x${c.encoding.height}, expected ${hw}x${hh} for a ${encoding.width}x${encoding.height} luma encoding`);
        }
      }
    }

    const sources: { encoding: Encoding; plane: Plane; isChroma: boolean }[] = [{ encoding, plane: photo, isChroma: false }];
    if (init.colour) {
      sources.push({ ...init.colour.cb, isChroma: true }, { ...init.colour.cr, isChroma: true });
    }
    const rigs: PlaneRig[] = [];
    const destroyRigs = (): void => {
      for (const r of rigs) {
        r.ladder.destroy();
        r.decoder.destroy();
      }
    };
    for (const s of sources) {
      const made = await LiveViewer.makeRig(gpu, s.encoding, s.plane, outW, outH, s.isChroma);
      if (!made.ok) {
        destroyRigs();
        return made;
      }
      rigs.push(made.rig);
    }

    const context = canvas.getContext("webgpu") as GPUCanvasContext | null;
    if (!context) {
      destroyRigs();
      return { ok: false, code: "no-webgpu", message: "The canvas could not provide a WebGPU context. Reload the page or use the CPU path." };
    }
    const format = init.format ?? navigator.gpu.getPreferredCanvasFormat();
    const presentMade = await Present.create(gpu, context, format, init.colour ? { colour: true } : {});
    if (!presentMade.ok) {
      destroyRigs();
      return presentMade;
    }

    const viewer = new LiveViewer(
      gpu, rigs, presentMade.present, flags,
      init.colour?.switches ?? DEFAULT_CHROMA_SWITCHES,
      outW, outH, encoding.width, encoding.height,
    );
    return { ok: true, viewer };
  }

  /** The failure of the last frame that failed, or null. */
  get lastFailure(): GpuFailure | null { return this.failure; }

  private markDirty(): void {
    this.sched = schedulerNext(this.sched, "input").state;
  }

  setSettings(s: EffectSettings): void { this.settings = s; this.markDirty(); }
  setView(v: View): void { this.view = v; this.markDirty(); }
  setReducedMotion(r: boolean): void { this.reducedMotion = r; this.markDirty(); }
  /** Which effects also apply to the chroma planes (colour only; ignored for a grey viewer). */
  setChromaSwitches(s: ChromaSwitches): void { this.switches = s; this.markDirty(); }
  /** Which effects animate over time and how fast (product-ui D11); default nothing. */
  setAnimation(a: AnimationSpec): void { this.anim = a; this.markDirty(); }
  /** Move the shimmer clock by `sec` under reduced motion (R7.3); ignored otherwise. */
  stepClock(sec: number): void { this.pendingStepSec += sec; this.markDirty(); }

  /** The animation with disabled effects masked out (a disabled effect never animates). */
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

  private animating(): boolean {
    const shimmerOn = this.flags.shimmer && this.settings.shimmer.on;
    return needsFrames({ shimmer: { on: shimmerOn } }, this.activeAnimation(), this.reducedMotion);
  }

  /** The settings a rig composes with this frame: animated, then chroma-filtered for Cb and Cr. */
  private settingsFor(rig: PlaneRig, effective: EffectSettings): EffectSettings {
    return rig.isChroma ? chromaSettings(effective, this.switches) : effective;
  }

  async frame(nowMs: number): Promise<FrameReport> {
    if (this.destroyed) throw new Error("LiveViewer is destroyed");
    if (this.inFlight) {
      return { worked: false, iterations: 0, stepMs: 0, totalMs: 0, timeSec: this.timeSec };
    }
    this.inFlight = true;
    try {
      return await this.runFrame(nowMs);
    } finally {
      this.inFlight = false;
    }
  }

  private async runFrame(nowMs: number): Promise<FrameReport> {
    const dt = this.lastNow === undefined ? 0 : nowMs - this.lastNow;
    this.lastNow = nowMs;
    const step = this.pendingStepSec;
    this.pendingStepSec = 0;
    this.timeSec = advanceClock({ timeSec: this.timeSec }, dt, {
      reducedMotion: this.reducedMotion,
      ...(step !== 0 ? { userStepSec: step } : {}),
    }).timeSec;

    const animating = this.animating();
    const inputChanged = this.sched.dirty;
    const next = schedulerNext(this.sched, "tick");
    this.sched = next.state;
    const idle: FrameReport = { worked: false, iterations: 0, stepMs: 0, totalMs: 0, timeSec: this.timeSec };
    if (!next.doWork && !animating) return idle;

    const t0 = performance.now();
    const { device } = this.gpu;
    const fail = (failure: GpuFailure): FrameReport => {
      this.failure = failure;
      this.sched = { ...this.sched, dirty: true }; // retry on the next tick
      return { ...idle, failure };
    };

    // Effective settings of this frame: the user's, with animated values moved along their waves.
    const effective = animateSettings(this.settings, this.activeAnimation(), this.timeSec);
    // Shimmer's own clock: frozen when its Animate is off, shifted by its phase when on.
    const shimmerT = shimmerTime(this.activeAnimation(), this.timeSec);
    if (inputChanged || animating) {
      for (const rig of this.rigs) {
        if (!rig.isChroma) {
          rig.decoder.updateSO(composeSO(rig.ts, rig.means, effective, shimmerT, rig.sMax, this.flags));
          continue;
        }
        // Chroma: only rewrite s/o when the effective (switch-filtered) inputs changed (R3.3).
        const cs = chromaSettings(effective, this.switches);
        const key = chromaKey(cs, this.flags, shimmerT);
        if (key !== rig.lastKey) {
          rig.decoder.updateSO(composeSO(rig.ts, rig.means, cs, shimmerT, rig.sMax, this.flags));
          rig.lastKey = key;
        }
      }
    }
    for (const rig of this.rigs) {
      const s = this.settingsFor(rig, effective);
      const e = this.flags.kaleidoscope ? s.kaleidoscope : 0;
      // Key of the switched set: the symmetry and how many blocks use it (amount, D11). The isometry
      // words are rewritten only when that set changes, not on every animated frame.
      const switchedCount = e === 0 ? 0 : Math.floor((s.kaleidoscopeAmount ?? 1) * rig.ts.length + 1e-9);
      const key = e === 0 || switchedCount === 0 ? "0" : `${e}:${switchedCount}`;
      if (key !== rig.isoKey) {
        // Only the iso words change: `updateIsos` patches them in the packed buffer (no geometry
        // check, validation or new objects), which an animated amount needs on most frames.
        rig.decoder.updateIsos(composeIsos(rig.ts, s, this.flags));
        rig.isoKey = key;
      }
    }

    const last = this.lastStep;
    const m = last && last.ms > 0 && last.iterations > 0
      ? chooseIterations({ lastStepMs: last.ms, lastIterations: last.iterations, budgetMs: FRAME_BUDGET_MS, mMin: M_MIN, mMax: M_MAX })
      : M_MAX;
    let stepMs = 0;
    for (const rig of this.rigs) {
      const stepped = await rig.decoder.step(m);
      if (!stepped.ok) return fail(stepped);
      stepMs += stepped.value;
    }
    this.lastStep = { ms: stepMs, iterations: m };

    const L = scaleLevelFor(this.view.zoom);
    const K = BASE_ZOOM * 2 ** L;
    const view = clampView(this.view, this.width, this.height, this.outW, this.outH);
    const origin = viewOrigin(view, K, this.outW, this.outH);
    // The ladder takes unsigned origins; a window larger than the photo (output bigger than
    // the photo at low zoom) starts at 0 instead of going negative.
    const ox = Math.max(0, origin.ox);
    const oy = Math.max(0, origin.oy);
    const shown = await withErrorScopes(device, async () => {
      const enc = device.createCommandEncoder({ label: "live-view" });
      for (const rig of this.rigs) {
        rig.ladder.run(enc, { L, ox, oy, outW: this.outW, outH: this.outH, z64: toZ64(view.zoom), shift: rig.shift });
      }
      const [y, cb, cr] = this.rigs.map((r) => r.ladder.output) as [GPUBuffer, GPUBuffer | undefined, GPUBuffer | undefined];
      if (cb && cr) this.present.drawColour(enc, y, cb, cr, this.outW, this.outH);
      else this.present.draw(enc, y, this.outW, this.outH);
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
    });
    if (!shown.ok) return fail(shown);

    this.failure = null;
    return { worked: true, iterations: m, stepMs, totalMs: performance.now() - t0, timeSec: this.timeSec };
  }

  /** The displayed f32 luma window as a Plane (one staging buffer). For tests and the dev viewer's checksum. */
  async readDisplayed(): Promise<ScopedResult<Plane>> {
    if (this.destroyed) throw new Error("LiveViewer is destroyed");
    return this.rigs[0]!.ladder.readback();
  }

  /**
   * The three displayed windows (Y, Cb, Cr, each at output size, chroma already at output
   * resolution). Throws when the viewer was created without colour.
   */
  async readDisplayedColour(): Promise<ScopedResult<ColourPlanes>> {
    if (this.destroyed) throw new Error("LiveViewer is destroyed");
    if (this.rigs.length !== 3) throw new Error("readDisplayedColour needs a colour LiveViewer");
    const out: Plane[] = [];
    for (const rig of this.rigs) {
      const r = await rig.ladder.readback();
      if (!r.ok) return r;
      out.push(r.value);
    }
    return { ok: true, value: { y: out[0]!, cb: out[1]!, cr: out[2]! } };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.present.destroy();
    for (const rig of this.rigs) {
      rig.ladder.destroy();
      rig.decoder.destroy();
    }
  }
}
