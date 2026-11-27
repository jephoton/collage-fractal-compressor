import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { CPU_LIMIT, GPU_LIMIT, MIN_SIDE, STEP, prepSize } from "./photoprep";

// product-ui task 1.1 (R1.3, R1.4; design D3).

describe("prepSize", () => {
  // Feature: product-ui, Property 1: photo sizing obeys the size rule
  // **Validates: Requirements 1.3, 1.4**
  it("[P] Property 1: multiples of 32, within the limit and the scaled source, crop inside, or a rejection exactly when a side < 64", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 6000 }), fc.integer({ min: 1, max: 6000 }), fc.constantFrom(CPU_LIMIT, GPU_LIMIT), (w, h, limit) => {
        const r = prepSize(w, h, limit);
        // Exact oracle in integers: side · min(M, limit) / M, floored to a multiple of STEP.
        const M = Math.max(w, h);
        const L = Math.min(M, limit);
        const sw = Math.floor((w * L) / (M * STEP)) * STEP;
        const sh = Math.floor((h * L) / (M * STEP)) * STEP;
        if (sw < MIN_SIDE || sh < MIN_SIDE) {
          expect(r).toEqual({ ok: false, reason: "too-small", minSide: MIN_SIDE });
          return;
        }
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect([r.width, r.height]).toEqual([sw, sh]);
        // A downscaled photo's long side is exactly the limit (512 and 128 are multiples of 32).
        if (M > limit) expect(Math.max(r.width, r.height)).toBe(limit);
        expect(r.width % STEP).toBe(0);
        expect(r.height % STEP).toBe(0);
        expect(r.width).toBeLessThanOrEqual(limit);
        expect(r.height).toBeLessThanOrEqual(limit);
        expect(r.scale).toBeLessThanOrEqual(1);
        expect(r.width).toBeLessThanOrEqual(w * r.scale + 1e-9);
        expect(r.height).toBeLessThanOrEqual(h * r.scale + 1e-9);
        // at most one STEP is lost per side, and the crop is centred inside the scaled image
        expect(w * r.scale - r.width).toBeLessThan(STEP + 1e-9);
        expect(h * r.scale - r.height).toBeLessThan(STEP + 1e-9);
        expect(r.cropX).toBeGreaterThanOrEqual(0);
        expect(r.cropY).toBeGreaterThanOrEqual(0);
        expect(r.cropX + r.width).toBeLessThanOrEqual(w * r.scale + 1e-9);
        expect(r.cropY + r.height).toBeLessThanOrEqual(h * r.scale + 1e-9);
      }),
      { numRuns: 1000 },
    );
  });

  it("boundary values of the minimum side: 63 and 95 reject or round down, 64 and 96 keep", () => {
    expect(prepSize(63, 300, GPU_LIMIT)).toMatchObject({ ok: false, reason: "too-small" });
    expect(prepSize(64, 300, GPU_LIMIT)).toMatchObject({ ok: true, width: 64, height: 288 });
    expect(prepSize(95, 95, GPU_LIMIT)).toMatchObject({ ok: true, width: 64, height: 64 });
    expect(prepSize(96, 96, GPU_LIMIT)).toMatchObject({ ok: true, width: 96, height: 96 });
  });

  it("the limit: 512 and 513 on the GPU limit, 128 and 129 on the CPU limit", () => {
    expect(prepSize(512, 512, GPU_LIMIT)).toMatchObject({ ok: true, width: 512, height: 512, scale: 1 });
    expect(prepSize(513, 513, GPU_LIMIT)).toMatchObject({ ok: true, width: 512, height: 512 });
    expect(prepSize(128, 128, CPU_LIMIT)).toMatchObject({ ok: true, width: 128, height: 128, scale: 1 });
    expect(prepSize(129, 129, CPU_LIMIT)).toMatchObject({ ok: true, width: 128, height: 128 });
  });

  it("float rounding does not lose a step (review, task 12): 561 wide gives 512, 161 wide gives 128", () => {
    expect(prepSize(561, 300, GPU_LIMIT)).toMatchObject({ ok: true, width: 512 });
    expect(prepSize(161, 100, CPU_LIMIT)).toMatchObject({ ok: true, width: 128 });
  });

  it("never upscales: a 100 x 100 photo becomes 96 x 96 at scale 1, cropped by 2 pixels", () => {
    expect(prepSize(100, 100, GPU_LIMIT)).toEqual({ ok: true, width: 96, height: 96, scale: 1, cropX: 2, cropY: 2 });
  });

  it("keeps the aspect of a 4000 x 3000 photo within one step: 512 x 384", () => {
    expect(prepSize(4000, 3000, GPU_LIMIT)).toMatchObject({ ok: true, width: 512, height: 384 });
  });

  it("throws RangeError for non-positive or non-integer sizes and an invalid limit", () => {
    for (const [w, h, l] of [[0, 10, 512], [10, -1, 512], [1.5, 10, 512], [10, 10, 0], [10, 10, 100]] as const) {
      expect(() => prepSize(w, h, l)).toThrow(RangeError);
    }
  });
});
