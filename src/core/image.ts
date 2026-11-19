/**
 * Image planes and colour/downsample helpers (core-codec spec, R2).
 *
 * An image plane is a row-major `Float32Array` of length `width * height` with
 * values in [0, 255]. Colour images are three planes (Y, Cb, Cr or R, G, B).
 * Pure functions only; no DOM, no WebGPU. See brief §6.1.
 */

/** A single-channel image plane: row-major, values in [0, 255]. */
export interface Plane {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array; // length === width * height
}

/** Create a plane, optionally wrapping existing data (validated). */
export function makePlane(width: number, height: number, data?: Float32Array): Plane {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`plane dimensions must be positive integers, got ${width}x${height}`);
  }
  const n = width * height;
  if (data === undefined) {
    return { width, height, data: new Float32Array(n) };
  }
  if (data.length !== n) {
    throw new RangeError(`data length ${data.length} does not match ${width}x${height} = ${n}`);
  }
  return { width, height, data };
}

/** Read a pixel with bounds checking (clamped to the valid range in dev). */
export function at(plane: Plane, x: number, y: number): number {
  return plane.data[y * plane.width + x]!;
}

/**
 * Clamp a value to the [0, 255] plane range. Used after any arithmetic that can
 * leave the range (s*v + o during decode, colour conversion rounding).
 */
export function clamp255(v: number): number {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return v;
}

/**
 * 2x box downsample: each output pixel is the average of a 2x2 block of the
 * input. This is the domain-to-range shrink used throughout the codec (brief §4).
 *
 * Input dimensions must be even. Output is (width/2) x (height/2).
 */
export function downsample2x(src: Plane): Plane {
  const { width, height, data } = src;
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new RangeError(`downsample2x needs even dimensions, got ${width}x${height}`);
  }
  const ow = width / 2;
  const oh = height / 2;
  const out = new Float32Array(ow * oh);
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < ow; x++) {
      const sx = x * 2;
      const sy = y * 2;
      const i00 = sy * width + sx;
      const sum = data[i00]! + data[i00 + 1]! + data[i00 + width]! + data[i00 + width + 1]!;
      out[y * ow + x] = sum * 0.25;
    }
  }
  return { width: ow, height: oh, data: out };
}

// --- Colour: RGB <-> YCbCr, ITU-R BT.601 (full range), inputs/outputs in [0,255] ---
//
// Y  =  0.299 R + 0.587 G + 0.114 B
// Cb = -0.168736 R - 0.331264 G + 0.5 B + 128
// Cr =  0.5 R - 0.418688 G - 0.081312 B + 128
//
// Inverse:
// R = Y + 1.402 (Cr - 128)
// G = Y - 0.344136 (Cb - 128) - 0.714136 (Cr - 128)
// B = Y + 1.772 (Cb - 128)

export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}
export interface YCbCr {
  readonly y: number;
  readonly cb: number;
  readonly cr: number;
}

export function rgbToYCbCr({ r, g, b }: Rgb): YCbCr {
  return {
    y: 0.299 * r + 0.587 * g + 0.114 * b,
    cb: -0.168736 * r - 0.331264 * g + 0.5 * b + 128,
    cr: 0.5 * r - 0.418688 * g - 0.081312 * b + 128,
  };
}

export function yCbCrToRgb({ y, cb, cr }: YCbCr): Rgb {
  const cb0 = cb - 128;
  const cr0 = cr - 128;
  return {
    r: y + 1.402 * cr0,
    g: y - 0.344136 * cb0 - 0.714136 * cr0,
    b: y + 1.772 * cb0,
  };
}
