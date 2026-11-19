# Spec seeds

Input for Kiro's spec workflow. Each section seeds one spec: Kiro generates
`requirements.md`, `design.md` and `tasks.md` from it (Design-First variant,
since the brief already holds the design). Requirements use EARS wording so
Kiro can extract **properties** for property-based tests; lines marked
**[P]** are meant to become fast-check properties.

Brief: `docs/briefs/fractal-webgpu.md` (cited as §n).

---

## 1. `core-codec` (M0–M1)

Goal: scaffold + CPU reference codec, greyscale, fixed 8×8 ranges. §4–§6.2.

- THE SYSTEM SHALL provide `pnpm test` running Vitest with fast-check.
- **[P]** FOR ANY block and isometry i, applying i then inverse(i) SHALL return the original block.
- **[P]** FOR ANY block, the 8 isometries SHALL be pairwise distinct as index maps.
- **[P]** FOR ANY range block b and domain block a, the unquantised closed-form
  (s*, o*) SHALL give an error ≤ the error at any other real (s, o) (checked by
  random sampling and a brute-force minimiser).
- **[P]** FOR ANY a, b, the error the encoder reports SHALL equal the directly
  computed Σ(s·a + o − b)² at the **quantised** (s, o), within 1e-3 relative tolerance.
- **[P]** FOR ANY encoding, every transform SHALL satisfy |s| ≤ sMax < 1.
- **[P]** FOR ANY valid encoding and ANY two start images, after N decode
  iterations the max pixel difference between the two results SHALL be
  ≤ sMax^N × 255 (+ rounding tolerance). *(Banach contraction bound.)*
- **[P]** Decoding the same encoding twice with the same start image SHALL give identical output.
- WHEN a test image is encoded and decoded from mid-grey for 12 iterations THE
  SYSTEM SHALL reach at least the pinned PSNR (pin after first green run).
- Candidate property (verify, may fail; a failure is a finding to log): decoding
  at zoom k then box-downsampling by k SHALL approximately equal decoding at zoom 1.

Author-owned task: body of `src/core/decoder.ts`. Kiro writes the stub and
`decoder.test.ts` first, then stops on that task.

## 2. `confidence-study` (M2): riskiest assumption first

Goal: decide whether collage error predicts zoom error. §5.5, §8.

- THE SYSTEM SHALL provide `pnpm study`, which for each study image: box-downsamples
  by k ∈ {2, 4}, encodes, decodes at zoom k, and compares to the original per block.
- THE SYSTEM SHALL write per-block rows (image, k, block, collage RMS, local
  variance, true RMS, bicubic RMS) to `studies/results/confidence.csv`.
- THE SYSTEM SHALL report Spearman correlation of collage RMS vs true RMS and of
  local variance vs true RMS, per k, with bootstrap 95% intervals.
- **[P]** FOR ANY two equal-length arrays, Spearman SHALL be in [−1, 1], equal 1
  for identical rankings and −1 for reversed rankings.
- WHEN the study completes THE SYSTEM SHALL print a go/no-go summary; the
  author records the outcome as a decision in `docs/decisions/`.
- Images and licences listed in `test-images/SOURCES.md`.

## 3. `gpu-encoder` (M3)

Goal: WebGPU search matching the CPU reference. §6.3, `.kiro/steering/gpu.md`.

- WHEN WebGPU is unavailable or a required limit is missing THE SYSTEM SHALL
  fall back to the CPU encoder and expose the reason.
- THE SYSTEM SHALL produce, per range block, a transform whose error is ≤ the
  CPU best error × (1 + 1e-4) (checked on `/selftest` with random images).
- WHEN two candidates tie THE SYSTEM SHALL choose the lower (domain index, iso).
- THE SYSTEM SHALL report GPU and CPU encode wall-clock times separately.
- `pnpm shaders:check` passes for every shader.

## 4. `gpu-decoder` (M4)

Goal: GPU decode with zoom and iteration capture. §6.4.

- THE SYSTEM SHALL decode at zoom k ∈ {1, 2, 4, 8} from any start image.
- GPU and CPU decodes of the same encoding SHALL differ by ≤ 1 grey level.
- THE SYSTEM SHALL capture selected iterates for the "how it works" scrubber.

Author-owned task: body of `src/gpu/shaders/decode.wgsl`. Kiro writes bindings,
the empty entry point, host code and self-test cases, then stops on that task.

## 5. `provenance-confidence` (M5)

Goal: the core product features. §5.4–§5.5, §6.5.

- **[P]** FOR ANY encoding, zoom k and output pixel p, recomputing p from its
  reported source pixels, s and o SHALL equal the decoded value within 1e-3.
- **[P]** FOR ANY p, the reported source region SHALL lie inside the image and
  be 2×2 pixels on the zoom-k canvas.
- **[P]** A provenance chain of length n SHALL contain n hops, each satisfying the property above.
- THE SYSTEM SHALL compute per-block confidence from RMS collage error with quantised s, o.
- WHEN the confidence study was a no-go THE SYSTEM SHALL label the overlay as
  a "self-similarity map" rather than "confidence" (see the M2 decision).

## 6. `colour-quadtree` (M6)

Goal: photo-quality zoom. §6.1–§6.2.

- **[P]** FOR ANY RGB pixel, RGB → YCbCr → RGB SHALL round-trip within 1 level.
- **[P]** FOR ANY quadtree, leaves SHALL tile the image exactly (no gaps or overlaps).
- WHEN a block's error exceeds the split threshold and it's above minRange THE
  SYSTEM SHALL split it into four.

## 7. `product-ui` (M7)

Goal: the one-page product. §7, `.kiro/steering/product.md`.

- Drop/pick → encode → zoom viewer → provenance on hover/focus → confidence
  toggle → compare toggle → how-it-works drawer.
- WHEN a pixel has keyboard focus THE SYSTEM SHALL show the same provenance as on hover.
- THE SYSTEM SHALL respect `prefers-reduced-motion` and use colour-blind-safe palettes.
- WHEN encoding THE SYSTEM SHALL show progress and remain responsive.
- Playwright smoke test covers the full flow on a sample image.

## 8. `deploy` (M7)

Goal: public URL for the submission. Static build; README with run
instructions, honest limits (§2), and image sources.
