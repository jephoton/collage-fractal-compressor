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

Goal: GPU decode with zoom, editable s and o, warm start and iteration capture.
§6.4, decision 0005.

- THE SYSTEM SHALL decode at any integer zoom k ≥ 1 from any start image.
- THE SYSTEM SHALL decode encodings with mixed block sizes (4, 8, 16), so
  adaptive blocks (M5) need no decoder change.
- THE SYSTEM SHALL take real-valued s and o per transform from a buffer the host
  can rewrite, so the dream slider changes them without re-encoding.
- GPU and CPU decodes of the same transforms SHALL differ by ≤ 1 grey level.
- WHEN parameters change slightly THE SYSTEM SHALL continue from the current
  image (warm start) for a few rounds instead of restarting.
- THE SYSTEM SHALL capture selected iterates for the "how it works" scrubber.
- **[P]** The real-valued CPU reference decode SHALL equal the author's
  `decode()` when s and o are the dequantised codes.

Author-owned task: body of `src/gpu/shaders/decode.wgsl` (learning track L4).
Kiro writes bindings, the empty entry point, host code and self-test cases, then
stops on that task.

## 5. `adaptive-blocks` (M5)

Goal: picture quality. Quadtree blocks (16/8/4) on the CPU first, then in the GPU
search, plus overlapped grids (4 shifted encodings, tent-weighted blend).
Prototype numbers in decision 0005.

- **[P]** FOR ANY quadtree, leaves SHALL tile the image exactly (no gaps or overlaps).
- WHEN a block's error exceeds the split threshold and it's above the minimum
  size THE SYSTEM SHALL split it into four.
- **[P]** Overlap weights SHALL be positive everywhere and the blended pixel
  SHALL lie within the range of its inputs.
- GPU search for each block size SHALL pass the existing oracle against the CPU.

## 6. `effects` (M6)

Goal: the product features. Decision 0005.

- Dream slider λ ∈ [0, 1]: s' = sign(s)·(|s| + λ(sMax − |s|)), o' keeps each
  block's mean brightness. **[P]** FOR ANY λ, every |s'| ≤ sMax < 1 (still a contraction).
- Abstraction (the other half of the dream slider, λ ∈ [−1, 0]): s' = s·(1 + λ),
  o' keeps the block mean (o' = o − λ·s·μ, μ = mean of the block's domain).
  **[P]** FOR ANY λ, |s'| ≤ |s| and block mean unchanged. At λ = −1 every block is flat.
  Prototype: smooth, but 8 px block edges show at |λ| ≥ 0.75.
- Detail negative, t ∈ [0, 1]: s' = s·(1 − 2t), o' = o + 2t·s·μ. **[P]** FOR ANY t,
  |s'| ≤ |s| and block mean unchanged. Prototype: t = 0.5 is flat; t ≥ 0.75 is the
  useful range.
- Kaleidoscope: one fixed extra isometry composed onto every block's iso (choice
  of the 7 non-identity symmetries, default flip H). **[P]** FOR ANY extra and
  iso, the composition is one of the 8 isometries, and applying extra⁻¹ restores
  the original. Prototype: most choices are noisy; a flip keeps the most structure.
- Shimmer: time-varying per-block s' = s·(1 + a·sin(φ_block + ωt)), clamped to
  ±sMax, block mean kept. Off by default and never automatic under
  `prefers-reduced-motion`. Prototype at a = 0.1 changed frames by 0.5 to 2.6
  grey levels, too small to see: choose a larger amplitude and judge flicker on
  the GPU.
- Not built (tested and cut): drift (domain pointers shifted along a flow field;
  torn into a mosaic at 4 px) and glitch (random block sources; fell apart at 50%).
- KIV (2026-11-26): abstraction and detail negative are reproducible by a per-block
  filter (decision 0005) and the author found them unremarkable. Build them so the
  final UI can drop them cheaply; decide in `product-ui`. Only dream may be claimed
  as fractal-only; rerun the filter checks on the M5 encoder before quoting numbers.
- Filter-check rerun (adaptive-blocks R15.5): rerun the checks (dream, abstraction,
  detail negative, kaleidoscope against tone curve plus 7×7 kernel and per-block
  fit) on the M5 encoder before the numbers are quoted. With adaptive blocks the
  "aligned 8×8 fit" becomes a per-leaf fit, and the "shifted grid" check applies to
  the overlapped output. The throwaway script is not in the repository, so rewrite
  it inside this spec once the effect mappings exist.
- **Delivered 2026-11-26 (spec `effects`, M6).** Changes from this seed: zoom is a
  scale ladder (decision 0009), not a viewport decode, so `decode.wgsl` was not
  touched; the filter-check rerun is done (decision 0010); the inspector is built
  into `/viewer`. Open for the author: Q3 and Q4 by-eye judgements.
- Infinite zoom: zoom and pan decode only the visible region at the needed scale.
- WHEN a slider moves THE SYSTEM SHALL update the image within one animation frame
  on the reference GPU (stated with the GPU and browser).
- Optional: block inspector (source block, iso, s, o) on hover or keyboard focus.

## 6b. `colour` (M6b)

Seed: decision 0007. **Delivered 2026-11-26** (spec `.kiro/specs/colour/`, decision
0011 Proposed). Y plus half-size Cb, Cr, each through the grey codec; a ladder `shift`
for chroma; `fs_colour` present; per-effect chroma switches; CPU colour fallback; colour
crops in `test-images/colour/`. Measured: colour frames 1.8 to 2.0× the grey cost (above the
1.5× estimate), within 16.7 ms on the median on AMD RDNA 2. For `product-ui`: use
`encodeColour` plus the `LiveViewer` `colour` init; colour sizes must be multiples of 32 and
at least 64.

## 7. `product-ui` (M7)

Goal: the one-page product. `.kiro/steering/product.md`.

- Drop/pick → encode (timing shown) → live viewer (dream slider, zoom, pan) →
  how-it-works drawer.
- Sliders and zoom SHALL be fully operable by keyboard.
- THE SYSTEM SHALL respect `prefers-reduced-motion` and show the CPU-fallback notice.
- WHEN encoding THE SYSTEM SHALL show progress and remain responsive.
- Playwright smoke test covers the full flow on a sample image.
- **Done (2026-11-26):** spec `.kiro/specs/product-ui/`, decision 0012. For `deploy`: the
  page needs no server code. `?forceFallback=no-adapter` exercises the CPU worker on the
  public URL, and `window.__product` gives smoke tests a state to wait on. Encode at 512 takes
  2.8 to 7.7 s on AMD RDNA 2; the author kept 512 (Q3), so the README says "seconds to
  encode, then real time".

## 8. `deploy` (M7)

Goal: public URL for the submission. Static build; README with run
instructions, honest limits (product.md), and image sources.
