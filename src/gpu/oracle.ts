/**
 * GPU-vs-CPU oracle (gpu-encoder spec, R7, R8.5; design D6). Pure: no WebGPU,
 * importable in Node.
 *
 * "Correct" means the error of the GPU's chosen transform, recomputed in f64
 * directly from the ORIGINAL pixels, is within tolerance of the CPU's best
 * error. The oracle compares errors, never chosen domains or isometries
 * (brief §5.6 Q4: the GPU may pick a different domain and still be correct).
 */

import type { Encoding, Transform } from "../core/encoder";
import { DEFAULT_QUANT, dequantiseO, dequantiseS, type QuantParams } from "../core/fit";
import { downsample2x, makePlane, type Plane } from "../core/image";
import { forwardMap } from "../core/isometry";

/** Relative tolerance on per-block error (seed §3). */
export const ORACLE_REL_TOL = 1e-4;

/**
 * Absolute allowance in grey levels squared. ACCEPTED by the author (design D6).
 * Rationale: for near-perfect fits (E close to 0) a purely relative bound is
 * unsatisfiable with an f32 `o`. The f32 error in o is about 255 * 6e-8 = 1.5e-5;
 * times 2*n*delta (about 256) that is roughly 4e-3 in E, so 1e-2 covers it with
 * margin. The report counts blocks that needed this allowance so it cannot hide
 * a real regression.
 */
export const ORACLE_ABS_TOL = 1e-2;

export interface OracleTolerance {
  readonly rel: number;
  readonly abs: number;
}

export const DEFAULT_ORACLE_TOLERANCE: OracleTolerance = {
  rel: ORACLE_REL_TOL,
  abs: ORACLE_ABS_TOL,
};

/**
 * Direct f64 error Sum (s*a + o - b)^2 of one transform, from the original plane.
 * Rebuilds the (2*size)^2 domain at (dx, dy), shrinks it with downsample2x and
 * samples it with forwardMap(iso, size), pairing shrunk[map[i]] with b[i], exactly
 * as encodePlane does for Sab.
 */
export function transformError(
  plane: Plane,
  t: Transform,
  quant: QuantParams = DEFAULT_QUANT,
): number {
  const n = t.size;
  const dom = 2 * n;
  const big = new Float32Array(dom * dom);
  for (let y = 0; y < dom; y++) {
    const row = (t.dy + y) * plane.width + t.dx;
    for (let x = 0; x < dom; x++) big[y * dom + x] = plane.data[row + x]!;
  }
  const shrunk = downsample2x(makePlane(dom, dom, big)).data;
  const map = forwardMap(t.iso, n);
  const s = dequantiseS(t.sQ, quant);
  const o = dequantiseO(t.oQ, quant);
  let err = 0;
  for (let y = 0; y < n; y++) {
    const row = (t.ry + y) * plane.width + t.rx;
    for (let x = 0; x < n; x++) {
      const i = y * n + x;
      const d = s * shrunk[map[i]!]! + o - plane.data[row + x]!;
      err += d * d;
    }
  }
  return err;
}

export interface BlockComparison {
  readonly index: number;
  readonly gpuErr: number;
  readonly cpuErr: number;
  /** gpuErr / cpuErr; 1 when both are 0; Infinity when only cpuErr is 0. */
  readonly ratio: number;
  /** gpuErr <= cpuErr * (1 + rel) + abs */
  readonly ok: boolean;
  /** Passed only thanks to the absolute allowance (gpuErr > cpuErr * (1 + rel)). */
  readonly usedAbsAllowance: boolean;
}

export interface Comparison {
  readonly ok: boolean;
  readonly blocks: number;
  readonly ratios: number[];
  readonly worstRatio: number;
  readonly absAllowanceBlocks: number;
  /** Blocks whose f64 error differs from the CPU's at all (gpuErr !== cpuErr), within bound or not (R7.5, R7.9). */
  readonly differingBlocks: number;
  readonly failures: BlockComparison[];
  /** Set when the encodings are not comparable (different length or block positions). */
  readonly mismatch?: string;
}

/**
 * Compare a GPU encoding with the CPU encoding block by block (single channel 0).
 * Pass iff every block satisfies gpuErr <= cpuErr * (1 + rel) + abs.
 */
export function compareEncodings(
  plane: Plane,
  gpu: Encoding,
  cpu: Encoding,
  tol: OracleTolerance = DEFAULT_ORACLE_TOLERANCE,
): Comparison {
  const g = gpu.transforms[0] ?? [];
  const c = cpu.transforms[0] ?? [];
  const fail = (mismatch: string): Comparison => ({
    ok: false,
    blocks: c.length,
    ratios: [],
    worstRatio: Infinity,
    absAllowanceBlocks: 0,
    differingBlocks: 0,
    failures: [],
    mismatch,
  });
  if (g.length !== c.length) return fail(`block count ${g.length} != ${c.length}`);

  const ratios: number[] = [];
  const failures: BlockComparison[] = [];
  let worst = 0;
  let allowance = 0;
  let differing = 0;
  for (let i = 0; i < c.length; i++) {
    const gt = g[i]!;
    const ct = c[i]!;
    if (gt.rx !== ct.rx || gt.ry !== ct.ry || gt.size !== ct.size) {
      return fail(`block ${i}: range (${gt.rx},${gt.ry},${gt.size}) != (${ct.rx},${ct.ry},${ct.size})`);
    }
    const gpuErr = transformError(plane, gt, gpu.params.quant);
    const cpuErr = transformError(plane, ct, cpu.params.quant);
    const bound = cpuErr * (1 + tol.rel);
    const ok = gpuErr <= bound + tol.abs;
    const usedAbsAllowance = ok && gpuErr > bound;
    const ratio = cpuErr === 0 ? (gpuErr === 0 ? 1 : Infinity) : gpuErr / cpuErr;
    ratios.push(ratio);
    if (ratio > worst) worst = ratio;
    if (usedAbsAllowance) allowance++;
    if (gpuErr !== cpuErr) differing++;
    if (!ok) failures.push({ index: i, gpuErr, cpuErr, ratio, ok, usedAbsAllowance });
  }
  return {
    ok: failures.length === 0,
    blocks: c.length,
    ratios,
    worstRatio: worst,
    absAllowanceBlocks: allowance,
    differingBlocks: differing,
    failures,
  };
}

export interface InvariantViolation {
  readonly index: number;
  readonly reason: string;
}

/**
 * Check structural invariants of an encoding (R8.5): |s| <= sMax < 1, codes in
 * [0, 2^bits - 1], iso in 0..7, range and domain rectangles inside the image.
 * Returns the list of violations; empty means all hold.
 */
export function checkInvariants(encoding: Encoding, plane: Plane): InvariantViolation[] {
  const out: InvariantViolation[] = [];
  const q = encoding.params.quant;
  if (!(q.sMax < 1)) out.push({ index: -1, reason: `sMax ${q.sMax} is not < 1` });
  if (encoding.width !== plane.width || encoding.height !== plane.height) {
    out.push({ index: -1, reason: "encoding size differs from plane size" });
  }
  const sCodeMax = (1 << q.sBits) - 1;
  const oCodeMax = (1 << q.oBits) - 1;
  const { width: W, height: H } = plane;
  const ts = encoding.transforms[0] ?? [];
  ts.forEach((t, index) => {
    const bad = (reason: string) => out.push({ index, reason });
    if (!Number.isInteger(t.sQ) || t.sQ < 0 || t.sQ > sCodeMax) bad(`sQ ${t.sQ} out of range`);
    else if (Math.abs(dequantiseS(t.sQ, q)) > q.sMax + 1e-12) bad(`|s| exceeds sMax`);
    if (!Number.isInteger(t.oQ) || t.oQ < 0 || t.oQ > oCodeMax) bad(`oQ ${t.oQ} out of range`);
    if (!Number.isInteger(t.iso) || t.iso < 0 || t.iso > 7) bad(`iso ${t.iso} outside 0..7`);
    if (t.rx < 0 || t.ry < 0 || t.rx + t.size > W || t.ry + t.size > H) {
      bad(`range rectangle outside image`);
    }
    if (t.dx < 0 || t.dy < 0 || t.dx + 2 * t.size > W || t.dy + 2 * t.size > H) {
      bad(`domain rectangle outside image`);
    }
  });
  return out;
}
