// GPU colour oracle cases of /selftest (colour spec task 9; R5.4, R5.5; design "Testing Strategy").
//
// A 64x64 centre crop of a colour test image (test-images/colour/) becomes Y (64x64) and Cb, Cr
// (32x32) planes, each encoded once on the CPU with the default quadtree parameters.
//
//   colour-ladder-L0 .. L4  the GPU chroma ladder window (Cb and Cr, `shift = 1`) vs the core
//                           `ladderView` at shift 1, on the SAME decoder base image, over the
//                           views of the ladder cases (sizes that are not multiples of the 8 x 8
//                           workgroup, an overhanging window). Luma is covered by `ladder-L*`.
//   colour-present          the colour present pass (`fs_colour`) on known Y, Cb, Cr windows, read
//                           back from an offscreen canvas, vs `yccToRgb8` per pixel, within 1
//                           grey level (the canvas is 8-bit, the CPU reference rounds to nearest).
//   colour-live             LiveViewer in colour: three decoders, three ladders, one colour draw.
//                           The three displayed windows (zoom 1, whole image) vs `decodeReal` of
//                           each plane after the SAME number of iterations the viewer ran.
//   colour-live-dream       the same with dream lambda 0.8 on Y and (switch on) on chroma, which
//                           exercises the chroma s/o write path and the `chromaSettings` rule.
//
// "Waiting": the live cases need the author's decode.wgsl exactly like the other decode cases and
// report ok with `waiting: true` until it exists. Cases whose limits the device lacks are ok with
// a detail starting "SKIPPED" that names the limit.

import { chromaSettings, rgbaToPlanes, yccToRgb8, type ChromaSwitches, type ColourPlanes } from "../core/colour";
import { composeSO, DEFAULT_SETTINGS, domainMeans, type EffectSettings } from "../core/effects";
import type { Encoding } from "../core/encoder";
import { makePlane, type Plane } from "../core/image";
import { mulberry32 } from "../core/synthetic";
import { encodeQuadtree } from "../core/quadtree";
import { decodeReal, toRealTransforms, type RealTransform } from "../core/realdecode";
import { DECODE_TOL } from "../gpu/decodelayout";
import type { GpuSuccess } from "../gpu/device";
import { LiveViewer } from "../gpu/liveviewer";
import { Present } from "../gpu/present";
import type { CaseResult } from "./selftest";
import { WAITING_DETAIL, type DecodeShaderState } from "./selftest-decode";
import {
  base,
  compareViews,
  DECODE_ITERATIONS,
  diff,
  failedCase,
  makeDecoder,
  SKIPPED,
  skipFor,
  viewsForLevel,
  waitingCase,
  type Fixture,
} from "./selftest-ladder";

export const COLOUR_PHOTO = "dresden-zwinger";
export const COLOUR_SIZE = 64;
export const COLOUR_CASE_NAMES: readonly string[] = [
  "colour-ladder-L0", "colour-ladder-L1", "colour-ladder-L2", "colour-ladder-L3", "colour-ladder-L4",
  "colour-present", "colour-live", "colour-live-dream",
];
const LAMBDA = 0.8;

export type ColourLoader = (name: string, size: number) => Promise<ColourPlanes>;

/** Colour planes of the size x size centre crop of test-images/colour/<name>.png (no scaling). */
export async function loadColourPlanes(name: string, size: number): Promise<ColourPlanes> {
  if (!/^[a-z0-9-]+$/i.test(name)) throw new Error(`bad photo name ${name}`);
  const url = new URL(`../../test-images/colour/${name}.png`, import.meta.url);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`cannot load colour/${name}.png: HTTP ${resp.status}`);
  const bmp = await createImageBitmap(await resp.blob());
  if (bmp.width < size || bmp.height < size) throw new Error(`colour/${name}.png is ${bmp.width}x${bmp.height}, smaller than ${size}`);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no 2d canvas context");
  ctx.drawImage(bmp, Math.floor((bmp.width - size) / 2), Math.floor((bmp.height - size) / 2), size, size, 0, 0, size, size);
  return rgbaToPlanes(ctx.getImageData(0, 0, size, size).data, size, size);
}

interface ColourFixture {
  readonly planes: ColourPlanes;
  readonly enc: { readonly y: Encoding; readonly cb: Encoding; readonly cr: Encoding };
  readonly ts: { readonly y: RealTransform[]; readonly cb: RealTransform[]; readonly cr: RealTransform[] };
}

function fixtureOf(planes: ColourPlanes): ColourFixture {
  const enc = { y: encodeQuadtree(planes.y), cb: encodeQuadtree(planes.cb), cr: encodeQuadtree(planes.cr) };
  return { planes, enc, ts: { y: toRealTransforms(enc.y), cb: toRealTransforms(enc.cb), cr: toRealTransforms(enc.cr) } };
}

function chromaFixture(fx: ColourFixture, which: "cb" | "cr"): Fixture {
  const plane = fx.planes[which];
  return { photo: plane, ts: fx.ts[which], width: plane.width, height: plane.height };
}

/** Chroma ladder windows (shift 1) vs the core reference, for Cb and Cr, at level L. */
async function runChromaLadder(gpu: GpuSuccess, fx: ColourFixture, L: number, iterations: number): Promise<CaseResult> {
  const name = `colour-ladder-L${L}`;
  const luma = fx.planes.y;
  const views = viewsForLevel(luma.width, luma.height, L).map((v) => ({ ...v, shift: 1 as const }));
  const parts: string[] = [];
  let ok = true;
  let maxRatio = 0;
  let gpuMs = 0;
  for (const which of ["cb", "cr"] as const) {
    const cf = chromaFixture(fx, which);
    const skip = skipFor(cf, gpu, name, views);
    if (skip) return skip;
    const made = await makeDecoder(gpu, cf, iterations);
    if (!("decoder" in made)) return { ...made, name };
    try {
      const r = await compareViews(gpu, name, cf, made.decoder, cf.ts, views, `${which} ${cf.width}x${cf.height} plane, shift 1, base after ${iterations} it, ${views.length} views`);
      ok = ok && r.ok;
      maxRatio = Math.max(maxRatio, r.maxRatio ?? 0);
      gpuMs += r.gpuMs ?? 0;
      parts.push(`${which}: ${r.detail}`);
    } finally {
      made.decoder.destroy();
    }
  }
  return { ...base(name, ok, parts.join(" || ")), maxRatio, blocks: fx.ts.cb.length + fx.ts.cr.length, gpuMs };
}

/** The colour present pass on known windows, compared with `yccToRgb8` (R5.4). */
async function runPresent(gpu: GpuSuccess): Promise<CaseResult> {
  const name = "colour-present";
  const outW = 48;
  const outH = 32;
  const n = outW * outH;
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const context = canvas.getContext("webgpu") as GPUCanvasContext | null;
  if (!context) return base(name, false, "the canvas gave no WebGPU context");
  const made = await Present.create(gpu, context, navigator.gpu.getPreferredCanvasFormat(), { colour: true });
  if (!made.ok) return base(name, false, `${made.code}: ${made.message}`);
  const present = made.present;
  const device = gpu.device;
  const buffers: GPUBuffer[] = [];
  try {
    // Deterministic windows: random values plus the extreme corners (saturated, out of gamut after conversion).
    const rnd = mulberry32(2026);
    const planes = [0, 1, 2].map(() => Float32Array.from({ length: n }, () => Math.fround(rnd() * 255)));
    const corners: Array<[number, number, number]> = [[0, 0, 0], [255, 255, 255], [255, 0, 255], [0, 255, 0], [255, 255, 0], [0, 0, 255], [128, 128, 128], [76, 85, 255]];
    corners.forEach(([y, cb, cr], i) => { planes[0]![i] = y; planes[1]![i] = cb; planes[2]![i] = cr; });
    for (const p of planes) {
      const b = device.createBuffer({ label: "colour-present-in", size: n * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(b, 0, p as Float32Array<ArrayBuffer>);
      buffers.push(b);
    }
    const enc = device.createCommandEncoder({ label: "colour-present-selftest" });
    present.drawColour(enc, buffers[0]!, buffers[1]!, buffers[2]!, outW, outH);
    device.queue.submit([enc.finish()]);
    // Read the canvas in the same task as the submit: the presented texture is only guaranteed until then.
    const readCanvas = document.createElement("canvas");
    readCanvas.width = outW;
    readCanvas.height = outH;
    const ctx2d = readCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx2d) return base(name, false, "no 2d canvas context for the readback");
    ctx2d.drawImage(canvas, 0, 0);
    const got = ctx2d.getImageData(0, 0, outW, outH).data;
    let max = 0;
    let sum = 0;
    let worstAt = 0;
    for (let i = 0; i < n; i++) {
      const [r, g, b] = yccToRgb8(planes[0]![i]!, planes[1]![i]!, planes[2]![i]!);
      for (const [c, want] of [[0, r], [1, g], [2, b]] as const) {
        const d = Math.abs(got[4 * i + c]! - want);
        sum += d;
        if (d > max) { max = d; worstAt = i; }
      }
    }
    const ok = max <= 1;
    return {
      ...base(name, ok, `${ok ? "" : "FAIL (tol 1): "}${outW}x${outH} window, ${corners.length} corner values, max difference ${max} grey level(s) at pixel ${worstAt}, mean ${(sum / (3 * n)).toExponential(2)}`),
      maxRatio: max / 1,
      blocks: n,
    };
  } finally {
    for (const b of buffers) b.destroy();
    present.destroy();
  }
}

/** pixel-repeat a half-size plane to full size, as the shift-1 ladder window does at level 0, zoom 1. */
function repeat2x(p: Plane): Plane {
  const w = p.width * 2;
  const h = p.height * 2;
  const data = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = p.data[(y >> 1) * p.width + (x >> 1)]!;
  return makePlane(w, h, data);
}

/** LiveViewer colour frames vs `decodeReal` per plane after the same number of iterations. */
async function runLive(
  gpu: GpuSuccess,
  fx: ColourFixture,
  name: string,
  settings: EffectSettings,
  switches: ChromaSwitches,
): Promise<CaseResult> {
  const { planes } = fx;
  const canvas = document.createElement("canvas");
  canvas.width = planes.y.width;
  canvas.height = planes.y.height;
  const made = await LiveViewer.create(gpu, {
    encoding: fx.enc.y,
    photo: planes.y,
    canvas,
    colour: { cb: { encoding: fx.enc.cb, plane: planes.cb }, cr: { encoding: fx.enc.cr, plane: planes.cr }, switches },
  });
  if (!made.ok) {
    if (made.code === "limit-insufficient") return base(name, true, `${SKIPPED} by limits: ${made.message}`);
    return base(name, false, `${made.code}: ${made.message}`);
  }
  const viewer = made.viewer;
  try {
    viewer.setSettings(settings);
    let iterations = 0;
    let now = 1000;
    let idle = 0;
    for (let i = 0; i < 80 && idle < 2; i++) {
      const r = await viewer.frame((now += 16));
      if (r.failure) return base(name, false, `${r.failure.code}: ${r.failure.message}`);
      if (r.worked) { iterations += r.iterations; idle = 0; } else idle++;
    }
    const shown = await viewer.readDisplayedColour();
    if (!shown.ok) return base(name, false, `${shown.code}: ${shown.message}`);

    // Reference: the same effect settings per plane (chroma filtered by the switches), composed on the CPU.
    const flagsSettings = [settings, chromaSettings(settings, switches), chromaSettings(settings, switches)];
    const refs = (["y", "cb", "cr"] as const).map((k, i) => {
      const ts = fx.ts[k];
      const so = composeSO(ts, domainMeans(ts, planes[k]), flagsSettings[i]!, 0, fx.enc[k].params.quant.sMax);
      const composed = ts.map((t, j) => ({ ...t, s: so[2 * j]!, o: so[2 * j + 1]! }));
      return decodeReal(planes[k].width, planes[k].height, composed, planes[k], 1, iterations);
    });
    const want = [refs[0]!, repeat2x(refs[1]!), repeat2x(refs[2]!)];
    const got = [shown.value.y, shown.value.cb, shown.value.cr];
    const parts: string[] = [];
    let max = 0;
    (["Y", "Cb", "Cr"] as const).forEach((label, i) => {
      const d = diff(got[i]!, want[i]!);
      max = Math.max(max, d.max);
      parts.push(`${label} ${d.max.toExponential(2)}`);
    });
    const ok = max <= DECODE_TOL;
    return {
      ...base(name, ok, `${ok ? "" : `FAIL (tol ${DECODE_TOL}): `}${COLOUR_PHOTO} ${planes.y.width}x${planes.y.height} colour, ${iterations} iterations per plane, lambda ${settings.lambda}, chroma switches ${JSON.stringify(switches)}; max difference ${parts.join(", ")}`),
      maxRatio: max / DECODE_TOL,
      blocks: fx.ts.y.length + fx.ts.cb.length + fx.ts.cr.length,
    };
  } finally {
    viewer.destroy();
  }
}

/**
 * Run (or mark waiting) every colour case. `onCase` is called after each result so the page can
 * render progressively.
 */
export async function runColourCases(
  gpu: GpuSuccess,
  loadColour: ColourLoader,
  decodeShader: DecodeShaderState,
  onCase: (result: CaseResult, name: string) => void,
): Promise<void> {
  let fx: ColourFixture;
  try {
    fx = fixtureOf(await loadColour(COLOUR_PHOTO, COLOUR_SIZE));
  } catch (e) {
    for (const n of COLOUR_CASE_NAMES) onCase(failedCase(n, e), n);
    return;
  }
  const iterations = decodeShader === "implemented" ? DECODE_ITERATIONS : 0;
  const dreamSwitches: ChromaSwitches = { dream: true, abstraction: false, negative: false, kaleidoscope: true, shimmer: false };
  const cases: Array<[string, boolean, () => Promise<CaseResult>]> = [
    ...[0, 1, 2, 3, 4].map((L): [string, boolean, () => Promise<CaseResult>] => [`colour-ladder-L${L}`, false, () => runChromaLadder(gpu, fx, L, iterations)]),
    ["colour-present", false, () => runPresent(gpu)],
    ["colour-live", true, () => runLive(gpu, fx, "colour-live", DEFAULT_SETTINGS, dreamSwitches)],
    ["colour-live-dream", true, () => runLive(gpu, fx, "colour-live-dream", { ...DEFAULT_SETTINGS, lambda: LAMBDA }, dreamSwitches)],
  ];
  for (const [name, needsDecode, run] of cases) {
    onCase(
      needsDecode && decodeShader !== "implemented" ? waitingCase(name, WAITING_DETAIL) : await run().catch((e) => failedCase(name, e)),
      name,
    );
  }
}
