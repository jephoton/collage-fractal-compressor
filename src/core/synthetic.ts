/**
 * Synthetic encodings with mixed block sizes (gpu-decoder spec, R2; design D12).
 *
 * Test support for mixed block sizes before the adaptive encoder (M5) exists.
 * The image is cut into 16x16 cells; each cell becomes one 16 block, four 8
 * blocks, or four 8 blocks of which some are split again into four 4 blocks.
 * Domains, isometries and quantised s/o codes are random but valid. Seeded and
 * deterministic. Not a real encoding: it does not approximate any image.
 */

import { DEFAULT_ENCODE_PARAMS, type Encoding, type Transform } from "./encoder";
import { DEFAULT_QUANT } from "./fit";
import type { Isometry } from "./isometry";

export interface SyntheticOptions {
  /** Guarantee more than one block size when the image has at least 2x2 cells. */
  readonly forceMixed?: boolean;
}

/** Small seeded PRNG (mulberry32): returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type CellPattern = "sixteen" | "eights" | "mixed";

export function syntheticEncoding(
  width: number,
  height: number,
  seed: number,
  options: SyntheticOptions = {},
): Encoding {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 16 || height < 16 || width % 16 !== 0 || height % 16 !== 0) {
    throw new RangeError(`synthetic size must be a multiple of 16 (at least 16), got ${width}x${height}`);
  }
  const rnd = mulberry32(seed);
  const int = (n: number): number => Math.floor(rnd() * n);
  const q = DEFAULT_QUANT;
  const sCodes = 1 << q.sBits;
  const oCodes = 1 << q.oBits;
  const canBig = width >= 32 && height >= 32; // a 16 block needs a 32x32 domain

  const transforms: Transform[] = [];
  const add = (rx: number, ry: number, size: number): void => {
    transforms.push({
      rx,
      ry,
      size,
      dx: int(width - 2 * size + 1),
      dy: int(height - 2 * size + 1),
      iso: int(8) as Isometry,
      sQ: int(sCodes),
      oQ: int(oCodes),
      collageRms: 0,
    });
  };

  const cols = width / 16;
  const rows = height / 16;
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      let pattern: CellPattern;
      if (options.forceMixed && canBig && cx === 0 && cy === 0) pattern = "sixteen";
      else if (options.forceMixed && canBig && cx === 1 && cy === 0) pattern = "eights";
      else {
        const r = int(3);
        pattern = r === 0 && canBig ? "sixteen" : r === 1 ? "eights" : "mixed";
      }
      const ox = cx * 16;
      const oy = cy * 16;
      if (pattern === "sixteen") {
        add(ox, oy, 16);
        continue;
      }
      for (let qy = 0; qy < 2; qy++) {
        for (let qx = 0; qx < 2; qx++) {
          const bx = ox + qx * 8;
          const by = oy + qy * 8;
          if (pattern === "mixed" && rnd() < 0.5) {
            for (let sy = 0; sy < 2; sy++) for (let sx = 0; sx < 2; sx++) add(bx + sx * 4, by + sy * 4, 4);
          } else {
            add(bx, by, 8);
          }
        }
      }
    }
  }

  return {
    width,
    height,
    channels: 1,
    params: { ...DEFAULT_ENCODE_PARAMS, minRange: 4, maxRange: 16, domainStride: 1, quant: q },
    transforms: [transforms],
  };
}

/**
 * Seeded synthetic RGBA image for colour tests (colour spec R8.4): a smooth diagonal gradient
 * between two seeded colours, a few saturated rectangles, and light per-pixel noise. Alpha is
 * 255. Deterministic. Not a photograph; it only has to exercise colour code with smooth areas,
 * hard colour edges and strong chroma.
 */
export function syntheticColour(width: number, height: number, seed: number): Uint8ClampedArray {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width % 2 !== 0 || height % 2 !== 0) {
    throw new RangeError(`synthetic colour size must be a positive even integer pair, got ${width}x${height}`);
  }
  const rnd = mulberry32(seed);
  const c0 = [rnd() * 255, rnd() * 255, rnd() * 255];
  const c1 = [rnd() * 255, rnd() * 255, rnd() * 255];
  // Saturated rectangles: one pure primary each so strong chroma is always present.
  const rects = [0, 1, 2].map((k) => {
    const rw = Math.max(2, Math.floor(width * (0.15 + rnd() * 0.2)));
    const rh = Math.max(2, Math.floor(height * (0.15 + rnd() * 0.2)));
    const x = Math.floor(rnd() * (width - rw + 1));
    const y = Math.floor(rnd() * (height - rh + 1));
    const colour = [0, 0, 0];
    colour[k] = 255;
    return { x, y, rw, rh, colour };
  });
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const t = (x / Math.max(1, width - 1) + y / Math.max(1, height - 1)) / 2;
      const px = [0, 1, 2].map((c) => c0[c]! + (c1[c]! - c0[c]!) * t);
      for (const r of rects) {
        if (x >= r.x && x < r.x + r.rw && y >= r.y && y < r.y + r.rh) {
          px[0] = r.colour[0]!;
          px[1] = r.colour[1]!;
          px[2] = r.colour[2]!;
        }
      }
      const o = 4 * (y * width + x);
      for (let c = 0; c < 3; c++) out[o + c] = Math.round(px[c]! + (rnd() - 0.5) * 6);
      out[o + 3] = 255;
    }
  }
  return out;
}
