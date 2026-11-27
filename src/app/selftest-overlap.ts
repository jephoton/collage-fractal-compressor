// GPU overlapped-decode oracle cases of /selftest (adaptive-blocks spec, R12.9, R10.6).
//
// A 64x64 centre crop of a real photo (dresden-zwinger) is encoded once on the
// CPU with `encodeOverlapped` and the DEFAULT quadtree parameters (four 80x80
// padded grids, no coarser threshold). Each case decodes it with the GPU
// `OverlapDecoder` and with the CPU specification and requires
// max |difference| <= DECODE_TOL grey levels.
//
//   overlap-z1, overlap-z2, overlap-z4: GPU vs `decodeOverlapped`.
//   overlap-so: real-valued s/o pushed towards sMax (lambda 0.8, `dreamTransforms`)
//     on every grid, written with `updateSO` before the first step; the CPU side is
//     the blend of per-grid `decodeReal` results with the same modified s/o.
//
// z4 needs a larger canvas; when `requiredOverlapLimits` is not met by the
// device the case is reported ok with a "SKIPPED" detail naming the limit.

import { cropPlane, blendPlanes, blendWeights, decodeOverlapped, encodeOverlapped, shiftedPlane, type OverlappedEncoding } from "../core/overlap";
import { makePlane, type Plane } from "../core/image";
import { decodeReal, toRealTransforms } from "../core/realdecode";
import { checkLimits } from "../gpu/buffers";
import type { GpuSuccess } from "../gpu/device";
import { DECODE_TOL, packSO } from "../gpu/decodelayout";
import { OverlapDecoder } from "../gpu/overlapdecoder";
import { requiredOverlapLimits } from "../gpu/overlaplayout";
import type { CaseResult } from "./selftest";
import { dreamTransforms, type DecodeShaderState, WAITING_DETAIL } from "./selftest-decode";
import type { PhotoLoader } from "./selftest-quadtree";

export const OVERLAP_PHOTO = "dresden-zwinger";
export const OVERLAP_SIZE = 64;
const ITERATIONS = 6;
const SO_ITERATIONS = 8;
const LAMBDA = 0.8;
const SKIPPED = "SKIPPED";

function base(name: string, ok: boolean, detail: string): CaseResult {
  return {
    name, ok, detail, maxRatio: null, blocks: null, absAllowanceBlocks: null, differingBlocks: null,
    unresolvedBlocks: null, gpuMs: null, hostMs: null, cpuMs: null, backend: "gpu", waiting: false,
  };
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

function flat(w: number, h: number, v: number): Plane {
  return makePlane(w, h, new Float32Array(w * h).fill(v));
}

/** CPU reference for modified s/o: per-grid decodeReal with `perGrid` transforms, crop, blend. */
function cpuBlendWith(
  enc: OverlappedEncoding,
  zoom: number,
  iterations: number,
  perGrid: ReturnType<typeof toRealTransforms>[],
): Plane {
  const start = flat(enc.width, enc.height, 128);
  const canvases = enc.grids.map((grid, g) => {
    const [lx, ly] = enc.shifts[g]!;
    const s = shiftedPlane(start, enc.shifts[g]!, enc.pad);
    const full = decodeReal(grid.width, grid.height, perGrid[g]!, s, zoom, iterations);
    return cropPlane(full, lx * zoom, ly * zoom, enc.width * zoom, enc.height * zoom);
  });
  return blendPlanes(canvases, blendWeights(enc, zoom));
}

function leafSummary(enc: OverlappedEncoding): string {
  const counts = new Map<number, number>();
  for (const g of enc.grids) for (const t of g.transforms[0]!) counts.set(t.size, (counts.get(t.size) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[0] - a[0]).map(([s, n]) => `${s}:${n}`).join(" ");
}

async function runOne(
  gpu: GpuSuccess,
  name: string,
  enc: OverlappedEncoding,
  zoom: number,
  mode: "plain" | "so",
  photo: Plane,
): Promise<CaseResult> {
  const maxT = Math.max(...enc.grids.map((g) => g.transforms[0]!.length));
  const short = checkLimits(requiredOverlapLimits(enc.width, enc.height, enc.pad, zoom, maxT), gpu.limits);
  if (short.length > 0) {
    return base(
      name,
      true,
      `${SKIPPED} by limits: ${short.map((s) => `${s.limit} required ${s.required}, actual ${s.actual}`).join("; ")}`,
    );
  }
  const created = await OverlapDecoder.create(gpu, enc, zoom);
  if (!created.ok) return base(name, false, `${created.code}: ${created.message}`);
  const d = created.decoder;
  try {
    let cpuMs = 0;
    let cpu: Plane;
    const iterations = mode === "so" ? SO_ITERATIONS : ITERATIONS;
    if (mode === "so") {
      const perGrid = enc.grids.map((grid, g) =>
        dreamTransforms(toRealTransforms(grid), shiftedPlane(photo, enc.shifts[g]!, enc.pad), LAMBDA),
      );
      d.updateSO(perGrid.map((ts) => packSO(ts)));
      const c0 = performance.now();
      cpu = cpuBlendWith(enc, zoom, iterations, perGrid);
      cpuMs = performance.now() - c0;
    } else {
      const c0 = performance.now();
      cpu = decodeOverlapped(enc, zoom, iterations);
      cpuMs = performance.now() - c0;
    }
    const stepped = await d.step(iterations);
    if (!stepped.ok) return base(name, false, `${stepped.code}: ${stepped.message}`);
    const read = await d.readback();
    if (!read.ok) return base(name, false, `${read.code}: ${read.message}`);
    const df = diff(read.value, cpu);
    const ok = df.max <= DECODE_TOL;
    return {
      ...base(
        name,
        ok,
        `${ok ? "" : `FAIL (tol ${DECODE_TOL}): `}${OVERLAP_PHOTO} ${enc.width}x${enc.height} crop, zoom ${zoom}, ${iterations} it` +
          (mode === "so" ? `, s/o pushed to sMax by lambda ${LAMBDA}` : "") +
          `, canvas ${d.outputWidth}x${d.outputHeight}, grid leaves ${leafSummary(enc)}, ` +
          `max ${df.max.toExponential(2)}, mean ${df.mean.toExponential(2)}, gpu step ${stepped.value.toFixed(1)} ms, cpu ${cpuMs.toFixed(1)} ms`,
      ),
      maxRatio: df.max / DECODE_TOL,
      blocks: maxT,
      gpuMs: stepped.value,
      cpuMs,
    };
  } finally {
    d.destroy();
  }
}

/**
 * Run the four overlap cases. `decodeShader` is the probe result of the decode cases:
 * while decode.wgsl is unimplemented the cases are reported as waiting.
 */
export async function runOverlapCases(
  gpu: GpuSuccess,
  loadPhoto: PhotoLoader,
  decodeShader: DecodeShaderState,
  onCase: (result: CaseResult, name: string) => void,
): Promise<void> {
  const names = ["overlap-z1", "overlap-z2", "overlap-z4", "overlap-so"];
  if (decodeShader !== "implemented") {
    for (const n of names) onCase({ ...base(n, true, WAITING_DETAIL), waiting: true }, n);
    return;
  }
  let enc: OverlappedEncoding;
  let photo: Plane;
  try {
    photo = await loadPhoto(OVERLAP_PHOTO, OVERLAP_SIZE);
    enc = encodeOverlapped(photo); // default quadtree parameters, CPU
  } catch (e) {
    for (const n of names) onCase(base(n, false, `error: ${e instanceof Error ? e.message : String(e)}`), n);
    return;
  }
  const plan: Array<[string, number, "plain" | "so"]> = [
    ["overlap-z1", 1, "plain"],
    ["overlap-z2", 2, "plain"],
    ["overlap-z4", 4, "plain"],
    ["overlap-so", 2, "so"],
  ];
  for (const [name, zoom, mode] of plan) {
    const r = await runOne(gpu, name, enc, zoom, mode, photo).catch((e) =>
      base(name, false, `error: ${e instanceof Error ? e.message : String(e)}`),
    );
    onCase(r, name);
  }
}
