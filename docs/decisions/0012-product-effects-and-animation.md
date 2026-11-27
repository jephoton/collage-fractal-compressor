# 0012: Product effects and animated effects

**Status:** Accepted (author, 2026-11-26).

## Context

Spec `product-ui` (M7a) left the effects that ship to the author (design Q1, KIV of decision 0005),
and the author asked for every effect's value to be able to move, not only shimmer's (design Q6).
Decision 0010 found abstraction the most filter-like effect: its output is close to "block mean plus
a constant times the block's detail", matched by a per-block fit at 40 to 52 dB.

## Decision

1. **Abstraction is cut** from the product (`PRODUCT_EFFECTS.abstraction = false`). The dream slider
   runs from 0 (the photo as encoded) to 1 (full dream). Detail negative, kaleidoscope and shimmer
   stay. The code for abstraction remains in `src/core/effects.ts` (one flag).
2. **Animation over time for every effect.** Dream, detail negative and the kaleidoscope amount each
   get an Animate switch; the value moves as v_set · (1 − cos(2π f t + φ)) / 2 between 0 and the
   user's value, with one speed control (0.02 to 0.5 Hz) and fixed phase offsets so the effects do not
   peak together. Shimmer keeps its own on/off. Off by default; never automatic under
   `prefers-reduced-motion`.
3. **Kaleidoscope moves between its discrete states block by block** (option A): an amount α in
   [0, 1] switches a seeded random subset of floor(α · N) blocks to the chosen symmetry, nested as α
   grows. No change to `decode.wgsl`. Rejected: blending two source pixels inside the rule (B) and
   rotation by any angle (C), both of which need changes to the author-owned decode shader.
4. Chroma switches, encoder, samples and size limit: the spec defaults (Q2 to Q5) are accepted.

## Consequences

- Every animated value stays within the range the effects spec already proves contractive, so the
  decode converges whatever the animation does.
- An animated kaleidoscope rewrites the isometry words when the switched set changes (one
  `updateTransforms` per frame at most); animated dream and negative rewrite s/o per frame, as
  shimmer already does.
