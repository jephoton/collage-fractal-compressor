# Project structure

```
src/core/          pure TypeScript, no DOM or WebGPU; the specification
  image.ts         planes, RGB<->YCbCr (BT.601), 2x box downsample, 4:2:0 chroma
  isometry.ts      the 8 square symmetries, forward and inverse index maps
  fit.ts           least-squares s/o, quantisation, error
  encoder.ts       CPU reference encoder
  decoder.ts       CPU reference decoder        (AUTHOR-OWNED body)
  quadtree.ts      adaptive block splitting
  provenance.ts    pixel -> source region, iso, s, o; chains
  confidence.ts    per-block RMS collage error
  metrics.ts       MSE, PSNR, Spearman correlation, local variance
src/gpu/
  device.ts        adapter/device, limits, errors
  shaders/         downsample.wgsl, stats.wgsl, search.wgsl,
                   decode.wgsl                  (AUTHOR-OWNED)
  encoder.ts, decoder.ts
src/app/           product UI, /selftest page
studies/           confidence study scripts; results/ (CSV)
test-images/       images + SOURCES.md (source and licence per image)
scripts/hooks/     scripts used by Kiro hooks
docs/              architecture, current state, decisions, briefs,
                   learning/ (author track), kiro/ (handoff, spec seeds, usage journal)
```

## Boundaries

- `src/core` must not import from `src/gpu` or `src/app`.
- Every feature exists in `src/core` first; GPU code is tested against it.

## Invariants (tests must enforce these)

- |s| ≤ sMax < 1 for every transform.
- Encoder error uses the **quantised** s and o.
- Provenance consistency: pixel recomputed from its reported source, s, o
  equals the decoded value (float tolerance).
- GPU encoder: per block, error ≤ CPU best × (1 + 1e-4). GPU vs CPU decode ≤ 1 grey level.

Architecture summary: #[[file:docs/architecture.md]]
