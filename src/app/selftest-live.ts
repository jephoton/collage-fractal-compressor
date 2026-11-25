// Dev-only live-slider smoke check (gpu-decoder task 9, R13). Open
// /selftest?live=<photo>. Not part of `pnpm test:gpu`.
//
// Loads a 512x512 greyscale photo, encodes it with `encodeAuto`, builds a
// `GpuDecoder` at zoom 1 and shows a native range input ("dream λ"). Each input
// event calls `updateSO` then `step(m)` (warm start) and draws the image.
// A scripted sweep (λ 0 -> 1 -> 0 in 100 steps) records frame times.

import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { DEFAULT_QUANT } from "../core/fit";
import { makePlane, type Plane } from "../core/image";
import { toRealTransforms, type RealTransform } from "../core/realdecode";
import { encodeAuto } from "../gpu/auto";
import { createGpuDecoder, type GpuDecoder } from "../gpu/decoder";
import { packSO } from "../gpu/decodelayout";
import type { GpuSuccess } from "../gpu/device";

/** Iterations per slider event (warm start). */
export const LIVE_M = 8;
/** Rounds used for the cold reference decode of a given λ. */
const COLD_ROUNDS = 200;
const SWEEP_STEPS = 100;

export interface LiveStats {
  readonly median: number;
  readonly worst: number;
}

export interface LiveReport {
  readonly photo: string;
  readonly adapter: string;
  readonly userAgent: string;
  readonly canvas: string;
  readonly zoom: number;
  readonly m: number;
  readonly updates: number;
  readonly stepMs: LiveStats;
  readonly readbackDrawMs: LiveStats;
  readonly totalMs: LiveStats;
  readonly medianUpdatesPerSecond: number;
  readonly meets30: boolean;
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

/** Mean of the (2*size)^2 domain block in the source photo; any isometry keeps it. */
function domainMean(photo: Plane, t: RealTransform): number {
  const n = 2 * t.size;
  let sum = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) sum += photo.data[(t.dy + y) * photo.width + t.dx + x]!;
  return sum / (n * n);
}

/**
 * THROWAWAY dream mapping, replaced by the `effects` spec. Pushes |s| towards
 * sMax: s' = s + λ (sign(s) sMax - s). o' keeps the block mean: the block's
 * output mean is s*mD + o, with mD the mean of its domain in the photo, so
 * o' = o + (s - s') * mD.
 */
function dreamSO(ts: readonly RealTransform[], means: Float32Array, lambda: number): Float32Array {
  const sMax = DEFAULT_QUANT.sMax;
  return packSO(
    ts.map((t, i) => {
      const s2 = t.s + lambda * (Math.sign(t.s) * sMax - t.s);
      return { s: s2, o: t.o + (t.s - s2) * means[i]! };
    }),
  );
}

function maxAbsDiff(a: Plane, b: Plane): number {
  let m = 0;
  for (let i = 0; i < a.data.length; i++) m = Math.max(m, Math.abs(a.data[i]! - b.data[i]!));
  return m;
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
    const ts = toRealTransforms(enc.encoding);
    const means = Float32Array.from(ts, (t) => domainMean(photo, t));
    const mid = makePlane(512, 512, new Float32Array(512 * 512).fill(128));
    const created = await createGpuDecoder(gpu, { width: 512, height: 512, transforms: ts, zoom: 1, start: mid });
    if (!created.ok) throw new Error(`[${created.code}] ${created.message}`);
    const dec: GpuDecoder = created.decoder;
    const converge = async (): Promise<void> => {
      const r = await dec.step(COLD_ROUNDS);
      if (!r.ok) throw new Error(`[${r.code}] ${r.message}`);
    };
    await converge(); // start the sweep from the converged λ = 0 image

    // --- DOM: label, range input, canvas ---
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
    const canvas = document.createElement("canvas");
    canvas.width = dec.canvasWidth;
    canvas.height = dec.canvasHeight;
    canvas.setAttribute("data-testid", "live-canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${photoName}, decoded live from its fractal code`);
    const g2d = canvas.getContext("2d");
    if (!g2d) throw new Error("no 2d canvas context");
    const note = document.createElement("p");
    note.setAttribute("data-testid", "live-report");
    const wrap = document.createElement("section");
    wrap.append(style, label, slider, out, document.createElement("br"), canvas, note);
    main.prepend(wrap);

    const draw = (plane: Plane): void => {
      const img = g2d.createImageData(plane.width, plane.height);
      for (let i = 0; i < plane.data.length; i++) {
        const v = plane.data[i]!;
        img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = v;
        img.data[4 * i + 3] = 255;
      }
      g2d.putImageData(img, 0, 0);
    };

    /** One slider update: updateSO, step(m), readback, draw. Times in ms. */
    const update = async (lambda: number): Promise<{ stepMs: number; readDrawMs: number; totalMs: number; plane: Plane }> => {
      const t0 = performance.now();
      dec.updateSO(dreamSO(ts, means, lambda));
      const st = await dec.step(LIVE_M);
      if (!st.ok) throw new Error(`[${st.code}] ${st.message}`);
      const t1 = performance.now();
      const rb = await dec.readback();
      if (!rb.ok) throw new Error(`[${rb.code}] ${rb.message}`);
      draw(rb.value);
      const t2 = performance.now();
      return { stepMs: st.value, readDrawMs: t2 - t1, totalMs: t2 - t0, plane: rb.value };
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

    const sweep = async (): Promise<LiveReport> => {
      window.__live = { ...window.__live!, status: "sweeping" };
      const stepMs: number[] = [];
      const rdMs: number[] = [];
      const totMs: number[] = [];
      let peak: Plane | null = null;
      let end: Plane | null = null;
      for (let i = 1; i <= SWEEP_STEPS; i++) {
        const lambda = 1 - Math.abs(1 - i / (SWEEP_STEPS / 2));
        slider.value = lambda.toFixed(4);
        out.textContent = ` ${lambda.toFixed(2)}`;
        const r = await update(lambda);
        stepMs.push(r.stepMs);
        rdMs.push(r.readDrawMs);
        totMs.push(r.totalMs);
        if (i === SWEEP_STEPS / 2) peak = r.plane;
        if (i === SWEEP_STEPS) end = r.plane;
      }
      // Cold reference at the same λ: reset to mid-grey, many rounds.
      const cold = async (lambda: number): Promise<Plane> => {
        dec.reset();
        dec.updateSO(dreamSO(ts, means, lambda));
        await converge();
        const rb = await dec.readback();
        if (!rb.ok) throw new Error(`[${rb.code}] ${rb.message}`);
        return rb.value;
      };
      const peakDiff = maxAbsDiff(peak!, await cold(1));
      const endDiff = maxAbsDiff(end!, await cold(0));
      const tot = stats(totMs);
      const report: LiveReport = {
        photo: photoName,
        adapter: gpu.adapter.label,
        userAgent: navigator.userAgent,
        canvas: `${dec.canvasWidth}x${dec.canvasHeight}`,
        zoom: dec.zoom,
        m: LIVE_M,
        updates: SWEEP_STEPS,
        stepMs: stats(stepMs),
        readbackDrawMs: stats(rdMs),
        totalMs: tot,
        medianUpdatesPerSecond: 1000 / tot.median,
        meets30: 1000 / tot.median >= 30,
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
    set(`Live slider ready: ${photoName}, ${dec.canvasWidth}x${dec.canvasHeight}, m = ${LIVE_M}. Move the "dream λ" slider (arrow keys work).`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    window.__live = { status: "error", error: msg };
    set(`Live check failed: ${msg}`);
  }
}
