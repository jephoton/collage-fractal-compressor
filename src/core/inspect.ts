/**
 * Block inspection (effects spec R14.1, R14.2).
 *
 * Which block produced canvas pixel (x, y) at scale = 2^L? The same block lookup as the
 * first step of the `ladderPixel` walk: cell = floor(coord / (4 * scale)) in the 4 x 4
 * range cell map. The photo width is derived from the transforms (max of rx + size), since
 * the range blocks tile the photo.
 *
 * Pure; imports only from src/core.
 */

import type { Isometry } from "./isometry";
import type { RealTransform } from "./realdecode";

export interface InspectRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface InspectResult {
  /** Index of the covering transform in `ts`. */
  readonly index: number;
  /** Range block in canvas pixels at the given scale. */
  readonly range: InspectRect;
  /** Domain block in photo pixels (side 2 * size). */
  readonly domain: InspectRect;
  readonly iso: Isometry;
  readonly s: number;
  readonly o: number;
}

/** The transform covering canvas pixel (x, y) at `scale` (= 2^L), with its range and domain rectangles. */
export function inspectPixel(
  ts: readonly RealTransform[],
  cellMap: Uint32Array,
  x: number,
  y: number,
  scale: number,
): InspectResult {
  let width = 0;
  for (const t of ts) width = Math.max(width, t.rx + t.size);
  const cols = width / 4;
  const index = cellMap[Math.floor(y / (4 * scale)) * cols + Math.floor(x / (4 * scale))]!;
  const t = ts[index]!;
  return {
    index,
    range: { x: t.rx * scale, y: t.ry * scale, w: t.size * scale, h: t.size * scale },
    domain: { x: t.dx, y: t.dy, w: 2 * t.size, h: 2 * t.size },
    iso: t.iso,
    s: t.s,
    o: t.o,
  };
}
