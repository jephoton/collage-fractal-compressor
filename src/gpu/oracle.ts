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
import { bestFitBlock, type QuadtreeParams } from "../core/quadtree";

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

// ---------------------------------------------------------------------------
// Quadtree oracle (adaptive-blocks spec, R10).
// ---------------------------------------------------------------------------

/** A block that is a leaf in one encoding and split in the other (a different leaf set). */
export interface LeafSetDifference {
  readonly rx: number;
  readonly ry: number;
  readonly size: number;
  /** Which side kept the block as one leaf; the other side split it. */
  readonly leafIn: "gpu" | "cpu";
  /** CPU best-fit error of the block (grey squared), recomputed with `bestFitBlock`. */
  readonly cpuErr: number;
  /** Split threshold as an error: threshold^2 * size^2. */
  readonly thresholdErr: number;
  /** True when cpuErr lies within the oracle tolerance of the threshold (R10.2). */
  readonly acceptedAtEdge: boolean;
}

export interface LeafComparison {
  readonly rx: number;
  readonly ry: number;
  readonly size: number;
  readonly gpuErr: number;
  readonly cpuErr: number;
}

export interface QuadtreeComparison {
  readonly ok: boolean;
  readonly gpuLeaves: number;
  readonly cpuLeaves: number;
  /** GPU leaves per block size, e.g. { 16: 10, 8: 4, 4: 12 }. */
  readonly leavesPerSize: Readonly<Record<number, number>>;
  /** Leaves present in both encodings (same origin and size). */
  readonly commonLeaves: number;
  readonly worstRatio: number;
  readonly absAllowanceBlocks: number;
  /** Common leaves whose f64 error differs from the CPU's at all. */
  readonly errorDifferingLeaves: number;
  /** Every block whose leaf set differs, accepted or not (first one is the first in scan order). */
  readonly setDifferences: LeafSetDifference[];
  /** Common leaves over the bound (R10.3). */
  readonly failures: LeafComparison[];
  /** `checkInvariants` on the GPU encoding (R10.4). */
  readonly invariants: InvariantViolation[];
  /** Set when the encodings are not comparable (not a valid tiling, wrong size, ...). */
  readonly mismatch?: string;
}

const leafKey = (rx: number, ry: number, size: number): string => `${rx},${ry},${size}`;

/**
 * Compare a GPU quadtree encoding with the CPU `encodeQuadtree` result.
 *
 * Walks the tree from every `maxRange` cell. Where both encodings keep a block
 * as a leaf, the GPU error (f64, from the original pixels) must satisfy
 * gpuErr <= cpuErr * (1 + rel) + abs. Where one encoding keeps a block and the
 * other splits it, the difference is accepted only if the CPU best-fit error of
 * that block lies within the tolerance of the split threshold (a block whose
 * error sits on the threshold edge can fall either way); the sub-leaves of such
 * a block are not compared. The GPU encoding must also pass `checkInvariants`.
 */
export function compareQuadtrees(
  plane: Plane,
  gpu: Encoding,
  cpu: Encoding,
  params: QuadtreeParams,
  tol: OracleTolerance = DEFAULT_ORACLE_TOLERANCE,
): QuadtreeComparison {
  const g = gpu.transforms[0] ?? [];
  const c = cpu.transforms[0] ?? [];
  const gMap = new Map<string, Transform>();
  const cMap = new Map<string, Transform>();
  for (const t of g) gMap.set(leafKey(t.rx, t.ry, t.size), t);
  for (const t of c) cMap.set(leafKey(t.rx, t.ry, t.size), t);
  const leavesPerSize: Record<number, number> = {};
  for (const t of g) leavesPerSize[t.size] = (leavesPerSize[t.size] ?? 0) + 1;

  const invariants = checkInvariants(gpu, plane);
  const setDifferences: LeafSetDifference[] = [];
  const failures: LeafComparison[] = [];
  let worst = 0;
  let allowance = 0;
  let differing = 0;
  let common = 0;
  let visitedG = 0;
  let visitedC = 0;
  let mismatch: string | undefined;

  const thresholdErrOf = (size: number): number => params.splitThreshold * params.splitThreshold * size * size;

  const walk = (rx: number, ry: number, size: number): void => {
    if (mismatch) return;
    const gt = gMap.get(leafKey(rx, ry, size));
    const ct = cMap.get(leafKey(rx, ry, size));
    if (gt && ct) {
      common++;
      visitedG++;
      visitedC++;
      const gpuErr = transformError(plane, gt, gpu.params.quant);
      const cpuErr = transformError(plane, ct, cpu.params.quant);
      const bound = cpuErr * (1 + tol.rel);
      const ok = gpuErr <= bound + tol.abs;
      const ratio = cpuErr === 0 ? (gpuErr === 0 ? 1 : Infinity) : gpuErr / cpuErr;
      if (ratio > worst) worst = ratio;
      if (ok && gpuErr > bound) allowance++;
      if (gpuErr !== cpuErr) differing++;
      if (!ok) failures.push({ rx, ry, size, gpuErr, cpuErr });
      return;
    }
    if (gt || ct) {
      // One side keeps the block, the other splits it: a split-decision difference.
      if (gt) visitedG++;
      else visitedC++;
      const best = bestFitBlock(plane, rx, ry, size, params);
      const cpuErr = transformError(plane, best, cpu.params.quant);
      const thresholdErr = thresholdErrOf(size);
      const edge = Number.isFinite(thresholdErr) && Math.abs(cpuErr - thresholdErr) <= thresholdErr * tol.rel + tol.abs;
      setDifferences.push({ rx, ry, size, leafIn: gt ? "gpu" : "cpu", cpuErr, thresholdErr, acceptedAtEdge: edge });
      // The other side's sub-leaves are counted as visited by the tiling check below.
      const other = gt ? cMap : gMap;
      const half = size / 2;
      const countSub = (x: number, y: number, s: number): number => {
        if (other.has(leafKey(x, y, s))) return 1;
        if (s <= 1) return 0;
        const h = s / 2;
        return countSub(x, y, h) + countSub(x + h, y, h) + countSub(x, y + h, h) + countSub(x + h, y + h, h);
      };
      const n = size > params.minRange ? countSub(rx, ry, size) - (other.has(leafKey(rx, ry, size)) ? 1 : 0) : 0;
      if (gt) visitedC += n;
      else visitedG += n;
      if (size <= params.minRange || half < params.minRange) {
        mismatch = `block (${rx},${ry},${size}) is a leaf in one encoding and missing below minRange in the other`;
      }
      return;
    }
    if (size <= params.minRange) {
      mismatch = `block (${rx},${ry},${size}) is covered by no leaf in either encoding`;
      return;
    }
    const h = size / 2;
    walk(rx, ry, h);
    walk(rx + h, ry, h);
    walk(rx, ry + h, h);
    walk(rx + h, ry + h, h);
  };

  if (gpu.width !== plane.width || gpu.height !== plane.height) mismatch = "GPU encoding size differs from the plane";
  else if (cpu.width !== plane.width || cpu.height !== plane.height) mismatch = "CPU encoding size differs from the plane";
  else {
    for (let y = 0; y < plane.height && !mismatch; y += params.maxRange) {
      for (let x = 0; x < plane.width && !mismatch; x += params.maxRange) walk(x, y, params.maxRange);
    }
  }
  if (!mismatch && visitedG !== g.length) mismatch = `GPU leaves do not tile the image (${visitedG} reached of ${g.length})`;
  if (!mismatch && visitedC !== c.length) mismatch = `CPU leaves do not tile the image (${visitedC} reached of ${c.length})`;

  const rejectedSets = setDifferences.filter((d) => !d.acceptedAtEdge);
  return {
    ok: !mismatch && failures.length === 0 && rejectedSets.length === 0 && invariants.length === 0,
    gpuLeaves: g.length,
    cpuLeaves: c.length,
    leavesPerSize,
    commonLeaves: common,
    worstRatio: worst,
    absAllowanceBlocks: allowance,
    errorDifferingLeaves: differing,
    setDifferences,
    failures,
    invariants,
    ...(mismatch ? { mismatch } : {}),
  };
}
