import { describe, it, expect } from "vitest";
import { mse, psnr, rms } from "./metrics";

describe("metrics", () => {
  it("mse is 0 for identical arrays", () => {
    const a = Float32Array.from([1, 2, 3, 4]);
    expect(mse(a, a.slice())).toBe(0);
  });

  it("mse computes the mean of squared differences", () => {
    const a = Float32Array.from([0, 0, 0, 0]);
    const b = Float32Array.from([2, 2, 2, 2]);
    expect(mse(a, b)).toBe(4); // each diff 2 -> 4
    expect(rms(a, b)).toBe(2);
  });

  it("psnr is Infinity for identical images and a fixed value otherwise", () => {
    const a = Float32Array.from([10, 20, 30, 40]);
    expect(psnr(a, a.slice())).toBe(Infinity);
    // MSE = 4 (from above), PSNR = 10 log10(255^2 / 4)
    const b = Float32Array.from([12, 22, 32, 42]);
    const expected = 10 * Math.log10((255 * 255) / 4);
    expect(psnr(a, b)).toBeCloseTo(expected, 6);
  });

  it("rejects mismatched or empty inputs", () => {
    expect(() => mse(Float32Array.from([1]), Float32Array.from([1, 2]))).toThrow(RangeError);
    expect(() => mse(new Float32Array(0), new Float32Array(0))).toThrow(RangeError);
  });
});
