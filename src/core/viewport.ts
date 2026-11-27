// Viewport maths for the zoom view (effects spec, design "src/core/viewport.ts", D10).
// Pure and deterministic. The visible rectangle is outW/z by outH/z photo pixels,
// centred on (cx, cy), and the centre is clamped so the rectangle lies inside the photo.

export const BASE_ZOOM = 1;
export const LEVEL_MAX = 10;
export const ZOOM_MAX = BASE_ZOOM * 2 ** LEVEL_MAX;
export const MAX_VIEW = 4096;

export interface View {
  readonly zoom: number;
  readonly cx: number;
  readonly cy: number;
}

function checkPhoto(width: number, height: number): void {
  if (!Number.isInteger(width) || width < 1) throw new RangeError(`width must be a positive integer, got ${width}`);
  if (!Number.isInteger(height) || height < 1) throw new RangeError(`height must be a positive integer, got ${height}`);
}

function checkOut(outW: number, outH: number): void {
  if (!Number.isInteger(outW) || outW < 1 || outW > MAX_VIEW) {
    throw new RangeError(`outW must be an integer in [1, ${MAX_VIEW}], got ${outW}`);
  }
  if (!Number.isInteger(outH) || outH < 1 || outH > MAX_VIEW) {
    throw new RangeError(`outH must be an integer in [1, ${MAX_VIEW}], got ${outH}`);
  }
}

function clampRange(v: number, lo: number, hi: number): number {
  // When the rectangle is larger than the photo (lo > hi), centre it.
  if (lo > hi) return (lo + hi) / 2;
  return Math.min(hi, Math.max(lo, v));
}

/** Clamp zoom into [1, ZOOM_MAX] and the centre so the visible rectangle lies inside the photo. */
export function clampView(view: View, width: number, height: number, outW: number, outH: number): View {
  checkPhoto(width, height);
  checkOut(outW, outH);
  const zoom = Math.min(ZOOM_MAX, Math.max(BASE_ZOOM, view.zoom));
  const hx = outW / (2 * zoom);
  const hy = outH / (2 * zoom);
  return {
    zoom,
    cx: clampRange(view.cx, hx, width - hx),
    cy: clampRange(view.cy, hy, height - hy),
  };
}

/** Multiply the zoom by `factor`, keeping the photo point under `anchor` (output pixels) fixed unless clamped. */
export function zoomAt(
  view: View,
  factor: number,
  anchor: { x: number; y: number },
  width: number,
  height: number,
  outW: number,
  outH: number,
): View {
  checkPhoto(width, height);
  checkOut(outW, outH);
  const z1 = Math.min(ZOOM_MAX, Math.max(BASE_ZOOM, view.zoom * factor));
  const ax = anchor.x - outW / 2;
  const ay = anchor.y - outH / 2;
  const px = view.cx + ax / view.zoom;
  const py = view.cy + ay / view.zoom;
  return clampView({ zoom: z1, cx: px - ax / z1, cy: py - ay / z1 }, width, height, outW, outH);
}

/** Move the view by a screen-pixel offset (the content follows the pointer). */
export function panBy(
  view: View,
  dxScreen: number,
  dyScreen: number,
  width: number,
  height: number,
  outW: number,
  outH: number,
): View {
  checkPhoto(width, height);
  checkOut(outW, outH);
  return clampView(
    { zoom: view.zoom, cx: view.cx + dxScreen / view.zoom, cy: view.cy + dyScreen / view.zoom },
    width,
    height,
    outW,
    outH,
  );
}

/** Smallest L >= 0 with BASE_ZOOM * 2^L >= z, for z in [1, ZOOM_MAX] (out-of-range z is clamped). */
export function scaleLevelFor(z: number): number {
  const target = Math.min(ZOOM_MAX, Math.max(BASE_ZOOM, z));
  let L = 0;
  while (BASE_ZOOM * 2 ** L < target) L++;
  return L;
}

/** z in sixty-fourths, the integer used by viewSampleOffset. */
export function toZ64(z: number): number {
  return Math.round(z * 64);
}

/** Integer-only sampling (D10): floor((2i + 1) * K * 32 / z64). */
export function viewSampleOffset(i: number, K: number, z64: number): number {
  return Math.floor(((2 * i + 1) * K * 32) / z64);
}

/** K-scale pixel origin of the visible rectangle (integers, computed on the host). */
export function viewOrigin(view: View, K: number, outW: number, outH: number): { ox: number; oy: number } {
  checkOut(outW, outH);
  const ox = Math.round((view.cx - outW / (2 * view.zoom)) * K);
  const oy = Math.round((view.cy - outH / (2 * view.zoom)) * K);
  return { ox, oy };
}
