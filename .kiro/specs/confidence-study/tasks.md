# Tasks: confidence-study

Design-First. Each task maps to requirements in `requirements.md`. Property
tests marked **[P]** are required and ship with the code they cover. No
author-owned tasks in this spec; the only author action is supplying the study
images (task 2) and writing the go/no-go decision after the run (task 9).

- [x] 1. Spearman + local variance in `src/core/metrics.ts`
  - `spearman(a, b)` with average-rank tie handling; throw on length mismatch.
  - `localVariance(block)` (population variance of a Float32Array block).
  - **[P]** Spearman ∈ [−1, 1] (R4.2); =1 vs self, =−1 vs reverse for distinct
    values (R4.3); **[P]** variance ≥ 0 and =0 iff constant (R3.2).
  - Unit test: Spearman on a small hand-computed example with ties.
  - _Requirements: R3.1, R3.2, R4.1–R4.5_

- [x] 2. **[AUTHOR]** Study images + `test-images/SOURCES.md`
  - Author supplies a few high-resolution, licence-clean images (DIV2K sample or
    public-domain photos) under `test-images/`, and records source + licence per
    image in `SOURCES.md` (§8). Agent scaffolds `SOURCES.md` with the template
    and a placeholder; author fills licences.
  - _Requirements: R6.1, R6.2_

- [x] 3. Study helper libs (`studies/lib/`)
  - `csv.ts`: stable-header CSV writer.
  - `bicubic.ts`: integer-k bicubic upscale (reference predictor). Unit test on
    a known ramp.
  - `bootstrap.ts`: seeded bootstrap 95% CI for a Spearman estimate. Unit test
    the CI is deterministic for a fixed seed and brackets the point estimate.
  - _Requirements: R2.3, R2.4, R5.1_

- [x] 4. The study pipeline (`studies/confidence.ts`)
  - For each image × k ∈ {2,4}: downsample, encode, decode at zoom k, per-block
    trueRms / collageRms / localVariance / bicubicRms.
  - Deterministic (fixed start image + iteration count, recorded).
  - Skip incompatible images with a clear reason (R1.3); exit non-zero with a
    helpful message if no usable images (R6.3).
  - _Requirements: R1.1–R1.4, R2.1–R2.3, R6.3_

- [x] 5. CSV output
  - Write per-block rows to `studies/results/confidence.csv` with the R2.1
    columns and a header. Keep it small and git-tracked.
  - _Requirements: R2.1, R2.2, R2.4_

- [x] 6. Summary + go/no-go
  - Per k: Spearman(collage, true) and Spearman(variance, true) with bootstrap
    95% CIs; print a plain-language go/no-go line; state the image set and k.
  - _Requirements: R5.1–R5.3_

- [x] 7. Wire `pnpm study`
  - Add the `study` script to `package.json` (run `studies/confidence.ts` in
    Node with the core codec). Verify it runs end-to-end on the test images.
  - _Requirements: R1.1_

- [x] 8. Synthetic-image pipeline test
  - A fast test that runs the whole pipeline on a tiny synthetic image (no
    dependency on the dataset) to cover encode→decode→measure→row without a long
    study run.
  - _Requirements: R1.2, R2.1_

- [x] 9. **[AUTHOR]** Record the go/no-go decision
  - After `pnpm study`, the author reviews the correlations and writes
    `docs/decisions/0003-confidence-go-no-go.md` (go → ship heat-map; no-go →
    relabel overlay as a "self-similarity map", provenance unaffected). This
    gates the start of `gpu-encoder` (handoff §2).
  - _Requirements: R5.2_

- [~] 10. Close-out
  - Update `docs/current-state.md` and `docs/kiro/usage-journal.md`.
  - _Requirements: all_
