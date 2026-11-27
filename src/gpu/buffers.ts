/**
 * Pure sizes, limits and byte packing for the GPU encoder (design D4, D8, D11).
 * No WebGPU globals (types only); importable in Node.
 *
 * Byte layouts here are the contract with search.wgsl: change one, change both.
 */
import type { EncodeParams } from "../core/encoder";
import { ISOMETRIES, inverseMap } from "../core/isometry";
import { SENTINEL_KEY, type Candidate } from "./candidate";
import { RANGE_SIZE, domainCount, domainGridFor, rangeGrid, type Dispatch } from "./layout";

/** Finalists kept per range block (D11). */
export const TOPK = 4;
/** Search workgroup size (D4): the default-limit maximum number of invocations. */
export const WG_SIZE = 256;
/** Default WebGPU workgroup memory limit in bytes. */
export const DEFAULT_WORKGROUP_STORAGE = 16384;
/** Storage buffers bound by the search kernel (D4 bindings 1 to 4 and 6; see requiredLimits). */
export const SEARCH_STORAGE_BUFFERS = 6;
/** Bytes of one finalist record: key u32 + f32 error bits. */
export const FINALIST_BYTES = 8;
/** Bytes of one range block's result: TOPK finalists. */
export const RESULT_BYTES_PER_RANGE = TOPK * FINALIST_BYTES;

/**
 * Workgroup memory of the search kernel: 8 centred copies of the range block
 * (f32 each) plus, per invocation, TOPK slots of (f32 error, u32 key).
 * (8, 256) -> 10 240; (16, 256) -> 16 384 exactly.
 */
export function workgroupMemoryBytes(rangeSize: number, workgroupSize: number): number {
  return 8 * rangeSize * rangeSize * 4 + workgroupSize * TOPK * 8;
}

// ---------------------------------------------------------------- limits

export type Limits = Readonly<Record<string, number>>;

export interface LimitShortfall {
  readonly limit: string;
  readonly required: number;
  readonly actual: number;
}

/** Search workgroup size for range blocks of `size` (design D6): 128 at 16, else 256. */
export function workgroupSizeFor(size: number): number {
  return size >= 16 ? 128 : WG_SIZE;
}

/**
 * Largest single buffer the encoder allocates, for an image, params and block
 * size. Domain stride at `size` is `domainStride * size / 8` (D3); at size 8 this
 * is `params.domainStride`, so the fixed-8 result is unchanged.
 */
function largestBufferBytes(width: number, height: number, params: EncodeParams, size: number): number {
  const stride = (params.domainStride * size) / 8;
  const dom = domainCount(domainGridFor(size, width, height, stride));
  const rng = Math.floor(width / size) * Math.floor(height / size);
  const sizes = [
    width * height * 4, // image (f32 per pixel)
    Math.floor(width / 2) * Math.floor(height / 2) * 4, // half image
    dom * 8, // domain stats: vec2<f32>
    rng * 8, // range stats: vec2<f32>, also the range list (2 u32 per block)
    rng * RESULT_BYTES_PER_RANGE, // results
  ];
  return Math.max(16, ...sizes);
}

/**
 * Limits needed for this image. Monotone in width and height separately.
 * `size` is the range block size (default 8, the old behaviour).
 */
export function requiredLimits(
  width: number,
  height: number,
  params: EncodeParams,
  size: number = RANGE_SIZE,
): Record<string, number> {
  if (size === RANGE_SIZE) rangeGrid(width, height); // keeps the old multiple-of-8 RangeError
  const big = largestBufferBytes(width, height, params, size);
  const wg = workgroupSizeFor(size);
  return {
    maxComputeInvocationsPerWorkgroup: wg,
    maxComputeWorkgroupSizeX: wg,
    maxComputeWorkgroupStorageSize: workgroupMemoryBytes(size, wg),
    maxStorageBuffersPerShaderStage: SEARCH_STORAGE_BUFFERS,
    maxStorageBufferBindingSize: big,
    maxBufferSize: big,
  };
}

/** Exactly the required limits that `actual` does not meet (missing counts as 0). */
export function checkLimits(required: Limits, actual: Limits): LimitShortfall[] {
  const out: LimitShortfall[] = [];
  for (const [limit, req] of Object.entries(required)) {
    const act = actual[limit] ?? 0;
    if (act < req) out.push({ limit, required: req, actual: act });
  }
  return out;
}

// ---------------------------------------------------------------- Params uniform

export interface Params {
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly rangeCount: number;
  readonly domainCols: number;
  readonly domainRows: number;
  readonly sBits: number;
  readonly oBits: number;
  /** Workgroups per row of a full dispatch (dimX of the plan). */
  readonly dispatchX: number;
  /** Max |s|; stored as f32, so unpack returns `Math.fround(sMax)`. */
  readonly sMax: number;
  /** Range block size (4, 8 or 16), in the former `pad0` word. Absent (0 on the wire) for the old fixed-8 layout. */
  readonly rangeSize?: number;
}

/** u32 words in the packed Params (64 bytes, a multiple of 16). */
export const PARAMS_WORDS = 16;

const f32 = new Float32Array(1);
const f32bits = new Uint32Array(f32.buffer);

function toBits(x: number): number {
  f32[0] = x;
  return f32bits[0]!;
}
function fromBits(u: number): number {
  f32bits[0] = u;
  return f32[0]!;
}

/** Word order: width, height, stride, rangeCount, domainCols, domainRows, sBits, oBits, dispatchX, sMax(f32), rangeSize (0 = fixed 8), 5 pad. */
export function packParams(p: Params): Uint32Array {
  const w = new Uint32Array(PARAMS_WORDS);
  w[0] = p.width;
  w[1] = p.height;
  w[2] = p.stride;
  w[3] = p.rangeCount;
  w[4] = p.domainCols;
  w[5] = p.domainRows;
  w[6] = p.sBits;
  w[7] = p.oBits;
  w[8] = p.dispatchX;
  w[9] = toBits(p.sMax);
  w[10] = p.rangeSize ?? 0;
  return w;
}

export function unpackParams(w: Uint32Array): Params {
  if (w.length !== PARAMS_WORDS) throw new RangeError(`Params needs ${PARAMS_WORDS} words, got ${w.length}`);
  const base = {
    width: w[0]!,
    height: w[1]!,
    stride: w[2]!,
    rangeCount: w[3]!,
    domainCols: w[4]!,
    domainRows: w[5]!,
    sBits: w[6]!,
    oBits: w[7]!,
    dispatchX: w[8]!,
    sMax: fromBits(w[9]!),
  };
  return w[10]! === 0 ? base : { ...base, rangeSize: w[10]! };
}

/** Range list for the search kernel: 2 u32 (rx, ry) per block, in list order. */
export function packRangeList(blocks: readonly { readonly rx: number; readonly ry: number }[]): Uint32Array {
  const w = new Uint32Array(blocks.length * 2);
  blocks.forEach((b, i) => {
    w[2 * i] = b.rx;
    w[2 * i + 1] = b.ry;
  });
  return w;
}

// ---------------------------------------------------------------- Dispatch uniform

/** u32 words in the packed per-dispatch uniform (16 bytes). */
export const DISPATCH_WORDS = 4;

/** Word order: offset, count, 2 pad. dimX/dimY are not needed in the shader (the shader uses `num_workgroups.x`; Params.dispatchX is packed but unused). */
export function packDispatch(d: Pick<Dispatch, "offset" | "count">): Uint32Array {
  const w = new Uint32Array(DISPATCH_WORDS);
  w[0] = d.offset;
  w[1] = d.count;
  return w;
}

export function unpackDispatch(w: Uint32Array): Pick<Dispatch, "offset" | "count"> {
  if (w.length !== DISPATCH_WORDS) throw new RangeError(`Dispatch needs ${DISPATCH_WORDS} words, got ${w.length}`);
  return { offset: w[0]!, count: w[1]! };
}

// ---------------------------------------------------------------- finalists

/** Staging buffer size for the one readback: 32 bytes per range block. */
export function resultBufferBytes(count: number): number {
  return count * RESULT_BYTES_PER_RANGE;
}

/** u32 words per range block result. */
export const RESULT_WORDS_PER_RANGE = RESULT_BYTES_PER_RANGE / 4;

/**
 * Pack one range block's finalists (best first, 0 to TOPK) into 8 words:
 * (key, f32 error bits) x 4. Unused slots hold (0xFFFFFFFF, +Infinity).
 */
export function packFinalists(list: readonly Candidate[]): Uint32Array {
  if (list.length > TOPK) throw new RangeError(`at most ${TOPK} finalists, got ${list.length}`);
  const w = new Uint32Array(RESULT_WORDS_PER_RANGE);
  for (let i = 0; i < TOPK; i++) {
    const c = list[i];
    w[2 * i] = c ? c.key : SENTINEL_KEY;
    w[2 * i + 1] = toBits(c ? c.err : Infinity);
  }
  return w;
}

/** Inverse of `packFinalists`: sentinel slots are dropped. Reads words `[at, at + 8)`. */
export function unpackFinalists(w: Uint32Array, at = 0): Candidate[] {
  if (at < 0 || at + RESULT_WORDS_PER_RANGE > w.length) throw new RangeError("finalist record out of bounds");
  const out: Candidate[] = [];
  for (let i = 0; i < TOPK; i++) {
    const key = w[at + 2 * i]!;
    if (key === SENTINEL_KEY) continue;
    out.push({ key, err: fromBits(w[at + 2 * i + 1]!) });
  }
  return out;
}

/** Finalist lists of every range block, in raster order of the 8x8 range grid. */
export function readFinalists(w: Uint32Array, count: number): Candidate[][] {
  if (w.length !== count * RESULT_WORDS_PER_RANGE) {
    throw new RangeError(`readback has ${w.length} words, expected ${count * RESULT_WORDS_PER_RANGE}`);
  }
  const out: Candidate[][] = [];
  for (let r = 0; r < count; r++) out.push(unpackFinalists(w, r * RESULT_WORDS_PER_RANGE));
  return out;
}

// ---------------------------------------------------------------- inverse maps

/**
 * 512 u32: for iso k and pixel j (0..63), entry k*64 + j is `inverseMap(k, 8)[j]`,
 * the source index in the range block that copy k reads at position j.
 */
export function buildInverseMaps(size: number = RANGE_SIZE): Uint32Array {
  const n = size * size;
  const out = new Uint32Array(8 * n);
  for (const iso of ISOMETRIES) out.set(inverseMap(iso, size), iso * n);
  return out;
}
