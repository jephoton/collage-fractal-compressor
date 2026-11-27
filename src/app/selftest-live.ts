// Dev-only live timing check (gpu-decoder task 9; extended by effects task 15.2).
// Open /selftest?live=<photo>. Not part of `pnpm test:gpu`.
//
// Loads a 512x512 greyscale photo, encodes it with `encodeAuto`, builds a `GpuDecoder`
// at zoom 1, a `LadderView` and a `Present` onto a WebGPU canvas, and shows a native range
// input ("dream λ"). Each update is what the product does per frame:
//
//   composeSO (core) -> updateSO -> step(m) -> one ladder pass -> present to the canvas
//
// with no readback. A scripted sweep (λ 0 -> 1 -> 0 in 100 updates, run three times, m = 8)
// records step, view and total times. A second part times the ladder pass alone at levels
// 0, 5 and 10 for a 1024 x 1024 output. The warm-versus-cold check compares the decoder
// image after the sweep with a cold 200-round decode at λ = 1 (peak) and λ = 0 (end).
//
// Qualitative judgement (shimmer amplitude, kaleidoscope order; spec questions Q3 and Q4)
// is not measured here: use /viewer, which has those controls, and record the judgement
// by hand in docs/current-state.md.

import { composeSO, DEFAULT_SETTINGS, domainMeans } from "../core/effects";
import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { makePlane, type Plane } from "../core/image";
import { FRAME_BUDGET_MS } from "../core/pacer";
import { toRealTransforms } from "../core/realdecode";
import { BASE_ZOOM, clampView, scaleLevelFor, toZ64, viewOrigin } from "../core/viewport";
import { encodeAuto } from "../gpu/auto";
import { createGpuDecoder, type GpuDecoder } from "../gpu/decoder";
import type { GpuSuccess } from "../gpu/device";
import { LadderView } from "../gpu/ladder";
import { Present } from "../gpu/present";

/** Iterations per update (warm start). */
export const LIVE_M = 8;
/** Rounds used for the cold reference decode of a given λ. */
const COLD_ROUNDS = 200;
const SWEEP_STEPS = 100;
const SWEEPS = 3;
/** Ladder-only timing: output side, levels and repeats. */
const LADDER_OUT = 1024;
const LADDER_LEVELS = [0, 5, 10] as const;
const LADDER_REPEATS = 30;

export interface LiveStats {
  readonly median: number;
  readonly worst: number;
}

export interface SweepReport {
  readonly stepMs: LiveStats;
  /** Ladder pass plus present, submit to onSubmittedWorkDone. */
  readonly viewMs: LiveStats;
  /** composeSO + updateSO + step + view. */
  readonly totalMs: LiveStats;
  readonly medianUpdatesPerSecond: number;
}

export interface LadderTiming {
  readonly L: number;
  readonly zoom: number;
  readonly out: string;
  readonly passMs: LiveStats;
}

export interface LiveReport {
  readonly photo: string;
  readonly adapter: string;
  readonly userAgent: string;
  readonly canvas: string;
  readonly m: number;
  readonly updatesPerSweep: number;
  readonly sweeps: readonly SweepReport[];
  /** Median of the sweep medians, and the worst single update over all sweeps. */
  readonly totalMs: LiveStats;
  readonly frameBudgetMs: number;
  readonly meetsBudget: boolean;
  readonly ladder: readonly LadderTiming[];
  /** Max |warm - cold(200 rounds)| in grey levels at the sweep peak (λ=1) and end (λ=0). */
  readonly warmVsColdMax: { readonly peak: number; readonly end: number };
  readonly maxAbsS: number;
  readonly encodeMs: number | null;
  readonly encodeBackend: string;
}

declare global {
  interface Window {
    __live?: { status: "loading" | "ready" | "sweeping" | "done" | "error"; report?: LiveReport; error?: string; sweep?: () => Promise<LiveReport> };
  }
}

function stats(xs: number[]): LiveStats {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return { median, worst: s[s.length - 1]! };
}

function maxAbsDiff(a: Plane, b: Plane): number {
  let m = 0;
  for (let i = 0; i < a.data.length; i++) m = Math.max(m, Math.abs(a.data[i]! - b.data[i]!));
  return m;
}

function must<T>(r: { ok: true; value: T } | { ok: false; code: string; message: string }): T {
  if (!r.ok) throw new Error(`[${r.code}] ${r.message}`);
  return r.value;
}

export async function runLive(
  gpu: GpuSuccess,
  photoName: string,
  loadPlane: (name: string, size: number) => Promise<Plane>,
): Promise<void> {
  const status = document.getElementById("status");
  const set = (s: string): void => {
    if (status) status.textContent = s;
  };
  window.__live = { status: "loading" };
  try {
    const photo = await loadPlane(photoName, 512);
    set(`Encoding ${photoName} on the GPU…`);
    const enc = await encodeAuto(photo, DEFAULT_ENCODE_PARAMS, { gpu });
    const ts = toRealTransforms(enc.encoding, 0);
    const sMax = enc.encoding.params.quant.sMax;
    const means = domainMeans(ts, photo);
    const mid = makePlane(512, 512, new Float32Array(512 * 512).fill(128));
    const created = await createGpuDecoder(gpu, { width: 512, height: 512, transforms: ts, zoom: 1, start: mid });
    if (!created.ok) throw new Error(`[${created.code}] ${created.message}`);
    const dec: GpuDecoder = created.decoder;
    const converge = async (): Promise<void> => {
      must(await dec.step(COLD_ROUNDS));
    };
    await converge(); // start the sweep from the converged λ = 0 image

    // --- the displayed view: ladder at the photo's size, presented to a WebGPU canvas ---
    const W = dec.canvasWidth;
    const H = dec.canvasHeight;
    const lmade = await LadderView.create(gpu, dec, ts);
    if (!lmade.ok) throw new Error(`[${lmade.code}] ${lmade.message}`);
    const ladder = lmade.ladder;
    must(await ladder.resize(W, H));

    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    canvas.setAttribute("data-testid", "live-canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${photoName}, decoded live from its fractal code`);
    const context = canvas.getContext("webgpu") as GPUCanvasContext | null;
    if (!context) throw new Error("no WebGPU canvas context");
    const pmade = await Present.create(gpu, context, navigator.gpu.getPreferredCanvasFormat());
    if (!pmade.ok) throw new Error(`[${pmade.code}] ${pmade.message}`);
    const present = pmade.present;

    /** Ladder params for zoom 2^L (centred) on an outW x outH window of this photo. */
    const paramsAt = (L: number, outW: number, outH: number) => {
      const zoom = BASE_ZOOM * 2 ** L;
      const view = clampView({ zoom, cx: W / 2, cy: H / 2 }, W, H, outW, outH);
      const lvl = scaleLevelFor(view.zoom);
      if (lvl !== L) throw new Error(`zoom ${view.zoom} has level ${lvl}, expected ${L}`);
      const o = viewOrigin(view, BASE_ZOOM * 2 ** L, outW, outH);
      return { L, ox: Math.max(0, o.ox), oy: Math.max(0, o.oy), outW, outH, z64: toZ64(view.zoom) };
    };
    const view0 = paramsAt(0, W, H);

    // --- DOM: label, range input, canvas, report ---
    const main = document.querySelector("main") ?? document.body;
    const style = document.createElement("style");
    style.textContent = "#live-lambda:focus-visible{outline:3px solid #1a5fb4;outline-offset:3px}";
    const label = document.createElement("label");
    label.htmlFor = "live-lambda";
    label.textContent = "dream λ ";
    const slider = document.createElement("input");
    slider.type = "range";
    slider.id = "live-lambda";
    slider.min = "0";
    slider.max = "1";
    slider.step = "0.01";
    slider.value = "0";
    slider.setAttribute("data-testid", "live-lambda");
    const out = document.createElement("output");
    out.htmlFor = "live-lambda";
    out.textContent = " 0.00";
    const note = document.createElement("p");
    note.setAttribute("data-testid", "live-report");
    const wrap = document.createElement("section");
    wrap.append(style, label, slider, out, document.createElement("br"), canvas, note);
    main.prepend(wrap);

    /** One update: composeSO, updateSO, step(m), ladder + present. Times in ms. */
    const update = async (lambda: number): Promise<{ stepMs: number; viewMs: number; totalMs: number }> => {
      const t0 = performance.now();
      dec.updateSO(composeSO(ts, means, { ...DEFAULT_SETTINGS, lambda }, 0, sMax));
      const stepMs = must(await dec.step(LIVE_M));
      const t1 = performance.now();
      const device = gpu.device;
      const e = device.createCommandEncoder({ label: "live-view" });
      ladder.run(e, view0);
      present.draw(e, ladder.output, W, H);
      device.queue.submit([e.finish()]);
      await device.queue.onSubmittedWorkDone();
      const t2 = performance.now();
      return { stepMs, viewMs: t2 - t1, totalMs: t2 - t0 };
    };

    // Live handler: one update in flight; the newest value wins while busy.
    let busy = false;
    let pending: number | null = null;
    const onInput = async (): Promise<void> => {
      out.textContent = ` ${Number(slider.value).toFixed(2)}`;
      pending = Number(slider.value);
      if (busy) return;
      busy = true;
      try {
        while (pending !== null) {
          const l = pending;
          pending = null;
          await update(l);
        }
      } catch (e) {
        set(`Decode error: ${e instanceof Error ? e.message : String(e)}`);
      }
      busy = false;
    };
    slider.addEventListener("input", () => void onInput());

    /** Ladder pass alone (no decode step) at one level into a LADDER_OUT² output. */
    const timeLadder = async (big: LadderView, L: number): Promise<LadderTiming> => {
      const p = paramsAt(L, LADDER_OUT, LADDER_OUT);
      const device = gpu.device;
      const ms: number[] = [];
      for (let i = 0; i < LADDER_REPEATS + 2; i++) {
        const t0 = performance.now();
        const e = device.createCommandEncoder({ label: `ladder-time-L${L}` });
        big.run(e, p);
        device.queue.submit([e.finish()]);
        await device.queue.onSubmittedWorkDone();
        if (i >= 2) ms.push(performance.now() - t0); // two warm-up passes dropped
      }
      return { L, zoom: BASE_ZOOM * 2 ** L, out: `${LADDER_OUT}x${LADDER_OUT}`, passMs: stats(ms) };
    };

    const sweep = async (): Promise<LiveReport> => {
      window.__live = { ...window.__live!, status: "sweeping" };
      const sweeps: SweepReport[] = [];
      const allTotals: number[] = [];
      let peak: Plane | null = null;
      let end: Plane | null = null;
      for (let s = 0; s < SWEEPS; s++) {
        const stepMs: number[] = [];
        const viewMs: number[] = [];
        const totMs: number[] = [];
        for (let i = 1; i <= SWEEP_STEPS; i++) {
          const lambda = 1 - Math.abs(1 - i / (SWEEP_STEPS / 2));
          slider.value = lambda.toFixed(4);
          out.textContent = ` ${lambda.toFixed(2)}`;
          const r = await update(lambda);
          stepMs.push(r.stepMs);
          viewMs.push(r.viewMs);
          totMs.push(r.totalMs);
          // Warm-versus-cold uses the last sweep only; reading back costs time but is outside `update`.
          if (s === SWEEPS - 1 && i === SWEEP_STEPS / 2) peak = must(await dec.readback());
          if (s === SWEEPS - 1 && i === SWEEP_STEPS) end = must(await dec.readback());
        }
        const tot = stats(totMs);
        sweeps.push({
          stepMs: stats(stepMs),
          viewMs: stats(viewMs),
          totalMs: tot,
          medianUpdatesPerSecond: 1000 / tot.median,
        });
        allTotals.push(...totMs);
      }
      // Cold reference at the same λ: reset to mid-grey, many rounds.
      const cold = async (lambda: number): Promise<Plane> => {
        dec.reset();
        dec.updateSO(composeSO(ts, means, { ...DEFAULT_SETTINGS, lambda }, 0, sMax));
        await converge();
        return must(await dec.readback());
      };
      const peakDiff = maxAbsDiff(peak!, await cold(1));
      const endDiff = maxAbsDiff(end!, await cold(0));

      // Ladder-only timing at 1024 x 1024.
      const bmade = await LadderView.create(gpu, dec, ts);
      if (!bmade.ok) throw new Error(`[${bmade.code}] ${bmade.message}`);
      const big = bmade.ladder;
      const ladderTimes: LadderTiming[] = [];
      try {
        must(await big.resize(LADDER_OUT, LADDER_OUT));
        for (const L of LADDER_LEVELS) ladderTimes.push(await timeLadder(big, L));
      } finally {
        big.destroy();
      }

      const medOfMedians = stats(sweeps.map((s) => s.totalMs.median)).median;
      const report: LiveReport = {
        photo: photoName,
        adapter: gpu.adapter.label,
        userAgent: navigator.userAgent,
        canvas: `${W}x${H}`,
        m: LIVE_M,
        updatesPerSweep: SWEEP_STEPS,
        sweeps,
        totalMs: { median: medOfMedians, worst: Math.max(...allTotals) },
        frameBudgetMs: FRAME_BUDGET_MS,
        meetsBudget: medOfMedians <= FRAME_BUDGET_MS,
        ladder: ladderTimes,
        warmVsColdMax: { peak: peakDiff, end: endDiff },
        maxAbsS: dec.maxAbsS,
        encodeMs: enc.timings.gpuMs,
        encodeBackend: enc.backend,
      };
      note.textContent = JSON.stringify(report);
      window.__live = { status: "done", report, sweep };
      return report;
    };

    window.__live = { status: "ready", sweep };
    set(`Live timing ready: ${photoName}, ${W}x${H}, m = ${LIVE_M}. Move the "dream λ" slider (arrow keys work), or call window.__live.sweep().`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    window.__live = { status: "error", error: msg };
    set(`Live check failed: ${msg}`);
  }
}
