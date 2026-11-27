import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { rgbToYCbCr, yCbCrToRgb, type Plane } from "./image";
import { checkColourSize, isGreyscale, planesToRgba, rgbaToPlanes, yccToRgb8 } from "./colour";

// Tests of src/core/colour.ts (colour spec, tasks 1.1 and 3.1). Fixtures are seeded or generated
// here, never PNG files, so the file runs in Node without the test images (R8.4).

const channel = fc.integer({ min: 0, max: 255 });

/** Even-sized RGBA image generator: width and height in {2, 4, 6, 8}. */
const rgbaImage = fc
  .tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }))
  .chain(([hw, hh]) => {
    const w = hw * 2;
    const h = hh * 2;
    return fc
      .array(fc.tuple(channel, channel, channel, channel), { minLength: w * h, maxLength: w * h })
      .map((px) => ({ w, h, rgba: Uint8ClampedArray.from(px.flat()) }));
  });

const greyImage = fc
  .tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }))
  .chain(([hw, hh]) => {
    const w = hw * 2;
    const h = hh * 2;
    return fc
      .array(fc.tuple(channel, channel), { minLength: w * h, maxLength: w * h })
      .map((px) => ({ w, h, rgba: Uint8ClampedArray.from(px.flatMap(([v, a]) => [v, v, v, a])) }));
  });

describe("full-size YCbCr round trip", () => {
  // Feature: colour, Property 1: full-size YCbCr round trip recovers RGB
  // **Validates: Requirements 1.5**
  it("[P] Property 1: yCbCrToRgb(rgbToYCbCr(c)) is within 0.1 grey levels of c", () => {
    fc.assert(
      fc.property(channel, channel, channel, (r, g, b) => {
        const back = yCbCrToRgb(rgbToYCbCr({ r, g, b }));
        expect(Math.abs(back.r - r)).toBeLessThan(0.1);
        expect(Math.abs(back.g - g)).toBeLessThan(0.1);
        expect(Math.abs(back.b - b)).toBeLessThan(0.1);
      }),
      { numRuns: 500 },
    );
  });

  // Observed maximum error over a 52^3 grid of the RGB cube (step 5): 1.5e-4 grey levels, so the
  // 0.1 bound has a margin of more than 600 times (recorded when the test was written).
  it("holds at the 8 corners of the RGB cube and along the grey axis (exhaustive)", () => {
    let worst = 0;
    for (const r of [0, 255]) {
      for (const g of [0, 255]) {
        for (const b of [0, 255]) {
          const back = yCbCrToRgb(rgbToYCbCr({ r, g, b }));
          worst = Math.max(worst, Math.abs(back.r - r), Math.abs(back.g - g), Math.abs(back.b - b));
        }
      }
    }
    for (let v = 0; v <= 255; v++) {
      const back = yCbCrToRgb(rgbToYCbCr({ r: v, g: v, b: v }));
      worst = Math.max(worst, Math.abs(back.r - v), Math.abs(back.g - v), Math.abs(back.b - v));
    }
    expect(worst).toBeLessThan(0.1);
  });
});

describe("rgbaToPlanes and planesToRgba", () => {
  // Feature: colour, Property 2: grey stays grey
  // **Validates: Requirements 1.4, 1.6**
  it("[P] Property 2: R = G = B images give Cb = Cr = 128, round-trip exactly and are greyscale", () => {
    fc.assert(
      fc.property(greyImage, ({ w, h, rgba }) => {
        const p = rgbaToPlanes(rgba, w, h);
        for (const v of p.cb.data) expect(Math.abs(v - 128)).toBeLessThan(1e-3);
        for (const v of p.cr.data) expect(Math.abs(v - 128)).toBeLessThan(1e-3);
        const back = planesToRgba(p);
        for (let i = 0; i < w * h; i++) {
          expect(back[4 * i]).toBe(rgba[4 * i]);
          expect(back[4 * i + 1]).toBe(rgba[4 * i + 1]);
          expect(back[4 * i + 2]).toBe(rgba[4 * i + 2]);
          expect(back[4 * i + 3]).toBe(255); // alpha is not kept
        }
        expect(isGreyscale(rgba)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  // Feature: colour, Property 3: chroma planes are 2 x 2 means of the full-size chroma
  // **Validates: Requirements 1.1, 1.7**
  it("[P] Property 3: sizes, range, Y from the formula, chroma = mean of each 2 x 2 block", () => {
    fc.assert(
      fc.property(rgbaImage, ({ w, h, rgba }) => {
        const p = rgbaToPlanes(rgba, w, h);
        expect([p.y.width, p.y.height]).toEqual([w, h]);
        expect([p.cb.width, p.cb.height]).toEqual([w / 2, h / 2]);
        expect([p.cr.width, p.cr.height]).toEqual([w / 2, h / 2]);
        const at = (x: number, y: number) => rgbToYCbCr({ r: rgba[4 * (y * w + x)]!, g: rgba[4 * (y * w + x) + 1]!, b: rgba[4 * (y * w + x) + 2]! });
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) expect(Math.abs(p.y.data[y * w + x]! - at(x, y).y)).toBeLessThan(1e-3);
        }
        for (let cy = 0; cy < h / 2; cy++) {
          for (let cx = 0; cx < w / 2; cx++) {
            const px = [at(2 * cx, 2 * cy), at(2 * cx + 1, 2 * cy), at(2 * cx, 2 * cy + 1), at(2 * cx + 1, 2 * cy + 1)];
            // mean of the four unclamped values, then clamped to the plane range (255.5 -> 255)
            const cb = Math.min(255, Math.max(0, px.reduce((s, c) => s + c.cb, 0) / 4));
            const cr = Math.min(255, Math.max(0, px.reduce((s, c) => s + c.cr, 0) / 4));
            expect(Math.abs(p.cb.data[cy * (w / 2) + cx]! - cb)).toBeLessThan(1e-3);
            expect(Math.abs(p.cr.data[cy * (w / 2) + cx]! - cr)).toBeLessThan(1e-3);
          }
        }
        for (const plane of [p.y, p.cb, p.cr] as Plane[]) {
          for (const v of plane.data) {
            expect(v).toBeGreaterThanOrEqual(0);
            expect(v).toBeLessThanOrEqual(255);
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  it("pure red, green and blue 2 x 2 images match hand-computed BT.601 values", () => {
    const solid = (r: number, g: number, b: number) => Uint8ClampedArray.from([r, g, b, 255, r, g, b, 255, r, g, b, 255, r, g, b, 255]);
    const red = rgbaToPlanes(solid(255, 0, 0), 2, 2);
    expect(red.y.data[0]).toBeCloseTo(0.299 * 255, 3);
    expect(red.cb.data[0]).toBeCloseTo(-0.168736 * 255 + 128, 3);
    expect(red.cr.data[0]).toBe(255); // 0.5 * 255 + 128 = 255.5, clamped to the plane range
    const green = rgbaToPlanes(solid(0, 255, 0), 2, 2);
    expect(green.y.data[0]).toBeCloseTo(0.587 * 255, 3);
    expect(green.cb.data[0]).toBeCloseTo(-0.331264 * 255 + 128, 3);
    expect(green.cr.data[0]).toBeCloseTo(-0.418688 * 255 + 128, 3);
    const blue = rgbaToPlanes(solid(0, 0, 255), 2, 2);
    expect(blue.y.data[0]).toBeCloseTo(0.114 * 255, 3);
    expect(blue.cb.data[0]).toBe(255); // 255.5 clamped
    expect(blue.cr.data[0]).toBeCloseTo(-0.081312 * 255 + 128, 3);
  });

  it("ignores alpha: the same colour with different alpha gives the same planes", () => {
    const a = rgbaToPlanes(Uint8ClampedArray.from([10, 200, 30, 255, 10, 200, 30, 255, 10, 200, 30, 255, 10, 200, 30, 255]), 2, 2);
    const b = rgbaToPlanes(Uint8ClampedArray.from([10, 200, 30, 0, 10, 200, 30, 7, 10, 200, 30, 128, 10, 200, 30, 1]), 2, 2);
    expect(Array.from(b.y.data)).toEqual(Array.from(a.y.data));
    expect(Array.from(b.cb.data)).toEqual(Array.from(a.cb.data));
    expect(Array.from(b.cr.data)).toEqual(Array.from(a.cr.data));
  });

  it("throws RangeError for odd sizes, a data length that does not match, and non-positive sizes", () => {
    expect(() => rgbaToPlanes(new Uint8ClampedArray(3 * 2 * 4), 3, 2)).toThrow(RangeError);
    expect(() => rgbaToPlanes(new Uint8ClampedArray(2 * 3 * 4), 2, 3)).toThrow(RangeError);
    expect(() => rgbaToPlanes(new Uint8ClampedArray(10), 2, 2)).toThrow(RangeError);
    expect(() => rgbaToPlanes(new Uint8ClampedArray(0), 0, 0)).toThrow(RangeError);
  });

  it("planesToRgba throws RangeError when the chroma planes are not half the luma size", () => {
    const p = rgbaToPlanes(new Uint8ClampedArray(4 * 4 * 4).fill(100), 4, 4);
    expect(() => planesToRgba({ y: p.y, cb: p.y, cr: p.cr })).toThrow(RangeError);
  });

  it("repeats each chroma value over its 2 x 2 block (pixel repetition)", () => {
    // Left half red, right half blue, 4 x 2 image: chroma is constant inside each 2 x 2 block.
    const rgba = new Uint8ClampedArray(4 * 2 * 4);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 4; x++) {
        const i = 4 * (y * 4 + x);
        const red = x < 2;
        rgba.set([red ? 255 : 0, 0, red ? 0 : 255, 255], i);
      }
    }
    const back = planesToRgba(rgbaToPlanes(rgba, 4, 2));
    expect(Array.from(back.slice(0, 4))).toEqual(Array.from(back.slice(4, 8))); // columns 0 and 1 equal
    expect(Array.from(back.slice(8, 12))).toEqual(Array.from(back.slice(12, 16)));
    expect(back[0]!).toBeGreaterThan(back[2]!); // reddish on the left
    expect(back[10]!).toBeGreaterThan(back[8]!); // bluish on the right
  });
});

describe("yccToRgb8", () => {
  it("rounds to the nearest integer and clamps out-of-gamut values", () => {
    expect(yccToRgb8(128, 128, 128)).toEqual([128, 128, 128]);
    // Y = 255 with strong red chroma overflows R and underflows G and B: clamped to [0, 255].
    const [r, g, b] = yccToRgb8(255, 0, 255);
    for (const v of [r, g, b]) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(255);
      expect(Number.isInteger(v)).toBe(true);
    }
    expect(yccToRgb8(0, 255, 0)[2]).toBe(Math.min(255, Math.max(0, Math.round(1.772 * 127))));
  });
});

describe("isGreyscale", () => {
  it("is true only when |R-G| and |G-B| are within the tolerance at every pixel (default 0)", () => {
    const px = (r: number, g: number, b: number) => Uint8ClampedArray.from([r, g, b, 255]);
    expect(isGreyscale(px(10, 10, 10))).toBe(true);
    expect(isGreyscale(px(10, 11, 10))).toBe(false);
    expect(isGreyscale(px(10, 10, 11))).toBe(false);
    // tolerance 8: just below, at and just above the boundary
    expect(isGreyscale(px(10, 17, 10), 8)).toBe(true);
    expect(isGreyscale(px(10, 18, 10), 8)).toBe(true);
    expect(isGreyscale(px(10, 19, 10), 8)).toBe(false);
    expect(isGreyscale(px(10, 10, 18), 8)).toBe(true);
    expect(isGreyscale(px(10, 10, 19), 8)).toBe(false);
  });

  it("one coloured pixel among grey ones makes the image colour", () => {
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < 16; i++) rgba.set([50, 50, 50, 255], 4 * i);
    expect(isGreyscale(rgba)).toBe(true);
    rgba.set([50, 60, 50, 255], 4 * 9);
    expect(isGreyscale(rgba)).toBe(false);
  });

  it("an empty image is greyscale (nothing disagrees)", () => {
    expect(isGreyscale(new Uint8ClampedArray(0))).toBe(true);
  });
});

describe("checkColourSize", () => {
  // Feature: colour, Property 4: size rule
  // **Validates: Requirements 1.3**
  // The minimum is 64, not 32: the quadtree needs each plane at least 2 * maxRange = 32, and chroma is
  // half size. The first version of the rule said 32; studies/colourstudy.test.ts exposed it.
  it("[P] Property 4: throws exactly when w or h is below 64 or not a multiple of 32", () => {
    fc.assert(
      fc.property(fc.integer({ min: -8, max: 600 }), fc.integer({ min: -8, max: 600 }), (w, h) => {
        const ok = w >= 64 && h >= 64 && w % 32 === 0 && h % 32 === 0;
        if (ok) expect(() => checkColourSize(w, h)).not.toThrow();
        else expect(() => checkColourSize(w, h)).toThrow(RangeError);
      }),
      { numRuns: 500 },
    );
  });

  it("names the size and the rule in the message; the boundary values 32, 63, 64, 65 and 96", () => {
    expect(() => checkColourSize(63, 64)).toThrow(/63x64/);
    expect(() => checkColourSize(63, 64)).toThrow(/multiple of 32/);
    expect(() => checkColourSize(32, 64)).toThrow(RangeError); // a multiple of 32, but chroma 16 is too small
    expect(() => checkColourSize(64, 64)).not.toThrow();
    expect(() => checkColourSize(65, 64)).toThrow(RangeError);
    expect(() => checkColourSize(96, 64)).not.toThrow();
    expect(() => checkColourSize(1.5, 64)).toThrow(RangeError);
    expect(() => checkColourSize(Number.NaN, 64)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Task 3.1: chroma settings, default switches and the colour window.
// ---------------------------------------------------------------------------

import { composeSO, DEFAULT_SETTINGS, domainMeans, EFFECT_IDS, type EffectId, type EffectSettings } from "./effects";
import { makePlane } from "./image";
import { decodeReal, toRealTransforms, type RealTransform } from "./realdecode";
import { mulberry32, syntheticEncoding } from "./synthetic";
import { ladderView } from "./ladder";
import { chromaSettings, colourWindow, DEFAULT_CHROMA_SWITCHES, type ChromaSwitches } from "./colour";

const seedArb = fc.integer({ min: 0, max: 0x7fffffff });

/** Mixed-size synthetic geometry with real s in [-sMax, sMax] and o in [-255, 255] (seeded). */
function realTs(width: number, height: number, seed: number, sMax: number): RealTransform[] {
  const enc = syntheticEncoding(width, height, seed, { forceMixed: true });
  const rnd = mulberry32(seed ^ 0x9e3779b9);
  return toRealTransforms(enc).map((t) => ({ ...t, s: (rnd() * 2 - 1) * sMax, o: (rnd() * 2 - 1) * 255 }));
}

function randomPlane(width: number, height: number, seed: number): Plane {
  const rnd = mulberry32(seed);
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i++) data[i] = Math.fround(rnd() * 255);
  return makePlane(width, height, data);
}

const switchesArb: fc.Arbitrary<ChromaSwitches> = fc.record({
  dream: fc.boolean(),
  abstraction: fc.boolean(),
  negative: fc.boolean(),
  kaleidoscope: fc.boolean(),
  shimmer: fc.boolean(),
});

const settingsArb: fc.Arbitrary<EffectSettings> = fc.record({
  lambda: fc.double({ min: -1, max: 1, noNaN: true }),
  negative: fc.double({ min: 0, max: 1, noNaN: true }),
  kaleidoscope: fc.integer({ min: 0, max: 7 }).map((v) => v as EffectSettings["kaleidoscope"]),
  shimmer: fc.record({
    on: fc.boolean(),
    amplitude: fc.double({ min: 0, max: 1, noNaN: true }),
    hz: fc.double({ min: 0, max: 3, noNaN: true }),
    seed: fc.integer({ min: 0, max: 1000 }),
  }),
});

describe("DEFAULT_CHROMA_SWITCHES", () => {
  it("has kaleidoscope on and the other four effects off (design D6, before the R9 judgement)", () => {
    expect(DEFAULT_CHROMA_SWITCHES).toEqual({ dream: false, abstraction: false, negative: false, kaleidoscope: true, shimmer: false });
    for (const id of EFFECT_IDS) expect(typeof DEFAULT_CHROMA_SWITCHES[id]).toBe("boolean");
  });
});

describe("chromaSettings", () => {
  // Feature: colour, Property 6: chroma settings are valid, faithful and neutral where switched off
  // **Validates: Requirements 3.2, 3.4**
  it("[P] Property 6: valid for composeSO; an enabled effect keeps the user's value; a disabled one is neutral", () => {
    fc.assert(
      fc.property(settingsArb, switchesArb, (s, sw) => {
        const c = chromaSettings(s, sw);
        // accepted by composeSO (validateSettings would throw RangeError otherwise)
        expect(() => composeSO([], new Float32Array(0), c, 0, 0.9)).not.toThrow();
        // lambda: dream half and abstraction half are separate switches
        if (s.lambda > 0) expect(c.lambda).toBe(sw.dream ? s.lambda : 0);
        else if (s.lambda < 0) expect(c.lambda).toBe(sw.abstraction ? s.lambda : 0);
        else expect(c.lambda).toBe(0);
        expect(c.negative).toBe(sw.negative ? s.negative : 0);
        expect(c.kaleidoscope).toBe(sw.kaleidoscope ? s.kaleidoscope : 0);
        expect(c.shimmer.on).toBe(sw.shimmer && s.shimmer.on);
        if (sw.shimmer) expect(c.shimmer).toEqual(s.shimmer);
      }),
      { numRuns: 200 },
    );
  });

  it("decision table: all 32 subsets of switches against a setting that uses every effect", () => {
    const all: EffectSettings = { lambda: 0.6, negative: 0.4, kaleidoscope: 4, shimmer: { on: true, amplitude: 0.5, hz: 0.5, seed: 1 } };
    const allAbs: EffectSettings = { ...all, lambda: -0.6 };
    for (let mask = 0; mask < 32; mask++) {
      const sw = Object.fromEntries(EFFECT_IDS.map((id, i) => [id, (mask & (1 << i)) !== 0])) as Record<EffectId, boolean>;
      const c = chromaSettings(all, sw);
      expect(c.lambda !== 0, `mask ${mask} dream`).toBe(sw.dream);
      expect(c.negative !== 0, `mask ${mask} negative`).toBe(sw.negative);
      expect(c.kaleidoscope !== 0, `mask ${mask} kaleidoscope`).toBe(sw.kaleidoscope);
      expect(c.shimmer.on, `mask ${mask} shimmer`).toBe(sw.shimmer);
      const a = chromaSettings(allAbs, sw);
      expect(a.lambda !== 0, `mask ${mask} abstraction`).toBe(sw.abstraction);
    }
  });
});

describe("a chroma plane with every switch off is untouched", () => {
  // Feature: colour, Property 7: all switches off means the chroma plane is untouched
  // **Validates: Requirements 3.3**
  it("[P] Property 7: composeSO with all-off chroma settings equals neutral and the transforms' own s and o", () => {
    const off: ChromaSwitches = { dream: false, abstraction: false, negative: false, kaleidoscope: false, shimmer: false };
    fc.assert(
      fc.property(fc.constantFrom(16, 32), fc.constantFrom(16, 32), seedArb, settingsArb, fc.double({ min: 0, max: 100, noNaN: true }), (w, h, seed, s, time) => {
        const sMax = 0.9;
        const ts = realTs(w, h, seed, sMax);
        const means = domainMeans(ts, randomPlane(w, h, seed + 1));
        const chroma = composeSO(ts, means, chromaSettings(s, off), time, sMax);
        const neutral = composeSO(ts, means, DEFAULT_SETTINGS, 0, sMax);
        expect(Array.from(chroma)).toEqual(Array.from(neutral));
        for (let i = 0; i < ts.length; i++) {
          expect(chroma[2 * i]).toBe(Math.fround(ts[i]!.s));
          expect(chroma[2 * i + 1]).toBeCloseTo(ts[i]!.o, 3);
        }
      }),
      { numRuns: 50 },
    );
  });
});

describe("colour keeps the contraction", () => {
  // Feature: colour, Property 8: colour keeps the contraction
  // **Validates: Requirements 3.5**
  it("[P] Property 8: every composed |s| <= sMax and one decode iteration does not expand the distance of two starts", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(16, 32),
        seedArb,
        settingsArb,
        switchesArb,
        fc.double({ min: 0.2, max: 0.95, noNaN: true }),
        fc.double({ min: 0, max: 50, noNaN: true }),
        (n, seed, settings, sw, sMax, time) => {
          const ts = realTs(n, n, seed, sMax);
          const means = domainMeans(ts, randomPlane(n, n, seed + 1));
          const so = composeSO(ts, means, chromaSettings(settings, sw), time, sMax);
          const composed = ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]! }));
          for (const t of composed) expect(Math.abs(t.s)).toBeLessThanOrEqual(sMax + 1e-6);
          const f = randomPlane(n, n, seed + 2);
          const g = randomPlane(n, n, seed + 3);
          let d0 = 0;
          for (let i = 0; i < f.data.length; i++) d0 = Math.max(d0, Math.abs(f.data[i]! - g.data[i]!));
          const a = decodeReal(n, n, composed, f, 1, 1);
          const b = decodeReal(n, n, composed, g, 1, 1);
          let d1 = 0;
          for (let i = 0; i < a.data.length; i++) d1 = Math.max(d1, Math.abs(a.data[i]! - b.data[i]!));
          expect(d1).toBeLessThanOrEqual((sMax + 1e-6) * d0 + 1e-3);
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("colourWindow", () => {
  /** A flat chroma encoding: every block has s = 0 and o = 128, as the encoder gives for a grey photo. */
  function flatChromaTs(n: number, seed: number): RealTransform[] {
    return realTs(n, n, seed, 0.9).map((t) => ({ ...t, s: 0, o: 128 }));
  }

  // Feature: colour, Property 11: grey colour windows are grey
  // **Validates: Requirements 4.4**
  it("[P] Property 11: Cb = Cr = 128 bases give R = G = B = round(luma window) at every pixel", () => {
    fc.assert(
      fc.property(
        seedArb,
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 64, max: 64 * 8 }),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 0, max: 200 }),
        (seed, L, outW, outH, z64, ox, oy) => {
          const ts = { y: realTs(32, 32, seed, 0.9), cb: flatChromaTs(16, seed + 1), cr: flatChromaTs(16, seed + 2) };
          const flat = (n: number) => makePlane(n, n, new Float32Array(n * n).fill(128));
          const bases = { y: randomPlane(32, 32, seed + 3), cb: flat(16), cr: flat(16) };
          const view = { L, ox, oy, outW, outH, z64 };
          const rgba = colourWindow({ bases, ts, view });
          const luma = ladderView(bases.y, ts.y, 32, 32, view);
          expect(rgba.length).toBe(outW * outH * 4);
          for (let i = 0; i < outW * outH; i++) {
            const g = Math.round(luma.data[i]!);
            expect(rgba[4 * i]).toBe(g);
            expect(rgba[4 * i + 1]).toBe(g);
            expect(rgba[4 * i + 2]).toBe(g);
            expect(rgba[4 * i + 3]).toBe(255);
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  // Feature: colour, Property 12: at level 0 the colour window equals the offline conversion
  // **Validates: Requirements 4.5, 4.6**
  it("[P] Property 12: at level 0, zoom 1 and an even origin the window equals the same region of planesToRgba", () => {
    fc.assert(
      fc.property(
        seedArb,
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 12 }),
        (seed, outW, outH, hx, hy) => {
          const rnd = mulberry32(seed);
          const rgba = new Uint8ClampedArray(32 * 32 * 4);
          for (let i = 0; i < rgba.length; i++) rgba[i] = i % 4 === 3 ? 255 : Math.floor(rnd() * 256);
          const planes = rgbaToPlanes(rgba, 32, 32);
          const full = planesToRgba(planes);
          const ox = 2 * hx;
          const oy = 2 * hy;
          fc.pre(ox + outW <= 32 && oy + outH <= 32);
          // At level 0 the ladder returns the base pixel, so any tiling geometry works.
          const ts = { y: realTs(32, 32, seed, 0.9), cb: realTs(16, 16, seed + 1, 0.9), cr: realTs(16, 16, seed + 2, 0.9) };
          const win = colourWindow({ bases: planes, ts, view: { L: 0, ox, oy, outW, outH, z64: 64 } });
          for (let j = 0; j < outH; j++) {
            for (let i = 0; i < outW; i++) {
              for (let c = 0; c < 4; c++) expect(win[4 * (j * outW + i) + c]).toBe(full[4 * ((oy + j) * 32 + ox + i) + c]);
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("throws RangeError when a chroma base is not half the luma size or the geometry does not match", () => {
    const planes = rgbaToPlanes(new Uint8ClampedArray(32 * 32 * 4).fill(90), 32, 32);
    const ts = { y: realTs(32, 32, 1, 0.9), cb: realTs(16, 16, 2, 0.9), cr: realTs(16, 16, 3, 0.9) };
    const view = { L: 0, ox: 0, oy: 0, outW: 2, outH: 2, z64: 64 };
    expect(() => colourWindow({ bases: { ...planes, cb: planes.y }, ts, view })).toThrow(RangeError);
    expect(() => colourWindow({ bases: planes, ts: { ...ts, cb: ts.y }, view })).toThrow(RangeError);
    expect(() => colourWindow({ bases: planes, ts, view: { ...view, shift: 1 } })).not.toThrow(); // the view's own shift is ignored
  });
});
