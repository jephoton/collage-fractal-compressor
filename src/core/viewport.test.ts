import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  BASE_ZOOM,
  LEVEL_MAX,
  MAX_VIEW,
  ZOOM_MAX,
  clampView,
  panBy,
  scaleLevelFor,
  toZ64,
  viewOrigin,
  viewSampleOffset,
  zoomAt,
  type View,
} from "./viewport";

// Visible rectangle half-sizes in photo pixels (design: outW/z by outH/z, centred on (cx, cy)).
const half = (v: View, outW: number, outH: number) => ({ hx: outW / (2 * v.zoom), hy: outH / (2 * v.zoom) });

/** Photo and output sizes with the output no larger than the photo, so the view fits at z = 1. */
const sizes = fc
  .record({
    width: fc.integer({ min: 16, max: 512 }),
    height: fc.integer({ min: 16, max: 512 }),
  })
  .chain(({ width, height }) =>
    fc.record({
      width: fc.constant(width),
      height: fc.constant(height),
      outW: fc.integer({ min: 1, max: Math.floor(width / 2) }),
      outH: fc.integer({ min: 1, max: Math.floor(height / 2) }),
    }),
  );

/** A view that is already clamped, with at least `margin` photo pixels of slack on every side. */
function interiorView(
  s: { width: number; height: number; outW: number; outH: number },
  zoom: number,
  u: number,
  v: number,
  margin: number,
): View {
  const hx = s.outW / (2 * zoom);
  const hy = s.outH / (2 * zoom);
  const loX = hx + margin;
  const hiX = s.width - hx - margin;
  const loY = hy + margin;
  const hiY = s.height - hy - margin;
  return { zoom, cx: loX + u * (hiX - loX), cy: loY + v * (hiY - loY) };
}

const unit = fc.double({ min: 0, max: 1, noNaN: true });

describe("constants", () => {
  it("define the zoom ladder bounds", () => {
    expect(BASE_ZOOM).toBe(1);
    expect(LEVEL_MAX).toBe(10);
    expect(ZOOM_MAX).toBe(BASE_ZOOM * 2 ** LEVEL_MAX);
    expect(MAX_VIEW).toBe(4096);
  });
});

describe("scaleLevelFor", () => {
  it("Feature: effects, Property 13: the level is the smallest L with BASE_ZOOM * 2^L >= z", () => {
    // **Validates: Requirements 8.2**
    fc.assert(
      fc.property(fc.double({ min: 1, max: ZOOM_MAX, noNaN: true }), (z) => {
        const L = scaleLevelFor(z);
        const K = BASE_ZOOM * 2 ** L;
        expect(Number.isInteger(L)).toBe(true);
        expect(L).toBeGreaterThanOrEqual(0);
        expect(L).toBeLessThanOrEqual(LEVEL_MAX);
        expect(K).toBeGreaterThanOrEqual(z);
        if (L > 0) expect(K / 2).toBeLessThan(z);
      }),
      { numRuns: 200 },
    );
  });

  it("returns exact levels at powers of two and the next level just above", () => {
    expect(scaleLevelFor(1)).toBe(0);
    expect(scaleLevelFor(2)).toBe(1);
    expect(scaleLevelFor(2.0001)).toBe(2);
    expect(scaleLevelFor(4)).toBe(2);
    expect(scaleLevelFor(ZOOM_MAX)).toBe(LEVEL_MAX);
  });
});

describe("clampView, zoomAt, panBy", () => {
  it("Feature: effects, Property 14: zoomAt keeps the anchor fixed unless clamped, and returns a clamped view", () => {
    // **Validates: Requirements 8.1, 8.3**
    fc.assert(
      fc.property(
        sizes,
        fc.double({ min: 1, max: 64, noNaN: true }),
        unit,
        unit,
        fc.double({ min: 0.25, max: 4, noNaN: true }),
        unit,
        unit,
        (s, z0, u, v, factor, au, av) => {
          const view = interiorView(s, z0, u, v, 0);
          const anchor = { x: au * s.outW, y: av * s.outH };
          const z1 = z0 * factor;
          fc.pre(z1 >= 1 && z1 <= ZOOM_MAX);
          const out = zoomAt(view, factor, anchor, s.width, s.height, s.outW, s.outH);
          // Result is clamped: clampView leaves it unchanged.
          const again = clampView(out, s.width, s.height, s.outW, s.outH);
          expect(again.zoom).toBeCloseTo(out.zoom, 9);
          expect(again.cx).toBeCloseTo(out.cx, 6);
          expect(again.cy).toBeCloseTo(out.cy, 6);
          expect(out.zoom).toBeCloseTo(z1, 9);
          // Photo point under the anchor before and after.
          const px = view.cx + (anchor.x - s.outW / 2) / view.zoom;
          const py = view.cy + (anchor.y - s.outH / 2) / view.zoom;
          const wantCx = px - (anchor.x - s.outW / 2) / z1;
          const wantCy = py - (anchor.y - s.outH / 2) / z1;
          const h = half({ zoom: z1, cx: 0, cy: 0 }, s.outW, s.outH);
          const eps = 1e-6;
          const inside =
            wantCx >= h.hx + eps && wantCx <= s.width - h.hx - eps && wantCy >= h.hy + eps && wantCy <= s.height - h.hy - eps;
          if (inside) {
            const qx = out.cx + (anchor.x - s.outW / 2) / out.zoom;
            const qy = out.cy + (anchor.y - s.outH / 2) / out.zoom;
            expect(Math.abs(qx - px)).toBeLessThan(1e-6);
            expect(Math.abs(qy - py)).toBeLessThan(1e-6);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("Feature: effects, Property 14: panBy returns a clamped view and a round trip restores the centre", () => {
    // **Validates: Requirements 8.1, 8.4**
    fc.assert(
      fc.property(
        sizes,
        fc.double({ min: 1, max: 64, noNaN: true }),
        unit,
        unit,
        fc.double({ min: -1, max: 1, noNaN: true }),
        fc.double({ min: -1, max: 1, noNaN: true }),
        fc.double({ min: -5000, max: 5000, noNaN: true }),
        fc.double({ min: -5000, max: 5000, noNaN: true }),
        (s, z, u, v, fx, fy, bigX, bigY) => {
          // Any offset gives a clamped view.
          const any = panBy(interiorView(s, z, u, v, 0), bigX, bigY, s.width, s.height, s.outW, s.outH);
          const h = half(any, s.outW, s.outH);
          expect(any.zoom).toBeCloseTo(z, 9);
          expect(any.cx).toBeGreaterThanOrEqual(h.hx - 1e-9);
          expect(any.cx).toBeLessThanOrEqual(s.width - h.hx + 1e-9);
          expect(any.cy).toBeGreaterThanOrEqual(h.hy - 1e-9);
          expect(any.cy).toBeLessThanOrEqual(s.height - h.hy + 1e-9);

          // Small offsets from a view with slack never clamp, so the round trip is exact.
          const view = interiorView(s, z, u, v, 1);
          const dx = fx * z * 0.9; // |dx| / z <= 0.9 photo pixels < margin
          const dy = fy * z * 0.9;
          const there = panBy(view, dx, dy, s.width, s.height, s.outW, s.outH);
          const back = panBy(there, -dx, -dy, s.width, s.height, s.outW, s.outH);
          expect(back.cx).toBeCloseTo(view.cx, 6);
          expect(back.cy).toBeCloseTo(view.cy, 6);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("clamps zoom into [1, ZOOM_MAX] and the centre so the rectangle lies inside the photo", () => {
    const c = clampView({ zoom: 5000, cx: -10, cy: 1e6 }, 100, 80, 40, 40);
    expect(c.zoom).toBe(ZOOM_MAX);
    const lo = clampView({ zoom: 0.1, cx: 50, cy: 40 }, 100, 80, 40, 40);
    expect(lo.zoom).toBe(1);
    const hx = 40 / (2 * c.zoom);
    expect(c.cx).toBeCloseTo(hx, 9);
    expect(c.cy).toBeCloseTo(80 - hx, 9);
  });

  it("zoom 1 centred view has origin 0 and sample offset i at K = 1", () => {
    const view = clampView({ zoom: 1, cx: 32, cy: 32 }, 64, 64, 64, 64);
    expect(viewOrigin(view, 1, 64, 64)).toEqual({ ox: 0, oy: 0 });
    for (const i of [0, 1, 17, 63]) expect(viewSampleOffset(i, 1, toZ64(1))).toBe(i);
  });

  it("z = 2 at K = 2 samples every K-scale pixel", () => {
    for (const i of [0, 1, 2, 31, 100]) expect(viewSampleOffset(i, 2, toZ64(2))).toBe(i);
  });
});

describe("toZ64 and viewSampleOffset", () => {
  it("toZ64(1) = 64", () => {
    expect(toZ64(1)).toBe(64);
    expect(toZ64(2)).toBe(128);
  });

  it("Feature: effects, Property 15: offsets are monotone, bounded and below 2^32", () => {
    // **Validates: Requirements 8.5, 8.6**
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 64, max: 64 * ZOOM_MAX }),
        fc.integer({ min: 1, max: 4096 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (e, z64, outW, t) => {
          const K = 2 ** e;
          const i = Math.min(outW - 2, Math.floor(t * (outW - 1)));
          fc.pre(i >= 0);
          const a = viewSampleOffset(i, K, z64);
          const b = viewSampleOffset(i + 1, K, z64);
          expect(Number.isInteger(a)).toBe(true);
          expect(b).toBeGreaterThanOrEqual(a);
          expect(b).toBeLessThanOrEqual((2 * outW * K * 32) / z64);
          // Intermediate product (2i + 1) * K * 32 stays below 2^32 for every sampled pixel.
          expect((2 * (i + 1) + 1) * K * 32).toBeLessThan(2 ** 32);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("is exactly floor((2i + 1) * K * 32 / z64) at a known value", () => {
    expect(viewSampleOffset(3, 4, 96)).toBe(Math.floor((7 * 4 * 32) / 96));
  });
});

describe("viewOrigin", () => {
  it("returns the K-scale pixel origin of the visible rectangle", () => {
    const view: View = { zoom: 2, cx: 32, cy: 24 };
    // Visible 16 x 8 photo pixels centred on (32, 24): origin (24, 20) photo pixels, times K = 4.
    expect(viewOrigin(view, 4, 32, 16)).toEqual({ ox: 96, oy: 80 });
  });
});

describe("RangeErrors", () => {
  const v: View = { zoom: 1, cx: 8, cy: 8 };
  it("rejects output sizes 0 and 4097 and non-integers", () => {
    expect(() => clampView(v, 16, 16, 0, 8)).toThrow(RangeError);
    expect(() => clampView(v, 16, 16, 8, 0)).toThrow(RangeError);
    expect(() => clampView(v, 16, 16, 4097, 8)).toThrow(RangeError);
    expect(() => clampView(v, 16, 16, 8, 4097)).toThrow(RangeError);
    expect(() => clampView(v, 16, 16, 8.5, 8)).toThrow(RangeError);
    expect(() => zoomAt(v, 2, { x: 0, y: 0 }, 16, 16, 0, 8)).toThrow(RangeError);
    expect(() => panBy(v, 1, 1, 16, 16, 4097, 8)).toThrow(RangeError);
    expect(() => viewOrigin(v, 1, 0, 8)).toThrow(RangeError);
  });
  it("rejects photo sizes of 0 and non-integers", () => {
    expect(() => clampView(v, 0, 16, 8, 8)).toThrow(RangeError);
    expect(() => clampView(v, 16, 0, 8, 8)).toThrow(RangeError);
    expect(() => clampView(v, 16.5, 16, 8, 8)).toThrow(RangeError);
    expect(() => zoomAt(v, 2, { x: 0, y: 0 }, 0, 16, 8, 8)).toThrow(RangeError);
    expect(() => panBy(v, 1, 1, 16, 0, 8, 8)).toThrow(RangeError);
  });
  it("names the argument in the message", () => {
    expect(() => clampView(v, 16, 16, 0, 8)).toThrow(/outW/);
    expect(() => clampView(v, 0, 16, 8, 8)).toThrow(/width/);
  });
});
