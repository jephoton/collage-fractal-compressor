import { describe, it, expect } from "vitest";
import { makePlane } from "../../src/core/image";
import { bicubicUpscale } from "./bicubic";

describe("bicubicUpscale", () => {
  it("returns identical samples at k = 1 (the kernel interpolates)", () => {
    const src = makePlane(3, 2, Float32Array.from([10, 20, 30, 40, 50, 60]));
    const out = bicubicUpscale(src, 1);
    expect(out.width).toBe(3);
    expect(out.height).toBe(2);
    expect(Array.from(out.data)).toEqual([10, 20, 30, 40, 50, 60]);
  });

  it("produces the k-scaled dimensions", () => {
    const src = makePlane(4, 3);
    const out = bicubicUpscale(src, 2);
    expect(out.width).toBe(8);
    expect(out.height).toBe(6);
    expect(out.data.length).toBe(48);
  });

  it("reproduces a horizontal linear ramp as a near-linear ramp", () => {
    // Source row f(x) = 20 + 40*x over x = 0..5 (one row). Catmull-Rom
    // reproduces linear functions exactly in the interior, so interior output
    // samples lie on the same line f(X) = 20 + 40*((ox+0.5)/k - 0.5).
    const w = 6;
    const data = new Float32Array(w);
    for (let x = 0; x < w; x++) data[x] = 20 + 40 * x;
    const src = makePlane(w, 1, data);

    const k = 3;
    const out = bicubicUpscale(src, k);
    expect(out.width).toBe(w * k);
    expect(out.height).toBe(k); // a 1-row source upscales vertically too

    // The source is constant down the (single) column, so every output row is
    // identical; check the first output row. Interior samples (those whose 4
    // horizontal taps are all in-bounds) must match the exact linear value: a
    // tap window is in-bounds when x0-1 >= 0 and x0+2 <= w-1, i.e. the
    // continuous source x in [1, w-2].
    for (let ox = 0; ox < out.width; ox++) {
      const sx = (ox + 0.5) / k - 0.5;
      if (sx >= 1 && sx <= w - 2) {
        const expected = 20 + 40 * sx;
        expect(out.data[ox]!).toBeCloseTo(expected, 4);
      }
    }

    // The ramp is non-decreasing across the first row (monotone input stays
    // monotone).
    for (let ox = 1; ox < out.width; ox++) {
      expect(out.data[ox]!).toBeGreaterThanOrEqual(out.data[ox - 1]! - 1e-6);
    }
  });

  it("reproduces a vertical linear ramp in the interior", () => {
    const h = 6;
    const data = new Float32Array(h);
    for (let y = 0; y < h; y++) data[y] = 10 + 30 * y;
    const src = makePlane(1, h, data);

    const k = 2;
    const out = bicubicUpscale(src, k);
    expect(out.width).toBe(k);
    expect(out.height).toBe(h * k);

    for (let oy = 0; oy < out.height; oy++) {
      const sy = (oy + 0.5) / k - 0.5;
      if (sy >= 1 && sy <= h - 2) {
        const expected = 10 + 30 * sy;
        for (let ox = 0; ox < out.width; ox++) {
          expect(out.data[oy * out.width + ox]!).toBeCloseTo(expected, 4);
        }
      }
    }
  });

  it("clamps output into [0, 255]", () => {
    // A sharp step can overshoot under cubic convolution; result stays in range.
    const src = makePlane(4, 1, Float32Array.from([0, 0, 255, 255]));
    const out = bicubicUpscale(src, 4);
    for (const v of out.data) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(255);
    }
  });

  it("rejects a non-integer or sub-1 factor", () => {
    const src = makePlane(2, 2);
    expect(() => bicubicUpscale(src, 0)).toThrow(RangeError);
    expect(() => bicubicUpscale(src, 1.5)).toThrow(RangeError);
  });
});
