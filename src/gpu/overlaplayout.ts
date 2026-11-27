/**
 * Pure host helpers for the overlapped GPU decoder (adaptive-blocks spec, R12; design D10 to D12).
 * No WebGPU globals; importable in Node. Imports `src/core` and `decodelayout.ts` only.
 *
 * Byte layout shared with blend.wgsl (agent-owned), `BlendParams`, 48 B:
 *   word  0 outW, 1 outH, 2 srcW, 3 pad0 (0)
 *   words 4..11  off0..off3, each vec2<u32> (ox, oy) in output pixels
 * `off_g` is the position of the photo's origin inside grid g's padded decoded
 * image at zoom k. In the core specification (`decodeOverlapped` crops at L*k)
 * that is `k * shift_g`, where shift_g is the grid shift L of D9.
 */

import { DECODE_WG, requiredDecodeLimits } from "./decodelayout";

/** Workgroup edge of blend.wgsl (`@workgroup_size(8, 8, 1)`). */
export const BLEND_WG = 8;
export const BLEND_PARAMS_BYTES = 48;
export const BLEND_GRIDS = 4;
/** Storage buffers bound by blend.wgsl: img0..img3, weights, out (bindings 1 to 6). */
export const BLEND_STORAGE_BUFFERS = 6;

export interface BlendParams {
  readonly outW: number;
  readonly outH: number;
  /** Width of each padded decoded image, (photo width + pad) * zoom. */
  readonly srcW: number;
  /** Crop offset (ox, oy) per grid, in output pixels. */
  readonly offsets: readonly (readonly [number, number])[];
}

function checkCount(name: string, v: number, min: number): void {
  if (!Number.isInteger(v) || v < min) throw new RangeError(`${name} must be an integer >= ${min}, got ${v}`);
}

export function packBlendParams(p: BlendParams): Uint32Array {
  checkCount("outW", p.outW, 1);
  checkCount("outH", p.outH, 1);
  checkCount("srcW", p.srcW, 1);
  if (p.offsets.length !== BLEND_GRIDS) throw new RangeError(`need ${BLEND_GRIDS} offsets, got ${p.offsets.length}`);
  const w = new Uint32Array(BLEND_PARAMS_BYTES / 4);
  w[0] = p.outW;
  w[1] = p.outH;
  w[2] = p.srcW;
  p.offsets.forEach(([ox, oy], g) => {
    checkCount(`offsets[${g}].x`, ox, 0);
    checkCount(`offsets[${g}].y`, oy, 0);
    w[4 + 2 * g] = ox;
    w[5 + 2 * g] = oy;
  });
  return w;
}

export function unpackBlendParams(w: Uint32Array): BlendParams {
  if (w.length !== BLEND_PARAMS_BYTES / 4) throw new RangeError(`BlendParams needs ${BLEND_PARAMS_BYTES / 4} words, got ${w.length}`);
  const offsets: [number, number][] = [];
  for (let g = 0; g < BLEND_GRIDS; g++) offsets.push([w[4 + 2 * g]!, w[5 + 2 * g]!]);
  return { outW: w[0]!, outH: w[1]!, srcW: w[2]!, offsets };
}

/** Crop offsets for grid shifts at zoom k: `k * shift` (matches core `decodeOverlapped`). */
export function blendOffsets(shifts: readonly (readonly [number, number])[], zoom: number): [number, number][] {
  checkCount("zoom", zoom, 1);
  return shifts.map(([x, y]) => [x * zoom, y * zoom]);
}

/** The four normalised weight arrays (core `blendWeights`) as one buffer: plane g at g * outW * outH. */
export function packWeights(weights: readonly Float32Array[]): Float32Array {
  if (weights.length !== BLEND_GRIDS) throw new RangeError(`need ${BLEND_GRIDS} weight arrays, got ${weights.length}`);
  const n = weights[0]!.length;
  const out = new Float32Array(BLEND_GRIDS * n);
  weights.forEach((w, g) => {
    if (w.length !== n) throw new RangeError(`weight array ${g} has ${w.length} floats, expected ${n}`);
    out.set(w, g * n);
  });
  return out;
}

/**
 * Limits for four decoders on the padded canvases plus the blend pass.
 * `maxTransforms` is the largest leaf count of the four grids. Monotone in every
 * argument (Property 17).
 */
export function requiredOverlapLimits(
  width: number,
  height: number,
  pad: number,
  zoom: number,
  maxTransforms: number,
): Record<string, number> {
  const sw = (width + pad) * zoom;
  const sh = (height + pad) * zoom;
  const dec = requiredDecodeLimits(sw, sh, maxTransforms);
  const weights = BLEND_GRIDS * width * zoom * height * zoom * 4;
  const big = Math.max(dec.maxStorageBufferBindingSize!, weights);
  return {
    maxStorageBuffersPerShaderStage: Math.max(dec.maxStorageBuffersPerShaderStage!, BLEND_STORAGE_BUFFERS),
    maxStorageBufferBindingSize: big,
    maxBufferSize: big,
    maxComputeInvocationsPerWorkgroup: Math.max(DECODE_WG, BLEND_WG) ** 2,
    maxComputeWorkgroupsPerDimension: Math.ceil(Math.max(sw, sh) / Math.min(DECODE_WG, BLEND_WG)),
  };
}
