/**
 * Photo sizing for the product (product-ui R1.3, R1.4; design D3). Pure.
 *
 * A dropped photo is scaled so its long side fits the backend's limit (never upscaled), then
 * centre-cropped so both sides are multiples of 32: the colour size rule (half-size chroma
 * planes of multiples of 16 for the quadtree). At most 31 pixels per side are lost. Sides below
 * 64 are rejected (a 32-pixel chroma plane is the smallest the quadtree accepts).
 */

export const GPU_LIMIT = 512;
export const CPU_LIMIT = 128;
export const MIN_SIDE = 64;
export const STEP = 32;

export type PrepResult =
  | {
      readonly ok: true;
      /** Output size, multiples of STEP. */
      readonly width: number;
      readonly height: number;
      /** Scale applied to the source before cropping (at most 1). */
      readonly scale: number;
      /** Crop offset in the scaled image (pixels). */
      readonly cropX: number;
      readonly cropY: number;
    }
  | { readonly ok: false; readonly reason: "too-small"; readonly minSide: number };

export function prepSize(width: number, height: number, limit: number): PrepResult {
  for (const [n, v] of [["width", width], ["height", height]] as const) {
    if (!Number.isInteger(v) || v < 1) throw new RangeError(`${n} must be a positive integer, got ${v}`);
  }
  if (limit !== GPU_LIMIT && limit !== CPU_LIMIT) throw new RangeError(`limit must be ${CPU_LIMIT} or ${GPU_LIMIT}, got ${limit}`);
  const M = Math.max(width, height);
  const L = Math.min(M, limit);
  const scale = L / M;
  // Sides in integer arithmetic: side · L / M can be exact (561 · 512 / 561 = 512) while
  // side · (L / M) lands just below it in floating point and loses a whole step (review, task 12).
  // Both products are exact integers, and a quotient of such integers within 1/(M·STEP) of an
  // integer is never rounded across it, so the floor is exact.
  const w = Math.floor((width * L) / (M * STEP)) * STEP;
  const h = Math.floor((height * L) / (M * STEP)) * STEP;
  if (w < MIN_SIDE || h < MIN_SIDE) return { ok: false, reason: "too-small", minSide: MIN_SIDE };
  // Crop offsets exactly as well: floor((side · L / M − kept) / 2) = floor((side · L − kept · M) / (2M)).
  const cropX = Math.floor((width * L - w * M) / (2 * M));
  const cropY = Math.floor((height * L - h * M) / (2 * M));
  return { ok: true, width: w, height: h, scale, cropX, cropY };
}
