# Design: confidence-study

Design-First. The method is specified in the brief; this cites it and records
only the choices specific to implementing the study.

- Why this is tested first (riskiest assumption), the method, the baseline, and
  what go/no-go means: brief §5.5.
- Collage error definition and the Collage Theorem bound: §5.3.
- Study dataset and licensing: §8.
- Metrics already present (`mse`, `psnr`, `rms`): `src/core/metrics.ts`.

## What the study measures (and why)

For a held-out high-resolution original `O`:
1. Downsample `O` by k → `S` (the "low-res" we pretend we were given).
2. Encode `S` with the CPU codec → `E`.
3. Decode `E` at zoom k from mid-grey → `Z` (same size as `O`).
4. Per range block (on the zoom-k canvas): `trueRms = rms(Z_block, O_block)`.
   This is the real error the zoom made — the thing we wish we could predict.
5. Predictors per block: `collageRms` (from the transform, already stored on
   `Transform.collageRms`) and `localVariance` (of `O`'s block).
6. Reference: `bicubicRms` — bicubic upscale of `S` by k vs `O`, per block — so
   the table shows how fractal zoom compares to a standard upscaler.

The question (§5.5): does `collageRms` rank blocks by `trueRms` better than
`localVariance` does? Spearman answers "better ranking", which is what a
heat-map needs (it colours relative risk, not absolute error).

## Module map

```
src/core/metrics.ts   add spearman(a, b) with average-rank tie handling   [R4]
                      add localVariance(block) (or variance(Float32Array)) [R3]
studies/
  confidence.ts       the runner: per image/k pipeline, CSV rows, summary [R1,R2,R5]
  lib/
    bicubic.ts        bicubic upscale by integer k (reference predictor)  [R2.3]
    bootstrap.ts      bootstrap 95% CI for a Spearman estimate            [R5.1]
    csv.ts            tiny CSV writer (stable header + rows)              [R2]
  results/
    confidence.csv    output (git-tracked; small)
test-images/          study images + SOURCES.md (author supplies)         [R6]
```

`spearman` and `localVariance` go in `src/core` (pure, property-tested) because
they are reusable by `provenance-confidence` later. Everything under `studies/`
is a Node script, not shipped in the app bundle.

## Key decisions

- **Bootstrap for honesty, not decoration (R5).** A single Spearman number on a
  handful of images is noisy. Resample **whole images** with replacement (1000×)
  and recompute both correlations on each resample to get 95% intervals; the
  go/no-go compares intervals, not point estimates. If the collage interval
  clearly sits above the variance interval, it's a go. The report also gives the
  paired gap (collage minus variance, per resample) and per-image wins.
  *Changed after the first run:* the original design resampled blocks, which
  treats blocks from one photo as independent. On the real data that made the
  intervals 3–10× too narrow and turned a k=4 tie into an apparent win.
- **Decode from a fixed start (mid-grey) and a fixed iteration count**, recorded
  in the CSV/summary, so runs are deterministic (R1.4) and comparable.
- **Reuse `Transform.collageRms`** from the encoder rather than recomputing, so
  the study measures exactly the quantity the heat-map would display.
- **k ∈ {2, 4} only** for M2 (seed). Larger k is more dramatic but slower and
  not needed to answer the question.
- **CSV is the source of truth.** The printed summary is derived from it; the
  author can recompute correlations from the CSV independently as a check.
- **Determinism** (R1.4) requires a seeded RNG for the bootstrap; use a small
  seeded PRNG so the printed intervals reproduce.

## Testing strategy

- Property tests (fast-check, required): Spearman range/identity/reverse (R4.2,
  R4.3), variance non-negativity and zero-on-constant (R3.2).
- Unit tests: Spearman against a hand-computed small example (with ties);
  bicubic on a known ramp; CSV header/row shape; the runner's skip path (R1.3)
  on an incompatible image size.
- The study run itself is not a unit test; it is exercised by `pnpm study` on
  the committed test images, and a tiny synthetic image is used in tests so the
  pipeline is covered without depending on the dataset.

## Boundaries and invariants

- `src/core` additions stay pure and DOM/GPU-free (project boundary).
- The study imports from `src/core` only (not the reverse).
- True RMS uses the decoded zoom-k image vs the real original — never the
  collage error — so the study cannot accidentally validate itself.
