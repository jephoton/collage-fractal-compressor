import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { downsample2x, makePlane } from "../core/image";
import { compareWithTolerance, expectedDomainStats, expectedRangeStats } from "./statscheck";

describe("statscheck", () => {
  it("constant plane gives zero centred sums and the constant mean", () => {
    const p = makePlane(32, 32, new Float32Array(32 * 32).fill(77));
    for (const stats of [expectedDomainStats(p, 8), expectedRangeStats(p)]) {
      for (let i = 0; i < stats.length; i += 2) {
        expect(stats[i]).toBe(77);
        expect(stats[i + 1]).toBe(0);
      }
    }
  });

  it("domain stats follow the CPU's shrunk domains in raster order", () => {
    const data = new Float32Array(32 * 32);
    for (let i = 0; i < data.length; i++) data[i] = (i * 37) % 256;
    const p = makePlane(32, 32, data);
    const half = downsample2x(p);
    const stats = expectedDomainStats(p, 8);
    // 32x32, stride 8: 3x3 domains; domain 4 is at (8, 8) -> half window (4, 4).
    expect(stats.length).toBe(9 * 2);
    let sum = 0;
    for (let j = 0; j < 64; j++) sum += half.data[(4 + Math.floor(j / 8)) * 16 + 4 + (j % 8)]!;
    expect(stats[8]).toBeCloseTo(sum / 64, 12);
  });

  it("compareWithTolerance passes within and fails outside the tolerance", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e6, noNaN: true }), (e) => {
        const tol = 1e-4 + 1e-5 * e;
        expect(compareWithTolerance([e + 0.5 * tol], [e], 1e-4, 1e-5).ok).toBe(true);
        expect(compareWithTolerance([e + 2 * tol], [e], 1e-4, 1e-5).ok).toBe(false);
      }),
    );
  });
});
