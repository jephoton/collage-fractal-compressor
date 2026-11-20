# Requirements: core-codec

Seed: `docs/kiro/spec-seeds.md` §1. Milestones M0–M1. Brief:
`docs/briefs/fractal-webgpu.md` (cited as §n).

## Introduction

Scaffold the project and build the CPU **reference codec** for greyscale images
with fixed 8×8 range blocks. `src/core` is the specification the GPU code is
later tested against (§6.1); it is pure TypeScript with no DOM or WebGPU and
must not import from `src/gpu` or `src/app`. Every requirement marked **[P]**
below is implemented as a required fast-check property test in the same change
as the code it covers; non-`[P]` behaviour gets unit tests.

Author-owned boundary: the **body** of `src/core/decoder.ts` is written by the
author by hand (learning exercise L2). Kiro creates the stub (signature, doc
comment, throwing body) and writes `decoder.test.ts` first, then stops on that
task. See `.kiro/steering/collaboration.md`.

## Requirements

### R1 — Project scaffold and test harness

**User story:** As a developer, I want a working TypeScript + Vite + Vitest +
fast-check project, so that core code and its property tests run with one command.

#### Acceptance criteria
1. THE SYSTEM SHALL provide a `package.json` with scripts `dev`, `build`,
   `test` (Vitest, single run) using pnpm and Node 24, TypeScript in strict
   ES-module mode.
2. WHEN a developer runs `pnpm test` THE SYSTEM SHALL execute the Vitest suite
   including fast-check property tests and exit non-zero on any failure.
3. THE SYSTEM SHALL keep `src/core` free of imports from `src/gpu` and `src/app`
   (enforced by convention and reviewed in this spec).

### R2 — Image planes and colour utilities

**User story:** As the codec, I need image planes and the colour/downsample
helpers defined in §6.1, so that encoding and decoding operate on a known
representation.

#### Acceptance criteria
1. THE SYSTEM SHALL represent an image plane as a `Float32Array` with values in
   [0, 255] (per `.kiro/steering/tech.md`).
2. THE SYSTEM SHALL provide a 2× box downsample (average of each 2×2 block) as
   used by the domain-to-range shrink (§4).
3. THE SYSTEM SHALL provide RGB↔YCbCr (BT.601) conversion; colour is exercised
   fully in `colour-quadtree`, but the functions live here per §6.1.

### R3 — The eight isometries

**User story:** As the encoder, I need the 8 square symmetries as index maps,
so that a domain block can be matched to a range block under any rotation/flip.

#### Acceptance criteria
1. THE SYSTEM SHALL provide the 8 isometries (id, rot90, rot180, rot270, flipH,
   flipV, transpose, antiTranspose) as forward and inverse index maps (§6.2).
2. **[P]** FOR ANY block and isometry i, applying i then inverse(i) SHALL return
   the original block.
3. **[P]** FOR ANY block, the 8 isometries SHALL be pairwise distinct as index maps.

### R4 — Least-squares fit, quantisation, and error

**User story:** As the encoder, I need the closed-form brightness fit with
quantisation, so that each block stores a compact, valid transform and an
honest error.

#### Acceptance criteria
1. THE SYSTEM SHALL compute the closed-form `(s, o)` minimising
   `E = Σ(s·a + o − b)²` from the sums `n, Σa, Σb, Σab, Σa²` (§5.2).
2. THE SYSTEM SHALL quantise and clamp `s` and `o` to integer codes `sQ`, `oQ`
   (never floats in `Transform`, per `.kiro/steering/tech.md`) with
   `|s| ≤ sMax < 1`.
3. THE SYSTEM SHALL compute the reported block error using the **quantised,
   clamped** `s` and `o`, not the real-valued optimum.
4. **[P]** FOR ANY range block b and domain block a, the unquantised closed-form
   `(s*, o*)` SHALL give an error ≤ the error at any other real `(s, o)`
   (checked against a brute-force minimiser over a sampled grid). *(This is the
   test the author checks their L1 derivation against.)*
5. **[P]** FOR ANY a, b, the error the encoder reports SHALL equal the directly
   computed `Σ(s·a + o − b)²` at the quantised `(s, o)` within 1e-3 relative tolerance.
6. WHEN the denominator of `s` is zero (a flat domain block) THE SYSTEM SHALL
   fall back to `s = 0, o = mean(b)` without error (§5.2 question 4).

### R5 — CPU reference encoder

**User story:** As the pipeline, I need an encoder that produces an `Encoding`
for a greyscale image with 8×8 range blocks, so that it can be decoded and later
compared against the GPU encoder.

#### Acceptance criteria
1. THE SYSTEM SHALL partition the image into non-overlapping 8×8 range blocks and
   search the domain pool (16×16 blocks, shrunk 2×) for the best transform per
   range (§4).
2. WHEN two candidate transforms tie on error THE SYSTEM SHALL choose the lower
   `(domain index, iso)` (deterministic tie-break, matching the GPU rule in
   `.kiro/steering/gpu.md`).
3. **[P]** FOR ANY produced encoding, every transform SHALL satisfy `|s| ≤ sMax < 1`.
4. THE SYSTEM SHALL store per range block: range position/size, domain origin,
   iso, `sQ`, `oQ`, and `collageRms` (the data model in §6.2).

### R6 — CPU reference decoder (author-owned body)

**User story:** As the author, I write the decoder body by hand (L2); as Kiro, I
provide its stub and a complete test suite so the author gets immediate feedback.

#### Acceptance criteria
1. THE SYSTEM SHALL expose `decode(encoding, start, zoom, iterations)` returning
   the decoded plane; the **body is author-owned** and ships first as a stub
   throwing `new Error("not implemented: author-owned")`.
2. **[P]** FOR ANY valid encoding and ANY two start images, after N decode
   iterations the max pixel difference between the two results SHALL be
   ≤ `sMax^N × 255` (+ rounding tolerance). *(Banach contraction bound, §5.1.)*
3. **[P]** Decoding the same encoding twice with the same start image SHALL give
   identical output (determinism).
4. WHEN a sample test image is encoded and decoded from mid-grey for 12
   iterations THE SYSTEM SHALL reach at least the pinned PSNR.
   **Pinned: ≥ 45 dB** (32×32 gradient; measured ~51.6 dB on the first green
   decode, floor set below that to allow variation). Enforced by
   `decoder.test.ts`.
5. Candidate property (verify; a failure is a finding to log, not a blocker):
   decoding at zoom k then box-downsampling by k SHALL approximately equal
   decoding at zoom 1.

## Out of scope

Adaptive quadtree blocks, colour encoding end-to-end, and any GPU code. These
belong to later specs (`colour-quadtree`, `gpu-encoder`, …).
