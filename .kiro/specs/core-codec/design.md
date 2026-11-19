# Design: core-codec

Design-First spec: the design already exists in the brief. This document cites
the relevant sections rather than restating them, and records only the decisions
specific to implementing them in `src/core`.

- Background and algorithm: brief §4.
- Convergence (why decode works from any start): §5.1.
- Least-squares fit and the sum trick: §5.2.
- Collage error / confidence basis: §5.3.
- Components and boundaries: §6.1. Data model: §6.2.
- Invariants this spec must enforce: `.kiro/steering/structure.md` (Invariants).

## Module map (this spec)

```
src/core/
  image.ts       planes (Float32Array [0,255]), RGB<->YCbCr (BT.601), 2x box downsample   [R2]
  isometry.ts    the 8 symmetries as forward/inverse index maps                           [R3]
  fit.ts         closed-form s,o; quantise/clamp to sQ,oQ; error at quantised params      [R4]
  encoder.ts     Encoding / Transform / EncodeParams types; CPU reference encoder         [R5]
  decoder.ts     decode() — STUB ONLY; body is author-owned (L2)                          [R6]
  metrics.ts     MSE, PSNR (needed to pin R6.4)                                            [R6]
```

Types (`Isometry`, `Transform`, `Encoding`, `EncodeParams`) are defined as in
§6.2 and exported from `encoder.ts`.

## Key implementation decisions

- **Sums, not loops over pixels twice.** Per §5.2, `Σa`, `Σa²` depend only on the
  domain and `Σb`, `Σb²` only on the range; only `Σab` depends on the pairing.
  `fit.ts` takes precomputed sums so the encoder can reuse them. This mirrors
  the GPU inner loop and keeps the CPU reference honest about what the GPU does.
- **Quantisation is part of the fit, not an afterthought.** `fit.ts` returns the
  quantised codes and the error evaluated at those codes (R4.3/R4.5), so no
  caller can accidentally report the real-valued optimum. Encoder invariant
  `|s| ≤ sMax` is guaranteed by clamping before quantising (R5.3).
- **Flat-domain fallback** (R4.6): when `nΣa² − (Σa)² = 0`, set `s = 0`,
  `o = mean(b)`; the block is then a constant, which is still a valid contraction.
- **Decoder stub first.** `decoder.ts` ships with the exported signature, a doc
  comment pointing at `collaboration.md`/`track.md`, and a throwing body. The
  guard hook blocks later agent edits. All of R6's tests are written now so the
  author gets a red→green signal when they implement L2.

## Testing strategy

- **Property tests (fast-check), required** — one per `[P]` criterion:
  R3.2 round-trip, R3.3 distinctness, R4.4 optimality vs brute force, R4.5 error
  agreement, R5.3 `|s| ≤ sMax`, R6.2 contraction bound, R6.3 determinism.
  Generators produce small blocks/images (e.g. 8×8, 16×16, 32×32) with pixel
  values in [0, 255]; counterexamples shrink to minimal failing blocks.
- **Unit tests** — colour round-trip spot checks, downsample on known inputs,
  PSNR on a fixed pair, and the pinned-PSNR regression (R6.4) on a committed
  sample image.
- **PSNR pin:** left as a TODO marker in the test until the first green decoder
  run; then recorded both in the test and in R6.4.
- Hooks in play: `core-tests` runs `pnpm test` on every `src/core` save;
  `guard-author-owned` protects `decoder.ts`.

## Boundaries and invariants (must hold, tested)

- `src/core` imports nothing from `src/gpu` or `src/app` (R1.3).
- `|s| ≤ sMax < 1` for every transform (R5.3).
- Encoder error uses the quantised `s`, `o` (R4.3).
- Decoder converges from any start within the contraction bound (R6.2).
