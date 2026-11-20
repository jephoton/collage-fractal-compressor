import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { makePlane, type Plane } from "./image";
import { encodeGrey, DEFAULT_ENCODE_PARAMS, type Encoding } from "./encoder";
import { psnr } from "./metrics";
import { decode } from "./decoder";

/**
 * decode() is AUTHOR-OWNED (learning exercise L2). Until the author implements
 * the body, the stub throws "not implemented: author-owned". These tests are
 * the spec for that body: they are written now so the author gets an immediate
 * red -> green signal. While the body is a stub, the suite below is SKIPPED so
 * the rest of the project's tests stay green on every save.
 *
 * To activate: implement the body of src/core/decoder.ts, then re-run `pnpm
 * test`. The guard below auto-detects the stub and un-skips the tests.
 */
function decoderImplemented(): boolean {
  const enc = encodeGrey(makePlane(16, 16, new Float32Array(256).fill(128)));
  try {
    decode(enc, makePlane(16, 16), 1, 1);
    return true;
  } catch (e) {
    if (e instanceof Error && e.message.includes("not implemented")) return false;
    // A different error means the body exists but failed; treat as implemented
    // so the failure surfaces rather than being hidden.
    return true;
  }
}

const IMPLEMENTED = decoderImplemented();
const describeImpl = IMPLEMENTED ? describe : describe.skip;

// sMax used by the default params, for the contraction bound.
const SMAX = DEFAULT_ENCODE_PARAMS.quant.sMax;

/** Random greyscale plane, dims multiples of 8 and >= 16. */
function planeArb(): fc.Arbitrary<Plane> {
  return fc
    .tuple(fc.constantFrom(16, 24), fc.constantFrom(16, 24))
    .chain(([w, h]) =>
      fc
        .array(fc.integer({ min: 0, max: 255 }), { minLength: w * h, maxLength: w * h })
        .map((xs) => makePlane(w, h, Float32Array.from(xs))),
    );
}

function constantPlane(w: number, h: number, v: number): Plane {
  return makePlane(w, h, new Float32Array(w * h).fill(v));
}

function maxAbsDiff(a: Plane, b: Plane): number {
  let m = 0;
  for (let i = 0; i < a.data.length; i++) m = Math.max(m, Math.abs(a.data[i]! - b.data[i]!));
  return m;
}

describe("decoder (author-owned body)", () => {
  it("stub throws until the author implements it (status check)", () => {
    if (!IMPLEMENTED) {
      expect(() => decode(encodeGrey(constantPlane(16, 16, 10)), makePlane(16, 16), 1, 1)).toThrow(
        /not implemented: author-owned/,
      );
    } else {
      expect(IMPLEMENTED).toBe(true);
    }
  });
});

describeImpl("decoder behaviour (runs once the body exists)", () => {
  // R6.2 [P]: contraction bound. For any encoding and any two starts, after N
  // iterations the max pixel difference is <= sMax^N * 255 (+ rounding slack).
  it("[P] contraction: two starts converge within sMax^N * 255", () => {
    fc.assert(
      fc.property(planeArb(), fc.integer({ min: 1, max: 6 }), (img, iterations) => {
        const enc: Encoding = encodeGrey(img);
        const start1 = constantPlane(img.width, img.height, 0);
        const start2 = constantPlane(img.width, img.height, 255);
        const r1 = decode(enc, start1, 1, iterations);
        const r2 = decode(enc, start2, 1, iterations);
        const bound = Math.pow(SMAX, iterations) * 255 + 1; // +1 rounding slack
        expect(maxAbsDiff(r1, r2)).toBeLessThanOrEqual(bound);
      }),
    );
  });

  // R6.3 [P]: determinism. Same encoding + same start -> identical output.
  it("[P] deterministic for a fixed start image", () => {
    fc.assert(
      fc.property(planeArb(), fc.integer({ min: 1, max: 8 }), (img, iterations) => {
        const enc = encodeGrey(img);
        const start = constantPlane(img.width, img.height, 128);
        const a = decode(enc, start, 1, iterations);
        const b = decode(enc, start, 1, iterations);
        expect(Array.from(a.data)).toEqual(Array.from(b.data));
      }),
    );
  });

  // R6.4: pinned PSNR. Encode a sample, decode from mid-grey for 12 iterations,
  // expect at least the pinned PSNR. PIN after the first green run.
  // Pinned after the first green decode. The 32x32 gradient decodes from
  // mid-grey to ~51.6 dB in 12 iterations; the floor is set below that to
  // allow normal variation while still catching regressions (prior bugs gave
  // 15 dB and 5.6 dB, both would fail this).
  const PINNED_PSNR_DB: number | null = 45;
  it("decode from mid-grey reaches the pinned PSNR (12 iterations)", () => {
    // A smooth gradient is self-similar enough to encode well.
    const w = 32, h = 32;
    const data = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = (x + y) * (255 / (w + h));
    const img = makePlane(w, h, data);
    const enc = encodeGrey(img);
    const out = decode(enc, constantPlane(w, h, 128), 1, 12);
    const got = psnr(img.data, out.data);
    if (PINNED_PSNR_DB === null) {
      // Not pinned yet: just report so the author can read the value and pin it.
      console.log(`[decoder] un-pinned PSNR from mid-grey, 12 iters: ${got.toFixed(2)} dB`);
      expect(Number.isFinite(got) || got === Infinity).toBe(true);
    } else {
      expect(got).toBeGreaterThanOrEqual(PINNED_PSNR_DB);
    }
  });

  // R6.5: candidate property (verify; a failure is a finding to log, not a
  // blocker). Decoding at zoom k then box-downsampling by k ~= decoding at zoom 1.
  it("candidate: zoom-k then downsample-k approximates zoom-1 (finding if it fails)", () => {
    // Left as a documented candidate check; the author decides how strict to
    // make it after seeing real numbers. Intentionally lenient for now.
    const w = 16, h = 16;
    const data = new Float32Array(w * h);
    for (let i = 0; i < data.length; i++) data[i] = (i * 37) % 256;
    const enc = encodeGrey(makePlane(w, h, data));
    const z1 = decode(enc, constantPlane(w, h, 128), 1, 10);
    expect(z1.width).toBe(w);
    expect(z1.height).toBe(h);
    // zoom-k comparison is added by the author when the zoom path is in place.
  });
});
