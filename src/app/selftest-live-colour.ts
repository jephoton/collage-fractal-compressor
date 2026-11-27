// Dev-only colour timing check (colour spec task 13.2; R2.7, R10.1, R10.2).
// Open /selftest?live=<photo>&colour=1 (photo from test-images/colour/). Not part of `pnpm test:gpu`.
//
// Same method as the grey check in selftest-live.ts (effects task 15.2), on ONE colour photo:
//   1. encode Y (512 x 512), Cb and Cr (256 x 256) with `encodeColour` (fixed 8 x 8, the viewer's
//      encoder) and report per-plane encode time and unresolved blocks (decision 0004: flat
//      planes are slow on the GPU path, and chroma is smooth);
//   2. sweep A, "grey": the Y plane alone through one decoder, one ladder pass and `draw`;
//   3. sweep B, "colour": Y, Cb and Cr through three decoders, three ladder passes (shift 0, 1, 1)
//      and one `drawColour`, with dream on luma only (the default chroma switches).
// Each sweep: 100 updates (lambda 0 -> 1 -> 0), three sweeps, m = 8, no readback. Results in
// `window.__live.report` and the page text.

import { chromaSettings, DEFAULT_CHROMA_SWITCHES, type ColourPlanes } from "../core/colour";
import { composeSO, DEFAULT_SETTINGS, domainMeans } from "../core/effects";
import { DEFAULT_ENCODE_PARAMS, type Encoding } from "../core/encoder";
import { makePlane, type Plane } from "../core/image";
import { FRAME_BUDGET_MS } from "../core/pacer";
import { toRealTransforms, type RealTransform } from "../core/realdecode";
import { BASE_ZOOM, clampView, toZ64, viewOrigin } from "../core/viewport";
import { encodeColour } from "../gpu/colourencoder";
import { createGpuDecoder, type GpuDecoder } from "../gpu/decoder";
import type { GpuSuccess } from "../gpu/device";
import { LadderView } from "../gpu/ladder";
import { Present } from "../gpu/present";
import type { LiveStats } from "./selftest-live";

const M = 8;
const SWEEP_STEPS = 100;
const SWEEPS = 3;
const COLD_ROUNDS = 200;
const SIZE = 512;

interface Rig {
  readonly decoder: GpuDecoder;
  readonly ladder: LadderView;
  readonly ts: readonly RealTransform[];
  readonly means: Float32Array;
  readonly sMax: number;
  readonly shift: 0 | 1;
  readonly chroma: boolean;
}

export interface ColourSweep {
  readonly stepMs: LiveStats;
  readonly viewMs: LiveStats;
  readonly totalMs: LiveStats;
}

export interface ColourLiveReport {
  readonly photo: string;
  readonly adapter: string;
  readonly userAgent: string;
  readonly canvas: string;
  readonly m: number;
  readonly encode: ReadonlyArray<{ plane: string; size: string; backend: string; deviceMs: number | null; hostMs: number | null; cpuMs: number | null; unresolved: number | null; blocks: number }>;
  readonly grey: { readonly sweeps: readonly ColourSweep[]; readonly medianTotalMs: number; readonly worstTotalMs: number };
  readonly colour: { readonly sweeps: readonly ColourSweep[]; readonly medianTotalMs: number; readonly worstTotalMs: number };
  readonly colourToGreyRatio: number;
  readonly frameBudgetMs: number;
  readonly colourMeetsBudget: boolean;
}

declare global {
  interface Window {
    __liveColour?: { status: "loading" | "ready" | "sweeping" | "done" | "error"; report?: ColourLiveReport; error?: string; sweep?: () => Promise<ColourLiveReport> };
  }
}

function stats(xs: number[]): LiveStats {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return { median, worst: s[s.length - 1]! };
}

function must<T>(r: { ok: true; value: T } | { ok: false; code: string; message: string }): T {
  if (!r.ok) throw new Error(`[${r.code}] ${r.message}`);
  return r.value;
}

async function makeRig(gpu: GpuSuccess, enc: Encoding, plane: Plane, chroma: boolean): Promise<Rig> {
  const ts = toRealTransforms(enc, 0);
  const mid = makePlane(enc.width, enc.height, new Float32Array(enc.width * enc.height).fill(128));
  const d = await createGpuDecoder(gpu, { width: enc.width, height: enc.height, transforms: ts, zoom: 1, start: mid });
  if (!d.ok) throw new Error(`[${d.code}] ${d.message}`);
  must(await d.decoder.step(COLD_ROUNDS));
  const l = await LadderView.create(gpu, d.decoder, ts);
  if (!l.ok) throw new Error(`[${l.code}] ${l.message}`);
  must(await l.ladder.resize(SIZE, SIZE));
  return { decoder: d.decoder, ladder: l.ladder, ts, means: domainMeans(ts, plane), sMax: enc.params.quant.sMax, shift: chroma ? 1 : 0, chroma };
}

export async function runLiveColour(
  gpu: GpuSuccess,
  photoName: string,
  loadColour: (name: string, size: number) => Promise<ColourPlanes>,
): Promise<void> {
  const status = document.getElementById("status");
  const set = (s: string): void => {
    if (status) status.textContent = s;
  };
  window.__liveColour = { status: "loading" };
  try {
    const planes = await loadColour(photoName, SIZE);
    set(`Encoding ${photoName} (colour) on the GPU…`);
    const enc = await encodeColour(planes, DEFAULT_ENCODE_PARAMS, { gpu });
    const encodeReport = (["y", "cb", "cr"] as const).map((k, i) => {
      const r = enc.planes[i]!;
      return {
        plane: k,
        size: `${enc.encoding[k].width}x${enc.encoding[k].height}`,
        backend: r.backend,
        deviceMs: r.gpuDetail?.deviceMs ?? null,
        hostMs: r.gpuDetail?.hostMs ?? null,
        cpuMs: r.timings.cpuMs,
        unresolved: r.gpuDetail?.unresolvedBlocks ?? null,
        blocks: enc.encoding[k].transforms[0]!.length,
      };
    });

    const rigs = [
      await makeRig(gpu, enc.encoding.y, planes.y, false),
      await makeRig(gpu, enc.encoding.cb, planes.cb, true),
      await makeRig(gpu, enc.encoding.cr, planes.cr, true),
    ];
    const canvas = document.createElement("canvas");
    canvas.width = SIZE;
    canvas.height = SIZE;
    canvas.setAttribute("data-testid", "live-colour-canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${photoName} in colour, decoded live from its fractal code`);
    const context = canvas.getContext("webgpu") as GPUCanvasContext | null;
    if (!context) throw new Error("no WebGPU canvas context");
    const pm = await Present.create(gpu, context, navigator.gpu.getPreferredCanvasFormat(), { colour: true });
    if (!pm.ok) throw new Error(`[${pm.code}] ${pm.message}`);
    const present = pm.present;
    const note = document.createElement("p");
    note.setAttribute("data-testid", "live-colour-report");
    (document.querySelector("main") ?? document.body).prepend(canvas, note);

    const view = clampView({ zoom: BASE_ZOOM, cx: SIZE / 2, cy: SIZE / 2 }, SIZE, SIZE, SIZE, SIZE);
    const o = viewOrigin(view, 1, SIZE, SIZE);
    const params = { L: 0, ox: Math.max(0, o.ox), oy: Math.max(0, o.oy), outW: SIZE, outH: SIZE, z64: toZ64(view.zoom) };

    /** One update over `active` rigs: compose and write s/o (chroma only if it changes), step(m) each, ladders, one present. */
    const update = async (active: readonly Rig[], lambda: number): Promise<{ stepMs: number; viewMs: number; totalMs: number }> => {
      const t0 = performance.now();
      const settings = { ...DEFAULT_SETTINGS, lambda };
      for (const r of active) {
        // With the default switches dream is luma only, so chroma s/o stay neutral and are not
        // rewritten: the same rule LiveViewer applies (chromaSettings drops lambda for chroma).
        if (r.chroma && chromaSettings(settings, DEFAULT_CHROMA_SWITCHES).lambda === 0) continue;
        r.decoder.updateSO(composeSO(r.ts, r.means, r.chroma ? chromaSettings(settings, DEFAULT_CHROMA_SWITCHES) : settings, 0, r.sMax));
      }
      let stepMs = 0;
      for (const r of active) stepMs += must(await r.decoder.step(M));
      const t1 = performance.now();
      const device = gpu.device;
      const e = device.createCommandEncoder({ label: "live-colour-view" });
      for (const r of active) r.ladder.run(e, { ...params, shift: r.shift });
      if (active.length === 3) present.drawColour(e, active[0]!.ladder.output, active[1]!.ladder.output, active[2]!.ladder.output, SIZE, SIZE);
      else present.draw(e, active[0]!.ladder.output, SIZE, SIZE);
      device.queue.submit([e.finish()]);
      await device.queue.onSubmittedWorkDone();
      const t2 = performance.now();
      return { stepMs, viewMs: t2 - t1, totalMs: t2 - t0 };
    };

    const runSweeps = async (active: readonly Rig[]) => {
      const sweeps: ColourSweep[] = [];
      const all: number[] = [];
      for (let s = 0; s < SWEEPS; s++) {
        const st: number[] = [];
        const vw: number[] = [];
        const tt: number[] = [];
        for (let i = 1; i <= SWEEP_STEPS; i++) {
          const lambda = 1 - Math.abs(1 - i / (SWEEP_STEPS / 2));
          const r = await update(active, lambda);
          st.push(r.stepMs);
          vw.push(r.viewMs);
          tt.push(r.totalMs);
        }
        sweeps.push({ stepMs: stats(st), viewMs: stats(vw), totalMs: stats(tt) });
        all.push(...tt);
      }
      return { sweeps, medianTotalMs: stats(sweeps.map((s) => s.totalMs.median)).median, worstTotalMs: Math.max(...all) };
    };

    const sweep = async (): Promise<ColourLiveReport> => {
      window.__liveColour = { ...window.__liveColour!, status: "sweeping" };
      const grey = await runSweeps([rigs[0]!]);
      const colour = await runSweeps(rigs);
      const report: ColourLiveReport = {
        photo: photoName,
        adapter: gpu.adapter.label,
        userAgent: navigator.userAgent,
        canvas: `${SIZE}x${SIZE}`,
        m: M,
        encode: encodeReport,
        grey,
        colour,
        colourToGreyRatio: colour.medianTotalMs / grey.medianTotalMs,
        frameBudgetMs: FRAME_BUDGET_MS,
        colourMeetsBudget: colour.medianTotalMs <= FRAME_BUDGET_MS,
      };
      note.textContent = JSON.stringify(report);
      window.__liveColour = { status: "done", report, sweep };
      return report;
    };

    window.__liveColour = { status: "ready", sweep };
    set(`Colour timing ready: ${photoName}, ${SIZE}x${SIZE}, m = ${M}. Call window.__liveColour.sweep().`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    window.__liveColour = { status: "error", error: msg };
    set(`Colour timing failed: ${msg}`);
  }
}
