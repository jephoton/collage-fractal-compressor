# Requirements: confidence-study

Seed: `docs/kiro/spec-seeds.md` §2. Milestone M2. Brief:
`docs/briefs/fractal-webgpu.md` (cited as §n). This is the project's **riskiest
assumption**, tested before any GPU work (§5.5).

## Introduction

Decide whether the per-block **collage error** predicts where a fractal zoom is
actually wrong. The confidence heat-map is only worth shipping if collage error
correlates with true error better than a trivial baseline (local variance). This
spec builds a reproducible study (CPU, small images) that produces the numbers
for a go/no-go decision (§5.5). It depends only on `core-codec` (encoder,
decoder, metrics); no GPU, no UI.

The outcome is recorded by the author as a decision in `docs/decisions/0003-…`
**before** the `gpu-encoder` spec starts (handoff §2). Either outcome is
acceptable: provenance is true by construction and survives a no-go; only the
confidence *claim* depends on this study.

Requirements marked **[P]** are required fast-check property tests.

## Requirements

### R1 — The study runner

**User story:** As the author, I want one command that runs the whole study, so
the go/no-go is reproducible.

#### Acceptance criteria
1. THE SYSTEM SHALL provide `pnpm study` that runs the study in Node using the
   `src/core` CPU codec (no GPU, no browser).
2. FOR EACH study image and EACH k ∈ {2, 4} THE SYSTEM SHALL: box-downsample the
   original by k, encode the downsampled image, decode it back at zoom k, and
   compare the result to the original **per range block** (§5.5).
3. WHEN an image's dimensions are not compatible with k or the range size THE
   SYSTEM SHALL skip it with a clear logged reason, not crash.
4. THE SYSTEM SHALL be deterministic: two runs on the same inputs produce the
   same CSV rows.

### R2 — Per-block measurements and CSV output

**User story:** As the author, I want the raw per-block numbers, so I can compute
and re-check correlations independently.

#### Acceptance criteria
1. THE SYSTEM SHALL write one row per range block to
   `studies/results/confidence.csv` with at least: image, k, block index (or
   x/y), collage RMS, local variance, true RMS, and bicubic RMS (§5.5 seed list).
2. THE SYSTEM SHALL define **true RMS** as the RMS error between the decoded
   (zoom-k) block and the corresponding original block.
3. THE SYSTEM SHALL define **bicubic RMS** as the RMS error between a bicubic
   upscale (by k) of the downsampled image and the original, per block, as a
   reference point.
4. THE SYSTEM SHALL write a CSV header and use a stable column order.

### R3 — Local variance baseline

**User story:** As the study, I need the baseline the confidence metric must
beat, so the comparison is honest (§5.5).

#### Acceptance criteria
1. THE SYSTEM SHALL compute per-block **local variance** of the original image
   (the trivial "textured blocks are harder" predictor).
2. **[P]** FOR ANY block, variance SHALL be ≥ 0, and SHALL equal 0 exactly when
   all pixels are equal.

### R4 — Spearman rank correlation

**User story:** As the study, I need rank correlation, so I can report how well
each predictor orders blocks by true error.

#### Acceptance criteria
1. THE SYSTEM SHALL add Spearman rank correlation to `src/core/metrics.ts`.
2. **[P]** FOR ANY two equal-length arrays, Spearman SHALL lie in [−1, 1].
3. **[P]** FOR ANY array with distinct values, Spearman with itself SHALL equal
   1, and with its reverse SHALL equal −1.
4. THE SYSTEM SHALL handle ties with average ranks (standard Spearman).
5. WHEN the inputs have different lengths THE SYSTEM SHALL throw.

### R5 — Reported summary and go/no-go

**User story:** As the author, I want a printed summary with uncertainty, so the
decision is grounded, not eyeballed.

#### Acceptance criteria
1. THE SYSTEM SHALL report, per k: Spearman(collage RMS, true RMS) and
   Spearman(local variance, true RMS), with bootstrap 95% confidence intervals.
2. WHEN the study completes THE SYSTEM SHALL print a go/no-go line stating
   whether collage error beats the variance baseline (non-overlapping or clearly
   higher interval), in plain language (§5.5).
3. THE SYSTEM SHALL state the image set and k values used, so the summary is
   self-describing.

### R6 — Study images and licensing

**User story:** As a public hackathon entry, I must use licence-clean images and
record their provenance.

#### Acceptance criteria
1. THE SYSTEM SHALL read study images from `test-images/` (a small set is enough
   for M2; a few high-resolution photos, §8).
2. THE SYSTEM SHALL have `test-images/SOURCES.md` recording, per image, the
   source and licence (e.g. DIV2K terms, or public-domain Wikimedia/LoC), checked
   before use (§8). **(Author supplies/approves the dataset and licences.)**
3. WHEN `test-images/` has no usable images THE SYSTEM SHALL print a clear
   message explaining what to add, and exit non-zero.

## Out of scope

The heat-map UI (that is `provenance-confidence`), GPU anything, and the final
go/no-go decision document itself (author writes `docs/decisions/0003-…`).
