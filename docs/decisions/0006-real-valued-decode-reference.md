# 0006: A second, real-valued CPU decode reference

**Status:** Accepted (author accepted the design defaults, 2026-11-23)

## Context

The dream slider (decision 0005) needs a decoder that takes real-valued s and o.
The author's `decode()` in `src/core/decoder.ts` always dequantises `sQ`/`oQ`, so it
cannot take them. Its body is author-owned (learning exercise L2, done), so agents
may not extend it. The repository rule is that every feature exists in `src/core`
first and GPU code is tested against it.

## Decision

Add an agent-written `src/core/realdecode.ts` (`RealTransform`, `toRealTransforms`,
`enlarge`, `decodeRealFrom`, `decodeReal`) as a second reference. It is written per
pixel in the shape of the shader: look up the pixel's transform, map the pixel
through the isometry, average the 2×2 source pixels of the previous image, compute
`s·v + o`, clamp, store.

- The author's `decode()` stays the specification of quantised decoding.
- Property 1 (`realdecode.test.ts`) proves `decodeReal` equals `decode()` exactly
  (maximum absolute difference 0) on dequantised codes, for mixed block sizes,
  zoom 1 to 4, 0 to 5 iterations and random starts. That property is the bridge
  that lets GPU tests use `decodeReal` for inputs `decode()` cannot take.
- Rounding points are mirrored on purpose: the 2×2 sum is taken in f64 in the
  order ((p00 + p01) + p10) + p11, multiplied by 0.25 and rounded to f32
  (`Math.fround`); `s·v + o` is evaluated in f64, clamped, stored as f32. If the
  author changes those points, Property 1 reports it.
- `src/core/synthetic.ts` supplies seeded encodings with 16, 8 and 4 blocks, so
  "mixed block sizes need no decoder change" is tested before the adaptive
  encoder exists.

## Alternative rejected

The author adds a real-valued overload to `decode()` and `realdecode.ts` is
deleted. It removes the second reference but changes a finished author-owned file.
Switching later costs deleting `realdecode.ts` and repointing the tests.

## Consequences

- Ownership: `realdecode.ts` and `synthetic.ts` are agent-owned. `decoder.ts` is
  untouched.
- Two references must stay equal; Property 1 enforces it on every `pnpm test`.
- Exact equality is a standing constraint on both implementations' rounding.
