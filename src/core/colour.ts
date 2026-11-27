/**
 * Colour planes (colour spec, M6b; design D1, D2, D6).
 *
 * A colour photo is coded as three greyscale planes, as in JPEG 4:2:0: Y at full size and
 * Cb, Cr at half size, BT.601 full range. Each plane then goes through the existing grey
 * codec on its own (a chroma block is a shrunk copy of somewhere else in the chroma plane).
 *
 * Pure, deterministic, imports only from src/core.
 */

import type { EffectId, EffectSettings } from "./effects";
import type { Encoding } from "./encoder";
import { clamp255, downsample2x, makePlane, rgbToYCbCr, yCbCrToRgb, type Plane } from "./image";
import { ladderView, type LadderViewParams } from "./ladder";
import type { RealTransform } from "./realdecode";

/** Y at full size, Cb and Cr at half the width and height (4:2:0). */
export interface ColourPlanes {
  readonly y: Plane;
  readonly cb: Plane;
  readonly cr: Plane;
}

/** Three one-channel encodings, one per plane, each at its own plane size (design D1). */
export interface ColourEncoding {
  /** Luma size; Cb and Cr encodings are (width / 2) x (height / 2). */
  readonly width: number;
  readonly height: number;
  readonly y: Encoding;
  readonly cb: Encoding;
  readonly cr: Encoding;
}

/** The multiple a colour image side must be, and its smallest side (design D2). */
export const COLOUR_SIZE_MULTIPLE = 32;
export const COLOUR_SIZE_MIN = 64;

/**
 * A colour image must have luma sizes that are multiples of 32 and at least 64. The chroma
 * planes are half size, and the quadtree needs each plane to be a multiple of the largest range
 * block (16) and at least two of them (32, so a 16 block has a domain). Half of 64 is 32.
 */
export function checkColourSize(width: number, height: number): void {
  const ok =
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= COLOUR_SIZE_MIN &&
    height >= COLOUR_SIZE_MIN &&
    width % COLOUR_SIZE_MULTIPLE === 0 &&
    height % COLOUR_SIZE_MULTIPLE === 0;
  if (!ok) {
    throw new RangeError(
      `a colour image must be at least 64x64 with width and height a multiple of 32 (chroma is half size and needs room for 16-pixel blocks and their 32-pixel domains), got ${width}x${height}`,
    );
  }
}

/**
 * True when every pixel has |R-G| <= tolerance and |G-B| <= tolerance (alpha ignored), so a
 * grey photo can stay on the one-plane path (design D7). `rgba` holds R, G, B, A per pixel.
 */
export function isGreyscale(rgba: ArrayLike<number>, tolerance = 0): boolean {
  for (let i = 0; i + 2 < rgba.length; i += 4) {
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    if (Math.abs(r - g) > tolerance || Math.abs(g - b) > tolerance) return false;
  }
  return true;
}

/**
 * RGBA to Colour_Planes. Y = BT.601 luma at full size. Cb and Cr are converted at full size
 * and reduced by the 2 x 2 box average (`downsample2x`). Alpha is ignored. Width and height
 * must be even; the size rule for the whole pipeline is `checkColourSize`.
 */
export function rgbaToPlanes(rgba: ArrayLike<number>, width: number, height: number): ColourPlanes {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width % 2 !== 0 || height % 2 !== 0) {
    throw new RangeError(`colour planes need a positive even size, got ${width}x${height}`);
  }
  if (rgba.length !== width * height * 4) {
    throw new RangeError(`rgba length ${rgba.length} does not match ${width}x${height}x4 = ${width * height * 4}`);
  }
  const n = width * height;
  const y = new Float32Array(n);
  const cb = new Float32Array(n);
  const cr = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const c = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! });
    // Y is always inside [0, 255]. Cb and Cr can reach 255.5 (pure blue, pure red), so they are
    // averaged first and clamped once afterwards: the mean of the unclamped values is closer
    // to the truth than the mean of clamped ones.
    y[i] = c.y;
    cb[i] = c.cb;
    cr[i] = c.cr;
  }
  const clampPlane = (p: Plane): Plane => makePlane(p.width, p.height, p.data.map(clamp255));
  return {
    y: makePlane(width, height, y.map(clamp255)),
    cb: clampPlane(downsample2x(makePlane(width, height, cb))),
    cr: clampPlane(downsample2x(makePlane(width, height, cr))),
  };
}

/** One pixel YCbCr to 8-bit RGB: BT.601 inverse, clamp to [0, 255], round to nearest. */
export function yccToRgb8(y: number, cb: number, cr: number): readonly [number, number, number] {
  const c = yCbCrToRgb({ y, cb, cr });
  return [Math.round(clamp255(c.r)), Math.round(clamp255(c.g)), Math.round(clamp255(c.b))];
}

/**
 * Colour_Planes to RGBA, alpha 255. Each chroma value is repeated over its 2 x 2 block
 * (pixel repetition, design D3), then converted with `yccToRgb8`.
 */
export function planesToRgba(p: ColourPlanes): Uint8ClampedArray {
  const { width, height } = p.y;
  for (const [name, c] of [["cb", p.cb], ["cr", p.cr]] as const) {
    if (c.width * 2 !== width || c.height * 2 !== height) {
      throw new RangeError(`${name} plane is ${c.width}x${c.height}, expected ${width / 2}x${height / 2} for a ${width}x${height} luma plane`);
    }
  }
  const out = new Uint8ClampedArray(width * height * 4);
  const cw = p.cb.width;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const ci = (y >> 1) * cw + (x >> 1);
      const [r, g, b] = yccToRgb8(p.y.data[y * width + x]!, p.cb.data[ci]!, p.cr.data[ci]!);
      const o = 4 * (y * width + x);
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = 255;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Effects on chroma planes (design D6)
// ---------------------------------------------------------------------------

/** Per effect: does it also apply to the Cb and Cr planes? Luma always gets the user's settings. */
export type ChromaSwitches = Readonly<Record<EffectId, boolean>>;

/**
 * Defaults before the by-eye judgement of task 14 (decision 0011): kaleidoscope on, because a
 * block flip on Y alone would leave the chroma unflipped; the contrast effects act on Y only.
 */
export const DEFAULT_CHROMA_SWITCHES: ChromaSwitches = {
  dream: false,
  abstraction: false,
  negative: false,
  kaleidoscope: true,
  shimmer: false,
};

/**
 * The settings a chroma plane receives: an effect whose switch is off gets its neutral value
 * (lambda 0, negative 0, kaleidoscope 0, shimmer off). Dream (lambda > 0) and abstraction
 * (lambda < 0) are two halves of one control with two switches.
 */
export function chromaSettings(s: EffectSettings, sw: ChromaSwitches): EffectSettings {
  const lambda = s.lambda > 0 ? (sw.dream ? s.lambda : 0) : s.lambda < 0 ? (sw.abstraction ? s.lambda : 0) : 0;
  return {
    lambda,
    negative: sw.negative ? s.negative : 0,
    kaleidoscope: sw.kaleidoscope ? s.kaleidoscope : 0,
    shimmer: sw.shimmer ? s.shimmer : { ...s.shimmer, on: false },
  };
}

// ---------------------------------------------------------------------------
// The colour window: the CPU specification of what the screen shows (design D3, algorithms)
// ---------------------------------------------------------------------------

export interface ColourWindowInput {
  /** Decoded base images at zoom 1: Y at (W, H), Cb and Cr at (W / 2, H / 2). */
  readonly bases: ColourPlanes;
  /** Each plane's own transforms (tiling its own plane). */
  readonly ts: {
    readonly y: readonly RealTransform[];
    readonly cb: readonly RealTransform[];
    readonly cr: readonly RealTransform[];
  };
  /** Luma view parameters (ox, oy, z64 in luma units). Any `shift` here is ignored. */
  readonly view: LadderViewParams;
}

/**
 * RGBA window (outW x outH) of the colour image: the luma window from `ladderView` (shift 0)
 * and each chroma window from `ladderView` with shift 1, converted with `yccToRgb8`.
 */
export function colourWindow(input: ColourWindowInput): Uint8ClampedArray {
  const { bases, ts, view } = input;
  const { width, height } = bases.y;
  for (const [name, c] of [["cb", bases.cb], ["cr", bases.cr]] as const) {
    if (c.width * 2 !== width || c.height * 2 !== height) {
      throw new RangeError(`${name} base is ${c.width}x${c.height}, expected ${width / 2}x${height / 2} for a ${width}x${height} luma base`);
    }
  }
  const y = ladderView(bases.y, ts.y, width, height, { ...view, shift: 0 });
  const cb = ladderView(bases.cb, ts.cb, bases.cb.width, bases.cb.height, { ...view, shift: 1 });
  const cr = ladderView(bases.cr, ts.cr, bases.cr.width, bases.cr.height, { ...view, shift: 1 });
  const out = new Uint8ClampedArray(view.outW * view.outH * 4);
  for (let i = 0; i < view.outW * view.outH; i++) {
    const [r, g, b] = yccToRgb8(y.data[i]!, cb.data[i]!, cr.data[i]!);
    out[4 * i] = r;
    out[4 * i + 1] = g;
    out[4 * i + 2] = b;
    out[4 * i + 3] = 255;
  }
  return out;
}
