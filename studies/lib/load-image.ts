/**
 * Load a study image from disk into a greyscale `src/core` Plane
 * (confidence-study R6.1). Node script only (studies/): imports Plane and the
 * BT.601 colour transform from src/core (allowed direction; never the reverse).
 *
 * Format support is deliberately isolated here so the pipeline can stay format-
 * agnostic and gracefully skip anything it cannot decode. Only PNG is supported
 * for M2 (a tiny, well-maintained pure-JS decoder, `pngjs`); other extensions
 * are reported as unsupported rather than throwing a confusing decode error.
 *
 * Pixels are converted RGB -> Y (luma) with `rgbToYCbCr` from src/core so the
 * greyscale plane matches the codec's own colour convention. Alpha is ignored.
 */

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { PNG } from "pngjs";
import { makePlane, rgbToYCbCr, type Plane } from "../../src/core/image";

/** Extensions this loader can decode. Lower-case, including the dot. */
const SUPPORTED_EXTENSIONS = new Set([".png"]);

/** True if `loadImagePlane` is able to decode a file with this name. */
export function isSupportedImage(path: string): boolean {
  return SUPPORTED_EXTENSIONS.has(extname(path).toLowerCase());
}

/**
 * Decode an image file into a greyscale (Y) plane. Returns `null` if the file
 * cannot be decoded (unsupported format or a decode error); the caller logs a
 * reason and skips the file (R1.3 / R6.3 upstream) rather than crashing.
 */
export function loadImagePlane(path: string): Plane | null {
  if (!isSupportedImage(path)) return null;
  let buffer: Buffer;
  try {
    buffer = readFileSync(path);
  } catch {
    return null;
  }
  let png: PNG;
  try {
    png = PNG.sync.read(buffer);
  } catch {
    return null;
  }
  const { width, height, data } = png; // data is RGBA, 4 bytes per pixel
  const y = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const r = data[i * 4]!;
    const g = data[i * 4 + 1]!;
    const b = data[i * 4 + 2]!;
    y[i] = rgbToYCbCr({ r, g, b }).y;
  }
  return makePlane(width, height, y);
}
