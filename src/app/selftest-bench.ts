// Dev-only adaptive-blocks measurement (adaptive-blocks task 12, R14).
// Open /selftest?bench=<photo>&size=256 (photo name from test-images/, or
// @tiled-8 / @constant / @gradient for a synthetic image). Optional:
//   &cpu=1  also time the CPU quadtree encode (256x256 only; slow)
//   &cpu=2  also time the CPU overlapped encode (minutes)
//   &live=0 skip the 100-update lambda sweep
// Not part of `pnpm test:gpu`. Result: window.__selftest.bench and the page text.
//
// Per photo (greyscale centre crop, size x size):
//   zoom 1: encode, decode 12 iterations from mid-grey, PSNR vs the crop.
//   zoom 2 (D14): box-downsample the crop to size/2, encode, decode at zoom 2,
//           PSNR vs the crop (the original). Zoom 2 invents detail; bicubic may
//           score higher (not measured on this page; see studies/results/adaptive.csv).
// Variants: fixed 8x8, adaptive (default dispatch plan), adaptive one-submit
// (workBudget Infinity, R11.6), adaptive + overlap (four grids, GPU encode and
// GPU blend). Then the live sweep on the overlapped decoder at zoom 1 with the
// gpu-decoder smoke-check method (selftest-live.ts): 100 updates, lambda
// 0 -> 1 -> 0, throwaway dream mapping, m = 8.

import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import type { Encoding } from "../core/encoder";
import { DEFAULT_QUANT } from "../core/fit";
import { downsample2x, makePlane, type Plane } from "../core/image";
import { psnr } from "../core/metrics";
import { OVERLAP_SHIFTS, encodeOverlapped, overlapPad, shiftedPlane, type OverlappedEncoding } from "../core/overlap";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree } from "../core/quadtree";
import { toRealTransforms, type RealTransform } from "../core/realdecode";
import { encodeAuto, type AutoEncodeResult } from "../gpu/auto";
import { createGpuDecoder } from "../gpu/decoder";
import { packSO } from "../gpu/decodelayout";
import type { GpuSuccess } from "../gpu/device";
import { OverlapDecoder } from "../gpu/overlapdecoder";
import type { EncodeGpuOptions } from "../gpu/encoder";
import { generateImage, type CaseKind } from "./selftest-cases";

export const BENCH_ITERS = 12;
export const BENCH_M = 8;
const SWEEP_STEPS = 100;
const SYNTHETIC: readonly string[] = ["tiled-8", "constant", "gradient"];

export interface LevelRow {
  readonly size: number;
  readonly ranges: number;
  readonly unresolved: number;
  readonly dispatches: number;
  readonly deviceMs: number;
  readonly hostMs: number;
}

export interface EncodeRow {
  readonly backend: string;
  readonly fallback: string | null;
  readonly encodeMs: number | null;
  readonly unresolved: number;
  readonly dispatches: number;
  readonly deviceMs: number;
  readonly hostMs: number;
  readonly levels: readonly LevelRow[];
  /** Leaves per block size, e.g. "16:100 8:200 4:50" (overlapped: summed over the four grids). */
  readonly leaves: string;
}

export interface VariantRow {
  readonly variant: string;
  readonly zoom: number;
  /** Encoded image size (zoom 2 encodes the downsampled crop). */
  readonly encodedSize: number;
  readonly encode: EncodeRow;
  readonly canvas: string;
  readonly psnr: number | null;
  /** First step(12) from mid-grey, ms (includes first-use costs). */
  readonly firstStepMs: number | null;
  /** A second step(12) on the warm decoder, ms. */
  readonly warmStepMs: number | null;
  readonly readbackMs: number | null;
  readonly error?: string;
}

export interface Stats {
  readonly median: number;
  readonly worst: number;
}

export interface LiveRow {
  readonly updates: number;
  readonly m: number;
  readonly iterationsBefore: number;
  readonly stepMs: Stats;
  readonly readbackDrawMs: Stats;
  readonly inputToDrawMs: Stats;
  readonly medianUpdatesPerSecond: number;
}

export interface BenchReport {
  readonly image: string;
  readonly imageType: string;
  readonly size: number;
  readonly adapter: string;
  readonly userAgent: string;
  readonly iterations: number;
  readonly variants: VariantRow[];
  readonly live: LiveRow | { readonly error: string } | null;
  readonly cpu: { readonly quadtreeMs: number | null; readonly overlappedMs: number | null } | null;
}

declare global {
  interface Window {
    __bench?: { status: "running" | "done" | "error"; report?: BenchReport; error?: string };
  }
}

function stats(xs: number[]): Stats {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return { median: s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2, worst: s[s.length - 1]! };
}

function leafCounts(encs: readonly Encoding[]): string {
  const counts = new Map<number, number>();
  for (const e of encs) for (const t of e.transforms[0]!) counts.set(t.size, (counts.get(t.size) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[0] - a[0]).map(([s, n]) => `${s}:${n}`).join(" ");
}

function encodeRow(r: AutoEncodeResult, encs: readonly Encoding[]): EncodeRow {
  return {
    backend: r.backend,
    fallback: r.fallback ? `${r.fallback.code}: ${r.fallback.message}` : null,
    encodeMs: r.timings.gpuMs ?? r.timings.cpuMs,
    unresolved: r.gpuDetail?.unresolvedBlocks ?? 0,
    dispatches: r.gpuDetail?.dispatches ?? 0,
    deviceMs: r.gpuDetail?.deviceMs ?? 0,
    hostMs: r.gpuDetail?.hostMs ?? 0,
    levels: (r.levels ?? []).map((l) => ({ size: l.size, ranges: l.ranges, unresolved: l.unresolved, dispatches: l.dispatches, deviceMs: l.deviceMs, hostMs: l.hostMs })),
    leaves: leafCounts(encs),
  };
}

function flat(w: number, h: number, v: number): Plane {
  return makePlane(w, h, new Float32Array(w * h).fill(v));
}

async function encodeOverlappedGpu(
  gpu: GpuSuccess,
  photo: Plane,
  options: EncodeGpuOptions,
): Promise<{ enc: OverlappedEncoding; row: EncodeRow }> {
  const pad = overlapPad(DEFAULT_QUADTREE_PARAMS);
  const t0 = performance.now();
  const results: AutoEncodeResult[] = [];
  for (const s of OVERLAP_SHIFTS) {
    results.push(await encodeAuto(shiftedPlane(photo, s, pad), DEFAULT_ENCODE_PARAMS, { gpu, adaptive: true, encodeOptions: options }));
  }
  const wall = performance.now() - t0;
  const enc: OverlappedEncoding = { width: photo.width, height: photo.height, pad, shifts: OVERLAP_SHIFTS, grids: results.map((r) => r.encoding) };
  const sum = (f: (r: AutoEncodeResult) => number): number => results.reduce((a, r) => a + f(r), 0);
  const levels: LevelRow[] = [];
  for (const r of results) {
    (r.levels ?? []).forEach((l, i) => {
      const prev = levels[i];
      levels[i] = prev
        ? { size: l.size, ranges: prev.ranges + l.ranges, unresolved: prev.unresolved + l.unresolved, dispatches: prev.dispatches + l.dispatches, deviceMs: prev.deviceMs + l.deviceMs, hostMs: prev.hostMs + l.hostMs }
        : { size: l.size, ranges: l.ranges, unresolved: l.unresolved, dispatches: l.dispatches, deviceMs: l.deviceMs, hostMs: l.hostMs };
    });
  }
  const fb = results.find((r) => r.fallback)?.fallback;
  return {
    enc,
    row: {
      backend: results.every((r) => r.backend === "gpu") ? "gpu" : "cpu",
      fallback: fb ? `${fb.code}: ${fb.message}` : null,
      encodeMs: wall,
      unresolved: sum((r) => r.gpuDetail?.unresolvedBlocks ?? 0),
      dispatches: sum((r) => r.gpuDetail?.dispatches ?? 0),
      deviceMs: sum((r) => r.gpuDetail?.deviceMs ?? 0),
      hostMs: sum((r) => r.gpuDetail?.hostMs ?? 0),
      levels,
      leaves: leafCounts(enc.grids),
    },
  };
}

async function decodeSingle(gpu: GpuSuccess, enc: Encoding, zoom: number, reference: Plane): Promise<Pick<VariantRow, "canvas" | "psnr" | "firstStepMs" | "warmStepMs" | "readbackMs">> {
  const created = await createGpuDecoder(gpu, { width: enc.width, height: enc.height, transforms: toRealTransforms(enc), zoom, start: flat(enc.width, enc.height, 128) });
  if (!created.ok) throw new Error(`[${created.code}] ${created.message}`);
  const d = created.decoder;
  try {
    const s1 = await d.step(BENCH_ITERS);
    if (!s1.ok) throw new Error(`[${s1.code}] ${s1.message}`);
    const t0 = performance.now();
    const rb = await d.readback();
    const readbackMs = performance.now() - t0;
    if (!rb.ok) throw new Error(`[${rb.code}] ${rb.message}`);
    const s2 = await d.step(BENCH_ITERS);
    if (!s2.ok) throw new Error(`[${s2.code}] ${s2.message}`);
    return { canvas: `${d.canvasWidth}x${d.canvasHeight}`, psnr: psnr(reference.data, rb.value.data), firstStepMs: s1.value, warmStepMs: s2.value, readbackMs };
  } finally {
    d.destroy();
  }
}

async function decodeOverlap(gpu: GpuSuccess, enc: OverlappedEncoding, zoom: number, reference: Plane): Promise<Pick<VariantRow, "canvas" | "psnr" | "firstStepMs" | "warmStepMs" | "readbackMs">> {
  const created = await OverlapDecoder.create(gpu, enc, zoom);
  if (!created.ok) throw new Error(`[${created.code}] ${created.message}`);
  const d = created.decoder;
  try {
    const s1 = await d.step(BENCH_ITERS);
    if (!s1.ok) throw new Error(`[${s1.code}] ${s1.message}`);
    const t0 = performance.now();
    const rb = await d.readback();
    const readbackMs = performance.now() - t0;
    if (!rb.ok) throw new Error(`[${rb.code}] ${rb.message}`);
    const s2 = await d.step(BENCH_ITERS);
    if (!s2.ok) throw new Error(`[${s2.code}] ${s2.message}`);
    return { canvas: `${d.outputWidth}x${d.outputHeight}`, psnr: psnr(reference.data, rb.value.data), firstStepMs: s1.value, warmStepMs: s2.value, readbackMs };
  } finally {
    d.destroy();
  }
}

/** Mean of the (2*size)^2 domain block in the source plane. */
function domainMean(src: Plane, t: RealTransform): number {
  const n = 2 * t.size;
  let sum = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) sum += src.data[(t.dy + y) * src.width + t.dx + x]!;
  return sum / (n * n);
}

/** Throwaway dream mapping, as in selftest-live.ts (replaced by the `effects` spec). */
function dreamSO(ts: readonly RealTransform[], means: Float32Array, lambda: number): Float32Array {
  const sMax = DEFAULT_QUANT.sMax;
  return packSO(
    ts.map((t, i) => {
      const s2 = t.s + lambda * (Math.sign(t.s) * sMax - t.s);
      return { s: s2, o: t.o + (t.s - s2) * means[i]! };
    }),
  );
}

async function liveSweep(gpu: GpuSuccess, photo: Plane, enc: OverlappedEncoding, canvas: HTMLCanvasElement): Promise<LiveRow> {
  const created = await OverlapDecoder.create(gpu, enc, 1);
  if (!created.ok) throw new Error(`[${created.code}] ${created.message}`);
  const d = created.decoder;
  try {
    const grids = enc.grids.map((g, i) => {
      const ts = toRealTransforms(g);
      const src = shiftedPlane(photo, enc.shifts[i]!, enc.pad);
      return { ts, means: Float32Array.from(ts, (t) => domainMean(src, t)) };
    });
    const conv = await d.step(200); // start the sweep from the converged lambda = 0 image
    if (!conv.ok) throw new Error(`[${conv.code}] ${conv.message}`);
    canvas.width = d.outputWidth;
    canvas.height = d.outputHeight;
    const g2d = canvas.getContext("2d");
    if (!g2d) throw new Error("no 2d canvas context");
    const stepMs: number[] = [];
    const rdMs: number[] = [];
    const totMs: number[] = [];
    for (let i = 1; i <= SWEEP_STEPS; i++) {
      const lambda = 1 - Math.abs(1 - i / (SWEEP_STEPS / 2));
      const t0 = performance.now();
      d.updateSO(grids.map((g) => dreamSO(g.ts, g.means, lambda)));
      const st = await d.step(BENCH_M);
      if (!st.ok) throw new Error(`[${st.code}] ${st.message}`);
      const t1 = performance.now();
      const rb = await d.readback();
      if (!rb.ok) throw new Error(`[${rb.code}] ${rb.message}`);
      const img = g2d.createImageData(rb.value.width, rb.value.height);
      for (let k = 0; k < rb.value.data.length; k++) {
        const v = rb.value.data[k]!;
        img.data[4 * k] = img.data[4 * k + 1] = img.data[4 * k + 2] = v;
        img.data[4 * k + 3] = 255;
      }
      g2d.putImageData(img, 0, 0);
      const t2 = performance.now();
      stepMs.push(st.value);
      rdMs.push(t2 - t1);
      totMs.push(t2 - t0);
    }
    const tot = stats(totMs);
    return {
      updates: SWEEP_STEPS,
      m: BENCH_M,
      iterationsBefore: 200,
      stepMs: stats(stepMs),
      readbackDrawMs: stats(rdMs),
      inputToDrawMs: tot,
      medianUpdatesPerSecond: 1000 / tot.median,
    };
  } finally {
    d.destroy();
  }
}

export async function runBench(
  gpu: GpuSuccess,
  query: URLSearchParams,
  loadPlane: (name: string, size: number) => Promise<Plane>,
): Promise<BenchReport> {
  const status = document.getElementById("status");
  const set = (s: string): void => {
    if (status) status.textContent = s;
  };
  window.__bench = { status: "running" };
  try {
    const name = query.get("bench") ?? "";
    const size = Number(query.get("size") ?? "256");
    if (!Number.isInteger(size) || size % 32 !== 0 || size < 64) throw new Error(`size must be a multiple of 32 and at least 64, got ${size}`);
    const synthetic = name.startsWith("@");
    let photo: Plane;
    if (synthetic) {
      if (!SYNTHETIC.includes(name.slice(1))) throw new Error(`unknown synthetic image ${name}`);
      photo = generateImage(name.slice(1) as CaseKind, size, size, 4242);
    } else {
      photo = await loadPlane(name, size);
    }
    const small = downsample2x(photo);
    const variants: VariantRow[] = [];
    const run = async (variant: string, zoom: number, src: Plane, ref: Plane, kind: "fixed" | "adaptive" | "adaptive-one-submit" | "overlap"): Promise<OverlappedEncoding | null> => {
      set(`Bench ${name} ${size}: ${variant} zoom ${zoom}…`);
      const empty = { canvas: "", psnr: null, firstStepMs: null, warmStepMs: null, readbackMs: null } as const;
      let encRow: EncodeRow | null = null;
      try {
        if (kind === "overlap") {
          const { enc, row } = await encodeOverlappedGpu(gpu, src, {});
          encRow = row;
          const dec = await decodeOverlap(gpu, enc, zoom, ref);
          variants.push({ variant, zoom, encodedSize: src.width, encode: row, ...dec });
          return enc;
        }
        const options: EncodeGpuOptions = kind === "adaptive-one-submit" ? { workBudget: Infinity } : {};
        const r = await encodeAuto(src, DEFAULT_ENCODE_PARAMS, { gpu, adaptive: kind !== "fixed", encodeOptions: options });
        encRow = encodeRow(r, [r.encoding]);
        const dec = await decodeSingle(gpu, r.encoding, zoom, ref);
        variants.push({ variant, zoom, encodedSize: src.width, encode: encRow, ...dec });
      } catch (e) {
        variants.push({
          variant, zoom, encodedSize: src.width,
          encode: encRow ?? { backend: "", fallback: null, encodeMs: null, unresolved: 0, dispatches: 0, deviceMs: 0, hostMs: 0, levels: [], leaves: "" },
          ...empty, error: e instanceof Error ? e.message : String(e),
        });
      }
      return null;
    };
    // Warm-up encode so shader compilation is not billed to the first row.
    const warm = makePlane(64, 64, photo.data.slice(0, 64 * 64));
    await encodeAuto(warm, DEFAULT_ENCODE_PARAMS, { gpu, adaptive: true });
    await encodeAuto(warm, DEFAULT_ENCODE_PARAMS, { gpu });
    let ov1: OverlappedEncoding | null = null;
    for (const [zoom, src] of [[1, photo], [2, small]] as const) {
      await run("fixed-8x8", zoom, src, photo, "fixed");
      await run("adaptive", zoom, src, photo, "adaptive");
      await run("adaptive-one-submit", zoom, src, photo, "adaptive-one-submit");
      const o = await run("adaptive+overlap", zoom, src, photo, "overlap");
      if (zoom === 1) ov1 = o;
    }

    let live: BenchReport["live"] = null;
    if (query.get("live") !== "0") {
      set(`Bench ${name} ${size}: live sweep…`);
      const main = document.querySelector("main") ?? document.body;
      const canvas = document.createElement("canvas");
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", `${name}, overlapped decode during the bench sweep`);
      main.append(canvas);
      try {
        if (!ov1) throw new Error("no overlapped encoding at zoom 1 (see the variant error)");
        live = await liveSweep(gpu, photo, ov1, canvas);
      } catch (e) {
        live = { error: e instanceof Error ? e.message : String(e) };
      }
    }

    let cpu: BenchReport["cpu"] = null;
    const cpuMode = query.get("cpu");
    if (cpuMode) {
      set(`Bench ${name} ${size}: CPU encode (slow)…`);
      await new Promise((r) => setTimeout(r, 50)); // let the status text paint
      const t0 = performance.now();
      encodeQuadtree(photo, DEFAULT_QUADTREE_PARAMS);
      const quadtreeMs = performance.now() - t0;
      let overlappedMs: number | null = null;
      if (cpuMode === "2") {
        const t1 = performance.now();
        encodeOverlapped(photo);
        overlappedMs = performance.now() - t1;
      }
      cpu = { quadtreeMs, overlappedMs };
    }

    const report: BenchReport = {
      image: name,
      imageType: synthetic ? "synthetic" : "photo centre crop, BT.601 luma",
      size,
      adapter: gpu.adapter.label,
      userAgent: navigator.userAgent,
      iterations: BENCH_ITERS,
      variants,
      live,
      cpu,
    };
    const pre = document.createElement("pre");
    pre.setAttribute("data-testid", "bench-report");
    pre.textContent = JSON.stringify(report, null, 1);
    (document.querySelector("main") ?? document.body).append(pre);
    window.__bench = { status: "done", report };
    if (window.__selftest) window.__selftest.bench = report;
    set(`Bench done: ${name} ${size}.`);
    return report;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    window.__bench = { status: "error", error: msg };
    set(`Bench failed: ${msg}`);
    throw e;
  }
}
