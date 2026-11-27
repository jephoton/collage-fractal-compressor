/**
 * Pure layout for the scale-ladder pass (effects spec, design D10, D11; R5.5, R10.1, R10.2).
 *
 * No WebGPU globals: the cell map, the uniform words, the limits the pass needs and the
 * dispatch size, all testable in Node. The shader `ladder.wgsl` reads these words in the
 * same order.
 */
import { rangeCellMap } from "../core/ladder";
import type { RealTransform } from "../core/realdecode";
import { TRANSFORM_BYTES } from "./decodelayout";

/** Workgroup edge of the ladder shader (8 x 8 = 64 invocations, as decode.wgsl). */
export const LADDER_WG = 8;
/** Uniform block size: 12 u32 words (10 fields, the chroma shift, and 1 padding word). */
export const LADDER_PARAMS_BYTES = 48;
const WORDS = LADDER_PARAMS_BYTES / 4;
/** Largest level: scale 2^10 = 1024 keeps coordinates inside u32. */
const LEVEL_MAX = 10;
/** Storage buffers bound by ladder.wgsl: cellMap, transforms, so, base image, output. */
const LADDER_STORAGE_BUFFERS = 5;

export interface LadderParams {
  width: number;
  height: number;
  level: number;
  ox: number;
  oy: number;
  outW: number;
  outH: number;
  z64: number;
  cellsPerRow: number;
  baseW: number;
  /**
   * 0 (default) for a luma window; 1 for a half-size chroma plane read at the luma window
   * position (colour spec, design D3). Word 10 of the uniform (was padding).
   */
  shift?: 0 | 1;
}

const SHIFT_WORD = 10;
const FIELDS = ["width", "height", "level", "ox", "oy", "outW", "outH", "z64", "cellsPerRow", "baseW"] as const;

/** One u32 per 4 x 4 cell naming the covering transform; same result as `rangeCellMap`. */
export function buildCellMap(width: number, height: number, ts: readonly RealTransform[]): Uint32Array {
  return rangeCellMap(width, height, ts);
}

function checkU32(name: string, v: number): void {
  if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new RangeError(`${name} must be an integer in [0, 2^32), got ${v}`);
}

/** Words in the order of FIELDS, then the shift word (10) and one padding word (11). Throws RangeError on invalid fields. */
export function packLadderParams(p: LadderParams): Uint32Array {
  for (const f of FIELDS) checkU32(f, p[f]);
  if (p.level > LEVEL_MAX) throw new RangeError(`level must be at most ${LEVEL_MAX}, got ${p.level}`);
  for (const f of ["outW", "outH", "z64"] as const) {
    if (p[f] < 1) throw new RangeError(`${f} must be at least 1, got ${p[f]}`);
  }
  const shift = p.shift ?? 0;
  if (shift !== 0 && shift !== 1) throw new RangeError(`shift must be 0 or 1, got ${shift}`);
  const w = new Uint32Array(WORDS);
  FIELDS.forEach((f, i) => { w[i] = p[f]; });
  w[SHIFT_WORD] = shift;
  return w;
}

export function unpackLadderParams(w: Uint32Array): LadderParams {
  if (w.length !== WORDS) throw new RangeError(`ladder params need ${WORDS} words, got ${w.length}`);
  const [width, height, level, ox, oy, outW, outH, z64, cellsPerRow, baseW] = w as unknown as number[];
  const shift = w[SHIFT_WORD]!;
  if (shift !== 0 && shift !== 1) throw new RangeError(`shift word must be 0 or 1, got ${shift}`);
  return { width: width!, height: height!, level: level!, ox: ox!, oy: oy!, outW: outW!, outH: outH!, z64: z64!, cellsPerRow: cellsPerRow!, baseW: baseW!, shift };
}

/** Limits the ladder pass needs. Each entry is non-decreasing in outW, outH and count. */
export function requiredLadderLimits(
  width: number, height: number, count: number, outW: number, outH: number,
): Record<string, number> {
  const cellBytes = Math.ceil(width / 4) * Math.ceil(height / 4) * 4;
  const big = Math.max(16, outW * outH * 4, width * height * 4, cellBytes, count * TRANSFORM_BYTES);
  return {
    maxStorageBuffersPerShaderStage: LADDER_STORAGE_BUFFERS,
    maxStorageBufferBindingSize: big,
    maxBufferSize: big,
    maxComputeInvocationsPerWorkgroup: LADDER_WG * LADDER_WG,
    maxComputeWorkgroupsPerDimension: Math.ceil(Math.max(outW, outH) / LADDER_WG),
  };
}

export function ladderDispatch(outW: number, outH: number): { x: number; y: number } {
  for (const [n, v] of [["outW", outW], ["outH", outH]] as const) {
    if (!Number.isInteger(v) || v < 1) throw new RangeError(`${n} must be a positive integer, got ${v}`);
  }
  return { x: Math.ceil(outW / LADDER_WG), y: Math.ceil(outH / LADDER_WG) };
}
