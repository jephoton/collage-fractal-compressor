// GPU decode cases of /selftest (gpu-decoder spec, R9 to R12; design D10).
//
// Every case decodes on the GPU and with the real-valued CPU reference
// (`decodeReal`, proven equal to the author's decode() by a property test) and
// requires max |difference| <= DECODE_TOL grey levels. While decode.wgsl has no
// body (the probe sees the UNWRITTEN sentinel) every GPU case is reported as
// WAITING (ok, not run), except the exact iterate-0 part of decode-capture and
// the CPU-only decode-ref-crosscheck.

import { decode } from "../core/decoder";
import { DEFAULT_ENCODE_PARAMS, encodeGrey, type Encoding } from "../core/encoder";
import { DEFAULT_QUANT } from "../core/fit";
import { makePlane, type Plane } from "../core/image";
import { decodeReal, decodeRealFrom, enlarge, toRealTransforms, type RealTransform } from "../core/realdecode";
import { syntheticEncoding } from "../core/synthetic";
import { createGpuDecoder, probeDecodeShader } from "../gpu/decoder";
import { DECODE_TOL, packSO } from "../gpu/decodelayout";
import type { GpuSuccess } from "../gpu/device";
import type { CaseResult } from "./selftest";
import { generateImage } from "./selftest-cases";

export type DecodeShaderState = "implemented" | "waiting-for-author";

export const WAITING_DETAIL = "waiting for author (decode.wgsl body empty)";

// ---------------------------------------------------------------- helpers

function flat(w: number, h: number, v: number): Plane {
  return makePlane(w, h, new Float32Array(w * h).fill(v));
}

function diff(a: Plane, b: Plane): { max: number; mean: number } {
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

function sizesOf(ts: readonly RealTransform[]): string {
  return [...new Set(ts.map((t) => t.size))].sort((x, y) => x - y).join("/");
}

function baseResult(name: string, ok: boolean, detail: string): CaseResult {
  return {
    name, ok, detail, maxRatio: null, blocks: null, absAllowanceBlocks: null, differingBlocks: null,
    unresolvedBlocks: null, gpuMs: null, hostMs: null, cpuMs: null, backend: "gpu", waiting: false,
  };
}

function waitingResult(name: string, detail = WAITING_DETAIL): CaseResult {
  return { ...baseResult(name, true, detail), waiting: true };
}

function failed(name: string, e: unknown): CaseResult {
  return baseResult(name, false, `error: ${e instanceof Error ? e.message : String(e)}`);
}

/** Dream-like real values (R10.4): |s| pushed towards sMax by lambda, o adjusted to keep the block mean. */
export function dreamTransforms(ts: readonly RealTransform[], source: Plane | null, lambda: number): RealTransform[] {
  const sMax = DEFAULT_QUANT.sMax;
  return ts.map((t) => {
    const sign = t.s < 0 ? -1 : 1;
    const s2 = Math.fround(t.s + lambda * (sign * sMax - t.s));
    let mean = 128;
    if (source) {
      let sum = 0;
      const n = 2 * t.size;
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) sum += source.data[(t.dy + y) * source.width + t.dx + x]!;
      mean = sum / (n * n);
    }
    return { ...t, s: s2, o: Math.fround(t.o + (t.s - s2) * mean) };
  });
}

// ---------------------------------------------------------------- inputs

interface Input {
  readonly width: number;
  readonly height: number;
  readonly encoding: Encoding;
  /** The original image when the encoding came from encodeGrey. */
  readonly source: Plane | null;
}

function fixed8(size: number, seed: number): Input {
  const source = generateImage("smooth-noise", size, size, seed);
  return { width: size, height: size, encoding: encodeGrey(source, DEFAULT_ENCODE_PARAMS), source };
}

function synthetic(width: number, height: number, seed: number): Input {
  return { width, height, encoding: syntheticEncoding(width, height, seed, { forceMixed: true }), source: null };
}

interface Job {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly transforms: readonly RealTransform[];
  readonly start: Plane;
  readonly zoom: number;
  readonly iterations: number;
}

function job(label: string, inp: Input, zoom: number, iterations: number, start?: Plane, transforms?: readonly RealTransform[]): Job {
  return {
    label, width: inp.width, height: inp.height, zoom, iterations,
    transforms: transforms ?? toRealTransforms(inp.encoding),
    start: start ?? flat(inp.width, inp.height, 128),
  };
}

// ---------------------------------------------------------------- GPU vs CPU

async function runJobs(gpu: GpuSuccess, name: string, jobs: readonly Job[]): Promise<CaseResult> {
  let max = 0;
  let gpuMs = 0;
  let cpuMs = 0;
  const parts: string[] = [];
  for (const j of jobs) {
    const created = await createGpuDecoder(gpu, { width: j.width, height: j.height, transforms: j.transforms, zoom: j.zoom, start: j.start });
    if (!created.ok) return baseResult(name, false, `${j.label}: ${created.code}: ${created.message}`);
    const d = created.decoder;
    try {
      const stepped = await d.step(j.iterations);
      if (!stepped.ok) return baseResult(name, false, `${j.label}: ${stepped.code}: ${stepped.message}`);
      const read = await d.readback();
      if (!read.ok) return baseResult(name, false, `${j.label}: ${read.code}: ${read.message}`);
      const c0 = performance.now();
      const cpu = decodeReal(j.width, j.height, j.transforms, j.start, j.zoom, j.iterations);
      cpuMs += performance.now() - c0;
      const df = diff(read.value, cpu);
      max = Math.max(max, df.max);
      gpuMs += stepped.value;
      parts.push(`${j.label}: ${j.width * j.zoom}x${j.height * j.zoom} zoom ${j.zoom}, ${j.iterations} it, blocks ${sizesOf(j.transforms)}, max ${df.max.toExponential(2)}, mean ${df.mean.toExponential(2)}`);
    } finally {
      d.destroy();
    }
  }
  const ok = max <= DECODE_TOL;
  return {
    ...baseResult(name, ok, `${ok ? "" : "FAIL (tol " + DECODE_TOL + "): "}${parts.join(" | ")}; gpu step ${gpuMs.toFixed(1)} ms (no readback)`),
    maxRatio: max / DECODE_TOL,
    blocks: jobs[0]!.transforms.length,
    gpuMs,
    cpuMs,
  };
}

async function runWarm(gpu: GpuSuccess): Promise<CaseResult> {
  const name = "decode-warm-start";
  const inp = fixed8(32, 3301);
  const a = toRealTransforms(inp.encoding);
  const b = dreamTransforms(a, inp.source, 0.8);
  const start = flat(32, 32, 128);
  const N = 8;
  const m = 4;
  const many = 60;
  const created = await createGpuDecoder(gpu, { width: 32, height: 32, transforms: a, zoom: 1, start });
  if (!created.ok) return baseResult(name, false, `${created.code}: ${created.message}`);
  const d = created.decoder;
  try {
    const s1 = await d.step(N);
    if (!s1.ok) return baseResult(name, false, `${s1.code}: ${s1.message}`);
    d.updateSO(packSO(b));
    const s2 = await d.step(m);
    if (!s2.ok) return baseResult(name, false, `${s2.code}: ${s2.message}`);
    const read = await d.readback();
    if (!read.ok) return baseResult(name, false, `${read.code}: ${read.message}`);
    const cpuA = decodeReal(32, 32, a, start, 1, N);
    const cpuWarm = decodeRealFrom(cpuA, b, 1, m);
    const df = diff(read.value, cpuWarm);
    // Measurements only (R11.3), not conditions.
    const coldMany = decodeReal(32, 32, b, start, 1, many);
    const coldM = decodeReal(32, 32, b, start, 1, m);
    const warmVsMany = diff(cpuWarm, coldMany).max;
    const coldVsMany = diff(coldM, coldMany).max;
    const ok = df.max <= DECODE_TOL;
    return {
      ...baseResult(
        name,
        ok,
        `${ok ? "" : "FAIL: "}${N} it with A, updateSO(B), ${m} it: max ${df.max.toExponential(2)} vs CPU. ` +
          `Measured (not conditions): warm after ${m} vs cold B after ${many}: ${warmVsMany.toFixed(2)}; cold B after ${m} vs cold B after ${many}: ${coldVsMany.toFixed(2)}`,
      ),
      maxRatio: df.max / DECODE_TOL,
      blocks: a.length,
      gpuMs: s1.value + s2.value,
    };
  } finally {
    d.destroy();
  }
}

async function runCapture(gpu: GpuSuccess, waiting: boolean): Promise<CaseResult> {
  const name = "decode-capture";
  const inp = fixed8(32, 3302);
  const ts = toRealTransforms(inp.encoding);
  const start = flat(32, 32, 128);
  const zoom = 2;
  const wanted = waiting ? [0] : [0, 1, 2, 4, 8];
  const created = await createGpuDecoder(gpu, { width: 32, height: 32, transforms: ts, zoom, start });
  if (!created.ok) return baseResult(name, false, `${created.code}: ${created.message}`);
  const d = created.decoder;
  try {
    const cap = await d.capture(wanted);
    if (!cap.ok) return baseResult(name, false, `${cap.code}: ${cap.message}`);
    let max = 0;
    const parts: string[] = [];
    for (const it of wanted) {
      const got = cap.value.get(it);
      if (!got) return baseResult(name, false, `iterate ${it} missing from capture`);
      const cpu = it === 0 ? enlarge(start, zoom) : decodeReal(32, 32, ts, start, zoom, it);
      const df = diff(got, cpu);
      max = Math.max(max, df.max);
      parts.push(`it ${it}: ${df.max.toExponential(2)}`);
    }
    const ok = max <= DECODE_TOL;
    return {
      ...baseResult(
        name,
        ok,
        `${ok ? "" : "FAIL: "}${parts.join(", ")}` + (waiting ? `; iterates 1, 2, 4, 8 ${WAITING_DETAIL}` : ""),
      ),
      waiting,
      maxRatio: max / DECODE_TOL,
      blocks: ts.length,
    };
  } finally {
    d.destroy();
  }
}

/** CPU only: decodeReal equals the author's decode() on the quantised cases (R10.5). Always runs. */
function runCrosscheck(): CaseResult {
  const name = "decode-ref-crosscheck";
  const inputs: Array<[string, Input, number]> = [
    ["fixed8-z1", fixed8(32, 3101), 1],
    ["fixed8-z2", fixed8(32, 3101), 2],
    ["fixed8-z4", fixed8(32, 3101), 4],
    ["mixed-z1", synthetic(64, 64, 3201), 1],
    ["mixed-z2", synthetic(64, 64, 3201), 2],
  ];
  let max = 0;
  try {
    for (const [, inp, zoom] of inputs) {
      const start = flat(inp.width, inp.height, 128);
      const real = decodeReal(inp.width, inp.height, toRealTransforms(inp.encoding), start, zoom, 6);
      max = Math.max(max, diff(real, decode(inp.encoding, start, zoom, 6)).max);
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes("not implemented")) {
      return { ...baseResult(name, true, "author decode() not implemented; cross-check skipped"), backend: "cpu", waiting: null };
    }
    return { ...failed(name, e), backend: "cpu", waiting: null };
  }
  const ok = max <= DECODE_TOL;
  return {
    ...baseResult(name, ok, `decodeReal vs decode() over ${inputs.map((i) => i[0]).join(", ")}: max ${max.toExponential(2)} (expected 0)`),
    backend: "cpu",
    waiting: null,
    maxRatio: max / DECODE_TOL,
  };
}

// ---------------------------------------------------------------- case list

type GpuCase = { name: string; run: (gpu: GpuSuccess) => Promise<CaseResult> };

function caseList(): GpuCase[] {
  const f16 = (): Input => fixed8(16, 3001);
  const f32 = (): Input => fixed8(32, 3101);
  const m64 = (): Input => synthetic(64, 64, 3201);
  const cases: GpuCase[] = [
    { name: "decode-16-z1-identity", run: (g) => runJobs(g, "decode-16-z1-identity", [job("16x16", f16(), 1, 3)]) },
  ];
  for (const k of [1, 2, 4]) {
    cases.push({ name: `decode-fixed8-z${k}`, run: (g) => runJobs(g, `decode-fixed8-z${k}`, [job("fixed8", f32(), k, 6)]) });
  }
  for (const k of [1, 2, 4]) {
    cases.push({ name: `decode-mixed-z${k}`, run: (g) => runJobs(g, `decode-mixed-z${k}`, [job("mixed", m64(), k, 6)]) });
  }
  cases.push({
    name: "decode-nonsquare-z2",
    run: (g) => runJobs(g, "decode-nonsquare-z2", [job("48x32", synthetic(48, 32, 3202), 2, 6)]),
  });
  cases.push({
    name: "decode-starts",
    run: (g) => {
      const inp = f32();
      const starts: Array<[string, Plane]> = [
        ["mid-grey", flat(32, 32, 128)],
        ["black", flat(32, 32, 0)],
        ["white", flat(32, 32, 255)],
        ["noise", generateImage("noise", 32, 32, 3401)],
      ];
      return runJobs(g, "decode-starts", starts.map(([l, s]) => job(l, inp, 2, 6, s)));
    },
  });
  cases.push({
    name: "decode-real-so",
    run: (g) => {
      const inp = f32();
      const dream = dreamTransforms(toRealTransforms(inp.encoding), inp.source, 0.8);
      return runJobs(g, "decode-real-so", [job("dream l=0.8 (fixed8)", inp, 2, 8, undefined, dream), job("dream l=0.8 (mixed, o via 128)", m64(), 1, 8, undefined, dreamTransforms(toRealTransforms(m64().encoding), null, 0.8))]);
    },
  });
  cases.push({ name: "decode-warm-start", run: runWarm });
  return cases;
}

/**
 * Probe once, then run (or mark waiting) every decode case. `onCase` is called
 * after each result so the page can render progressively.
 */
export async function runDecodeCases(
  gpu: GpuSuccess,
  onCase: (c: CaseResult, running: string) => void,
): Promise<DecodeShaderState> {
  const probe = await probeDecodeShader(gpu);
  const state: DecodeShaderState = probe.implemented ? "implemented" : "waiting-for-author";
  const waiting = !probe.implemented;
  if (!probe.implemented && probe.failure) {
    // The device rejected the pipeline or bind groups: that is a host bug, not "waiting".
    onCase(baseResult("decode-pipeline", false, `${probe.failure.code}: ${probe.failure.message}`), "decode-pipeline");
  }
  for (const c of caseList()) {
    onCase(waiting ? waitingResult(c.name) : await c.run(gpu).catch((e) => failed(c.name, e)), c.name);
  }
  onCase(await runCapture(gpu, waiting).catch((e) => failed("decode-capture", e)), "decode-capture");
  onCase(runCrosscheck(), "decode-ref-crosscheck");
  return state;
}
