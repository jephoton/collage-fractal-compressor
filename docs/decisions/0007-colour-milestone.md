# 0007: Colour becomes its own milestone

**Status:** Accepted (2026-11-26). Revises the milestone table and cut line of
[0005](0005-living-photo-pivot.md).

## Context

Decision 0005 moved colour to stretch. The product sentence is "drop in any
photo", and nearly every photo users drop in is in colour, so a greyscale-only
result reads as a tech demo. Most of the pieces exist: `src/core/image.ts` has
BT.601 RGB↔YCbCr and 4:2:0 chroma, and `Encoding` allows 3 channels.

## Decision

Add milestone **M6b Colour**, after M6 (`effects`) and before M7 (`product-ui`,
`deploy`). Spec name: `colour`. Scope:

- encode Y at full size and Cb, Cr at half size (4:2:0) with the existing GPU
  encoder (about 1.5× the greyscale encode work);
- decode the three planes with the existing GPU decoder (the author's
  `decode.wgsl`, one decoder per plane; no new shader), upsample chroma and
  convert to RGB for display;
- effects apply to Y by default; for each kept effect, check visually whether
  applying it to Cb and Cr as well looks better (kaleidoscope is the likely case,
  since a flip on Y alone leaves the colour unflipped);
- the CPU fallback path decodes colour too, at the smaller fallback size.

## Consequences

- Cut line unchanged: M0–M6 in greyscale is still a valid submission; M6b is
  above it.
- Estimated slider cost about 1.5× greyscale (about 10 ms per `step(8)` at 512²
  by linear scaling from the measured 6.4 ms); to be measured, not claimed.
- The effect findings (decision 0005, filter test) were made in greyscale; recheck
  how each effect looks in colour during M6b.
- Spec order: `adaptive-blocks` → `effects` → `colour` → `product-ui` → `deploy`.