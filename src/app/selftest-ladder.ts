// GPU ladder oracle cases of /selftest (effects spec, task 10.1; R5.7, R10.4 to R10.7).
//
// A 64x64 centre crop of a real photo is encoded once on the CPU with the default
// quadtree parameters. Ladder cases compare the GPU `LadderView` with the core
// `ladderView` on the SAME base image (the decoder's current image, read back), so a
// difference can only come from the ladder pass:
//
//   ladder-L0 .. ladder-L4  several view origins and output sizes per level (the
//                           sizes are not multiples of the workgroup edge 8).
//   ladder-so-dream         real-valued dream s/o (lambda 0.8 through `composeSO`),
//                           written with `updateSO` (R10.5: no ladder-specific update).
//   ladder-iso-e4, ladder-iso-rot1  composed isometries (extra e = 4 and e = 1)
//                           written with `updateTransforms`, then a ladder pass.
//   decode-iso-e4, decode-iso-rot1  the unchanged decode shader on composed isos vs
//                           `decodeReal` of the same transforms (R5.7).
//
// "Waiting": the ladder cases report ok with `waiting: true` until ladder.wgsl produces
// output (probed with a flat image, like `probeDecodeShader`). The decode-iso cases wait
// for the author's decode.wgsl exactly as the other decode cases. Without a decode
// shader the ladder cases use the unstepped start image as the base (0 iterations).
// Cases whose limits the device lacks are ok with a detail starting "SKIPPED" that names
// the limit.

import { DEFAULT_QUANT } from "../core/fit";
import { composeIsos, composeSO, DEFAULT_SETTINGS, domainMeans } from "../core/effects";
import type { Isometry } from "../core/isometry";
import { makePlane, type Plane } from "../core/image";
import { ladderView, type LadderViewParams } from "../core/ladder";
import { encodeQuadtree } from "../core/quadtree";
import { decodeReal, toRealTransforms, type RealTransform } from "../core/realdecode";
import { clampView, scaleLevelFor, toZ64, viewOrigin, type View } from "../core/viewport";
import { checkLimits } from "../gpu/buffers";
import { createGpuDecoder, type GpuDecoder } from "../gpu/decoder";
import { DECODE_TOL } from "../gpu/decodelayout";
import type { GpuSuccess } from "../gpu/device";
import { LadderView } from "../gpu/ladder";
import { requiredLadderLimits } from "../gpu/ladderlayout";
import type { CaseResult } from "./selftest";
import { WAITING_DETAIL, type DecodeShaderState } from "./selftest-decode";
import type { PhotoLoader } from "./selftest-quadtree";

export const LADDER_PHOTO = "dresden-zwinger";
export const LADDER_SIZE = 64;
export const LADDER_WAITING_DETAIL = "waiting for ladder.wgsl (no output yet)";
export type LadderShaderState = "implemented" | "waiting";

export const SKIPPED = "SKIPPED";
export const DECODE_ITERATIONS = 4;
const LAMBDA = 0.8;
/** Output sizes that are not multiples of the 8 x 8 workgroup (partial workgroups, bounds check). */
const SIZES: ReadonlyArray<readonly [number, number]> = [[48, 32], [37, 21]];

export const LADDER_CASE_NAMES: readonly string[] = [
  "ladder-L0", "ladder-L1", "ladder-L2", "ladder-L3", "ladder-L4",
  "ladder-so-dream", "ladder-iso-e4", "ladder-iso-rot1", "decode-iso-e4", "decode-iso-rot1",
];

export function base(name: string, ok: boolean, detail: string): CaseResult {
  return {
    name, ok, detail, maxRatio: null, blocks: null, absAllowanceBlocks: null, differingBlocks: null,
    unresolvedBlocks: null, gpuMs: null, hostMs: null, cpuMs: null, backend: "gpu", waiting: false,
  };
}

export function waitingCase(name: string, detail: string): CaseResult {
  return { ...base(name, true, detail), waiting: true };
}

export function failedCase(name: string, e: unknown): CaseResult {
  return base(name, false, `error: ${e instanceof Error ? e.message : String(e)}`);
}

export function diff(a: Plane, b: Plane): { max: number; mean: number } {
  if (a.data.length !== b.data.length) return { max: Infinity, mean: Infinity };
  let max = 0;
  let sum = 0;
  for (let i = 0; i < a.data.length; i++) {
    let d = Math.abs(a.data[i]! - b.data[i]!);
    if (Number.isNaN(d)) d = Infinity;
    if (d > max) max = d;
    sum += d;
  }
  return { max, mean: sum / a.data.length };
}

/** View parameters for level L: output size and a view centre; zoom is 2^L or between 2^(L-1) and 2^L. */
export function ladderParamsFor(
  width: number, height: number, L: number, zoom: number, centre: readonly [number, number], out: readonly [number, number],
): LadderViewParams {
  const [outW, outH] = out;
  const view: View = clampView({ zoom, cx: centre[0], cy: centre[1] }, width, height, outW, outH);
  const level = scaleLevelFor(view.zoom);
  if (level !== L) throw new Error(`view zoom ${view.zoom} has level ${level}, expected ${L}`);
  const { ox, oy } = viewOrigin(view, 2 ** L, outW, outH);
  return { L, ox, oy, outW, outH, z64: toZ64(view.zoom) };
}

/** All (zoom, centre, size) views of one level: centred, off-centre near a corner, and a non-power zoom. */
export function viewsForLevel(width: number, height: number, L: number): LadderViewParams[] {
  const zooms = L === 0 ? [1] : [2 ** L, 1.5 * 2 ** (L - 1)];
  const centres: Array<readonly [number, number]> = [[width / 2, height / 2], [width * 0.2, height * 0.8]];
  const out: LadderViewParams[] = [];
  zooms.forEach((z, i) => {
    SIZES.forEach((size, j) => {
      out.push(ladderParamsFor(width, height, L, z, centres[(i + j) % 2]!, size));
    });
  });
  // A window overhanging the bottom-right canvas edge by 8 pixels: covers the shared
  // clamp-to-edge contract (core ladderView and ladder.wgsl) at every level.
  const K = 2 ** L;
  out.push({ L, ox: width * K - 8, oy: height * K - 8, outW: 16, outH: 16, z64: 64 * K });
  return out;
}

export interface Fixture {
  readonly photo: Plane;
  readonly ts: readonly RealTransform[];
  readonly width: number;
  readonly height: number;
}

function withIsos(ts: readonly RealTransform[], isos: Uint8Array): RealTransform[] {
  return ts.map((t, i) => ({ ...t, iso: isos[i]! as Isometry }));
}

function withSO(ts: readonly RealTransform[], so: Float32Array): RealTransform[] {
  return ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]! }));
}

export function skipFor(fx: Fixture, gpu: GpuSuccess, name: string, p: ReadonlyArray<LadderViewParams>): CaseResult | null {
  const outW = Math.max(...p.map((v) => v.outW));
  const outH = Math.max(...p.map((v) => v.outH));
  const short = checkLimits(requiredLadderLimits(fx.width, fx.height, fx.ts.length, outW, outH), gpu.limits);
  if (short.length === 0) return null;
  return base(name, true, `${SKIPPED} by limits: ${short.map((s) => `${s.limit} required ${s.required}, actual ${s.actual}`).join("; ")}`);
}

export async function makeDecoder(gpu: GpuSuccess, fx: Fixture, iterations: number): Promise<{ decoder: GpuDecoder } | CaseResult> {
  const created = await createGpuDecoder(gpu, { width: fx.width, height: fx.height, transforms: fx.ts, zoom: 1, start: fx.photo });
  if (!created.ok) return base("ladder", false, `${created.code}: ${created.message}`);
  if (iterations > 0) {
    const s = await created.decoder.step(iterations);
    if (!s.ok) { created.decoder.destroy(); return base("ladder", false, `${s.code}: ${s.message}`); }
  }
  return { decoder: created.decoder };
}

/** Compare GPU ladder passes against the core reference for every view in `views`, with the transforms `cpuTs`. */
export async function compareViews(
  gpu: GpuSuccess,
  name: string,
  fx: Fixture,
  decoder: GpuDecoder,
  cpuTs: readonly RealTransform[],
  views: readonly LadderViewParams[],
  note: string,
): Promise<CaseResult> {
  const lc = await LadderView.create(gpu, decoder, fx.ts);
  if (!lc.ok) return base(name, false, `${lc.code}: ${lc.message}`);
  const ladder = lc.ladder;
  try {
    const baseRead = await decoder.readback();
    if (!baseRead.ok) return base(name, false, `${baseRead.code}: ${baseRead.message}`);
    let max = 0;
    let gpuMs = 0;
    let cpuMs = 0;
    const parts: string[] = [];
    for (const v of views) {
      const r = await ladder.resize(v.outW, v.outH);
      if (!r.ok) return base(name, false, `${r.code}: ${r.message}`);
      const t0 = performance.now();
      const enc = gpu.device.createCommandEncoder({ label: `ladder-selftest-${name}` });
      ladder.run(enc, v);
      gpu.device.queue.submit([enc.finish()]);
      await gpu.device.queue.onSubmittedWorkDone();
      gpuMs += performance.now() - t0;
      const got = await ladder.readback();
      if (!got.ok) return base(name, false, `${got.code}: ${got.message}`);
      const c0 = performance.now();
      const want = ladderView(baseRead.value, cpuTs, fx.width, fx.height, v);
      cpuMs += performance.now() - c0;
      const df = diff(got.value, want);
      max = Math.max(max, df.max);
      parts.push(`L${v.L} ${v.outW}x${v.outH} o(${v.ox},${v.oy}) z64 ${v.z64}: ${df.max.toExponential(2)}`);
    }
    const ok = max <= DECODE_TOL;
    return {
      ...base(name, ok, `${ok ? "" : `FAIL (tol ${DECODE_TOL}): `}${note}; ${parts.join(" | ")}; max ${max.toExponential(2)}`),
      maxRatio: max / DECODE_TOL,
      blocks: fx.ts.length,
      gpuMs,
      cpuMs,
    };
  } finally {
    ladder.destroy();
  }
}

async function runLevel(gpu: GpuSuccess, fx: Fixture, L: number, iterations: number): Promise<CaseResult> {
  const name = `ladder-L${L}`;
  const views = viewsForLevel(fx.width, fx.height, L);
  const skip = skipFor(fx, gpu, name, views);
  if (skip) return skip;
  const made = await makeDecoder(gpu, fx, iterations);
  if (!("decoder" in made)) return { ...made, name };
  try {
    return await compareViews(gpu, name, fx, made.decoder, fx.ts, views, `${LADDER_PHOTO} ${fx.width}x${fx.height}, base after ${iterations} it, ${views.length} views`);
  } finally {
    made.decoder.destroy();
  }
}

async function runDream(gpu: GpuSuccess, fx: Fixture, iterations: number): Promise<CaseResult> {
  const name = "ladder-so-dream";
  const views = viewsForLevel(fx.width, fx.height, 3).slice(0, 2);
  const skip = skipFor(fx, gpu, name, views);
  if (skip) return skip;
  const made = await makeDecoder(gpu, fx, iterations);
  if (!("decoder" in made)) return { ...made, name };
  try {
    const so = composeSO(fx.ts, domainMeans(fx.ts, fx.photo), { ...DEFAULT_SETTINGS, lambda: LAMBDA }, 0, DEFAULT_QUANT.sMax);
    made.decoder.updateSO(so);
    return await compareViews(gpu, name, fx, made.decoder, withSO(fx.ts, so), views, `dream lambda ${LAMBDA} via composeSO, updateSO only`);
  } finally {
    made.decoder.destroy();
  }
}

async function runIsoLadder(gpu: GpuSuccess, fx: Fixture, name: string, e: Isometry, iterations: number): Promise<CaseResult> {
  const views = viewsForLevel(fx.width, fx.height, 3).slice(0, 2);
  const skip = skipFor(fx, gpu, name, views);
  if (skip) return skip;
  const made = await makeDecoder(gpu, fx, iterations);
  if (!("decoder" in made)) return { ...made, name };
  try {
    const isos = withIsos(fx.ts, composeIsos(fx.ts, { ...DEFAULT_SETTINGS, kaleidoscope: e }));
    made.decoder.updateTransforms(isos);
    return await compareViews(gpu, name, fx, made.decoder, isos, views, `composed isometry e = ${e} via updateTransforms only`);
  } finally {
    made.decoder.destroy();
  }
}

/** GPU decode with composed isos vs decodeReal of the same transforms (R5.7). Needs the author's decode shader. */
async function runIsoDecode(gpu: GpuSuccess, fx: Fixture, name: string, e: Isometry): Promise<CaseResult> {
  const isos = withIsos(fx.ts, composeIsos(fx.ts, { ...DEFAULT_SETTINGS, kaleidoscope: e }));
  const start = makePlane(fx.width, fx.height, new Float32Array(fx.width * fx.height).fill(128));
  const created = await createGpuDecoder(gpu, { width: fx.width, height: fx.height, transforms: fx.ts, zoom: 1, start });
  if (!created.ok) return base(name, false, `${created.code}: ${created.message}`);
  const d = created.decoder;
  try {
    d.updateTransforms(isos);
    const stepped = await d.step(DECODE_ITERATIONS);
    if (!stepped.ok) return base(name, false, `${stepped.code}: ${stepped.message}`);
    const read = await d.readback();
    if (!read.ok) return base(name, false, `${read.code}: ${read.message}`);
    const c0 = performance.now();
    const cpu = decodeReal(fx.width, fx.height, isos, start, 1, DECODE_ITERATIONS);
    const cpuMs = performance.now() - c0;
    const df = diff(read.value, cpu);
    const ok = df.max <= DECODE_TOL;
    return {
      ...base(name, ok, `${ok ? "" : `FAIL (tol ${DECODE_TOL}): `}composed isometry e = ${e}, ${DECODE_ITERATIONS} it, max ${df.max.toExponential(2)}, mean ${df.mean.toExponential(2)}`),
      maxRatio: df.max / DECODE_TOL,
      blocks: fx.ts.length,
      gpuMs: stepped.value,
      cpuMs,
    };
  } finally {
    d.destroy();
  }
}

/** Ladder shader state: one L = 0 pass over a flat image must write that flat value (any unwritten output differs). */
export async function probeLadderShader(gpu: GpuSuccess, fx: Fixture): Promise<LadderShaderState> {
  const flat = makePlane(fx.width, fx.height, new Float32Array(fx.width * fx.height).fill(100));
  const created = await createGpuDecoder(gpu, { width: fx.width, height: fx.height, transforms: fx.ts, zoom: 1, start: flat });
  if (!created.ok) return "waiting";
  const d = created.decoder;
  try {
    const lc = await LadderView.create(gpu, d, fx.ts);
    if (!lc.ok) return "waiting";
    try {
      if (!(await lc.ladder.resize(16, 16)).ok) return "waiting";
      const enc = gpu.device.createCommandEncoder({ label: "ladder-probe" });
      lc.ladder.run(enc, { L: 0, ox: 0, oy: 0, outW: 16, outH: 16, z64: 64 });
      gpu.device.queue.submit([enc.finish()]);
      const got = await lc.ladder.readback();
      if (!got.ok) return "waiting";
      return got.value.data.every((v) => v === 100) ? "implemented" : "waiting";
    } finally {
      lc.ladder.destroy();
    }
  } finally {
    d.destroy();
  }
}

/**
 * Run (or mark waiting) every ladder case. `onCase` is called after each result so the page
 * can render progressively. Returns the ladder shader state for `env.ladderShader`.
 */
export async function runLadderCases(
  gpu: GpuSuccess,
  loadPhoto: PhotoLoader,
  decodeShader: DecodeShaderState,
  onCase: (result: CaseResult, name: string) => void,
): Promise<LadderShaderState> {
  let fx: Fixture;
  try {
    const photo = await loadPhoto(LADDER_PHOTO, LADDER_SIZE);
    const encoding = encodeQuadtree(photo); // default quadtree parameters, CPU
    fx = { photo, ts: toRealTransforms(encoding), width: photo.width, height: photo.height };
  } catch (e) {
    for (const n of LADDER_CASE_NAMES) onCase(failedCase(n, e), n);
    return "waiting";
  }
  let state: LadderShaderState;
  try {
    state = await probeLadderShader(gpu, fx);
  } catch (e) {
    onCase(failedCase("ladder-probe", e), "ladder-probe");
    state = "waiting";
  }
  // Ladder cases need no decode shader: with it the base is decoded, without it the start image.
  const iterations = decodeShader === "implemented" ? DECODE_ITERATIONS : 0;
  const ladderCases: Array<[string, () => Promise<CaseResult>]> = [
    ...[0, 1, 2, 3, 4].map((L): [string, () => Promise<CaseResult>] => [`ladder-L${L}`, () => runLevel(gpu, fx, L, iterations)]),
    ["ladder-so-dream", () => runDream(gpu, fx, iterations)],
    ["ladder-iso-e4", () => runIsoLadder(gpu, fx, "ladder-iso-e4", 4, iterations)],
    ["ladder-iso-rot1", () => runIsoLadder(gpu, fx, "ladder-iso-rot1", 1, iterations)],
  ];
  for (const [name, run] of ladderCases) {
    onCase(state === "waiting" ? waitingCase(name, LADDER_WAITING_DETAIL) : await run().catch((e) => failedCase(name, e)), name);
  }
  const decodeCases: Array<[string, Isometry]> = [["decode-iso-e4", 4], ["decode-iso-rot1", 1]];
  for (const [name, e] of decodeCases) {
    onCase(
      decodeShader !== "implemented" ? waitingCase(name, WAITING_DETAIL) : await runIsoDecode(gpu, fx, name, e).catch((x) => failedCase(name, x)),
      name,
    );
  }
  return state;
}
