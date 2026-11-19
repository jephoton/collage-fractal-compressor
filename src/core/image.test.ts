import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  makePlane,
  downsample2x,
  clamp255,
  rgbToYCbCr,
  yCbCrToRgb,
  at,
} from "./image";

describe("makePlane", () => {
  it("creates a zeroed plane of the right size", () => {
    const p = makePlane(3, 2);
    expect(p.width).toBe(3);
    expect(p.height).toBe(2);
    expect(p.data.length).toBe(6);
    expect(Array.from(p.data)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("rejects non-positive or non-integer dimensions", () => {
    expect(() => makePlane(0, 4)).toThrow(RangeError);
    expect(() => makePlane(4, -1)).toThrow(RangeError);
    expect(() => makePlane(2.5, 4)).toThrow(RangeError);
  });

  it("rejects data of the wrong length", () => {
    expect(() => makePlane(2, 2, new Float32Array(3))).toThrow(RangeError);
  });
});

describe("clamp255", () => {
  it("clamps below 0 and above 255, passes through in range", () => {
    expect(clamp255(-5)).toBe(0);
    expect(clamp255(300)).toBe(255);
    expect(clamp255(128)).toBe(128);
  });
});

describe("downsample2x", () => {
  it("averages each 2x2 block", () => {
    // 2x2 input -> single pixel = mean.
    const p = makePlane(2, 2, new Float32Array([0, 100, 200, 100]));
    const out = downsample2x(p);
    expect(out.width).toBe(1);
    expect(out.height).toBe(1);
    expect(at(out, 0, 0)).toBeCloseTo(100, 10); // (0+100+200+100)/4
  });

  it("downsamples a 4x4 to 2x2 with correct block means", () => {
    // Row-major 4x4: value = row*10 + col
    const data = new Float32Array(16);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) data[y * 4 + x] = y * 10 + x;
    const out = downsample2x(makePlane(4, 4, data));
    // top-left block {0,1,10,11} mean = 5.5
    expect(at(out, 0, 0)).toBeCloseTo(5.5, 10);
    // top-right block {2,3,12,13} mean = 7.5
    expect(at(out, 1, 0)).toBeCloseTo(7.5, 10);
    // bottom-left block {20,21,30,31} mean = 25.5
    expect(at(out, 0, 1)).toBeCloseTo(25.5, 10);
  });

  it("rejects odd dimensions", () => {
    expect(() => downsample2x(makePlane(3, 2))).toThrow(RangeError);
    expect(() => downsample2x(makePlane(2, 3))).toThrow(RangeError);
  });
});

describe("RGB <-> YCbCr (BT.601)", () => {
  it("maps known colours", () => {
    // Pure white -> Y=255, Cb=Cr=128
    const w = rgbToYCbCr({ r: 255, g: 255, b: 255 });
    expect(w.y).toBeCloseTo(255, 3);
    expect(w.cb).toBeCloseTo(128, 3);
    expect(w.cr).toBeCloseTo(128, 3);
    // Black -> Y=0, Cb=Cr=128
    const k = rgbToYCbCr({ r: 0, g: 0, b: 0 });
    expect(k.y).toBeCloseTo(0, 3);
    expect(k.cb).toBeCloseTo(128, 3);
    expect(k.cr).toBeCloseTo(128, 3);
  });

  it("round-trips RGB -> YCbCr -> RGB within 1 level for all pixels", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        (r, g, b) => {
          const back = yCbCrToRgb(rgbToYCbCr({ r, g, b }));
          expect(Math.abs(back.r - r)).toBeLessThanOrEqual(1);
          expect(Math.abs(back.g - g)).toBeLessThanOrEqual(1);
          expect(Math.abs(back.b - b)).toBeLessThanOrEqual(1);
        },
      ),
    );
  });
});
