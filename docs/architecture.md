# Architecture: Collage

**Zoom into any photo and see where every new pixel came from.** Fractal image
coding revived with WebGPU, for the Kiroween 2026 Resurrection category.
Full design: [briefs/fractal-webgpu.md](briefs/fractal-webgpu.md). Decisions:
[0001](decisions/0001-choose-fractal-webgpu.md),
[0002](decisions/0002-single-focus-transparent-zoom.md),
[0004](decisions/0004-gpu-encoder-precision.md).

## Components and boundaries

```
src/core/   pure TypeScript, no DOM or WebGPU; runs in Node (Vitest + fast-check)
            image, isometry, fit, encoder, decoder, quadtree, provenance,
            confidence, metrics
            realdecode (real-valued per-pixel decode reference, equal to
            decoder on dequantised codes; decision 0006), synthetic (seeded
            mixed-block-size encodings for tests)
src/gpu/    WebGPU device handling, WGSL shaders, GPU encoder/decoder
            device (adapter, limits, errors), layout (domain grid, dispatch
            plan), buffers (limits, packing), candidate (order, top-4 merge),
            fitmirror (f32/f64 fit mirror, ε bound), refit (host exact refit,
            completeness check), oracle (GPU vs CPU check), auto (GPU with CPU
            fallback), encoder (passes and readback), decodelayout (range
            map, packing, isometry coordinates, limits, capture plan),
            decoder (GpuDecoder: ping-pong, warm start, capture; decodeGpu;
            probeDecodeShader), shaders/ (downsample, stats, search,
            decode; decode.wgsl body is author-owned)
src/app/    the product UI and the /selftest page
studies/    the confidence study (scripts, CSV results)
test-images/  licence-checked images + SOURCES.md
```

- `src/core` **is the specification**; GPU code must pass oracle tests against it.
- `src/core` never imports from `src/gpu` or `src/app`.

## Data flow

```
photo -> planes (Y, Cb, Cr) -> encoder (GPU, CPU fallback) -> Encoding (Transform[] per channel)
Encoding -> decoder (start image, zoom k, iterations) -> zoomed image
Encoding + zoomed pixel -> provenance (source region, iso, s, o, chain)
Encoding -> confidence (per-block RMS collage error) -> heat-map
```

## Key invariants

- Every |s| ≤ sMax < 1 (contraction ⇒ convergence from any start).
- Encoder errors use the **quantised** s and o.
- Provenance consistency: recomputing a pixel from its reported source, s and o
  reproduces the decoded value.
- GPU encoder: per block, error ≤ CPU best × (1 + 1e-4). GPU vs CPU decode: ≤ 1 grey level.

## Ownership

| Item | Owner |
|---|---|
| Least-squares derivation (paper) | Author |
| `src/core/decoder.ts` body | Author (agents write its tests and the stub) |
| `src/gpu/shaders/decode.wgsl` | Author (agents write the host code and tests around it) |
| Understanding `search.wgsl` line by line | Author (with the `gpu-tutor` agent) |
| Everything else | Kiro |

Enforced by `.kiro/steering/collaboration.md` and the `guard-author-owned`
hook. Learning plan: [learning/track.md](learning/track.md).

## Kiro setup

- Steering: `.kiro/steering/` (product, tech, structure, collaboration, gpu)
- Hooks: `.kiro/hooks/` (scripts in `scripts/hooks/`)
- Custom agents: `.kiro/agents/` (`gpu-tutor`, `shader-reviewer`)
- MCP: `.kiro/settings/mcp.json` (Playwright)
- How to run the Kiro side: [kiro/handoff.md](kiro/handoff.md)

## Commands

Verified:

- `pnpm install`
- `pnpm test`: Vitest over `src/**` and `studies/**`, including fast-check properties
- `pnpm typecheck`: `tsc --noEmit`
- `pnpm study`: confidence study over `test-images/*.png` at k = 2, 4; writes
  `studies/results/confidence.csv` and prints the summary (~30 s for 8 images)

- `pnpm dev`: Vite dev server (used by Playwright's `webServer`)
- `pnpm build`: verified 2026-11-20 (builds `index.html` and `selftest.html`;
  prints a Vite `INEFFECTIVE_DYNAMIC_IMPORT` warning for `src/gpu/encoder.ts`,
  imported both statically and dynamically; harmless)
- `pnpm shaders:check`: naga 30.0.2 validates `downsample.wgsl`, `stats.wgsl`,
  `search.wgsl`, `decode.wgsl`
- `pnpm test:gpu`: Playwright, headed Chrome with WebGPU, runs the 42 encoder
  `/selftest` cases, the 13 decode cases (GPU vs `decodeReal`, tolerance 1 grey
  level) and the forced-fallback test (~1 min)
- Dev only: `/selftest?live=<photo>` (live dream-slider timing check, not in
  `pnpm test:gpu`), run with `pnpm dev`
