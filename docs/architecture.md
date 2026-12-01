# Architecture: Collage

**Drop in any photo and watch it dream, live, with no AI model** (decision 0005;
the earlier provenance tagline is superseded). Fractal image coding revived with
WebGPU, for the Kiroween 2026 Resurrection category.
Full design: [briefs/fractal-webgpu.md](briefs/fractal-webgpu.md). Decisions:
[0001](decisions/0001-choose-fractal-webgpu.md),
[0002](decisions/0002-single-focus-transparent-zoom.md) (superseded),
[0003](decisions/0003-confidence-go-no-go.md) (confidence: mixed, heat-map not shipped),
[0004](decisions/0004-gpu-encoder-precision.md),
[0005](decisions/0005-living-photo-pivot.md) (living-photo pivot),
[0006](decisions/0006-real-valued-decode-reference.md) (real-valued decode reference),
[0007](decisions/0007-colour-milestone.md) (colour milestone),
[0008](decisions/0008-adaptive-block-parameters.md) (adaptive blocks),
[0009](decisions/0009-scale-ladder-zoom.md) (scale-ladder zoom),
[0010](decisions/0010-filter-check-on-adaptive-encoder.md) (filter check),
[0011](decisions/0011-colour-planes-and-chroma-switches.md) (colour),
[0012](decisions/0012-product-effects-and-animation.md) (product effects and animation, Accepted).

## Components and boundaries

```
src/core/   pure TypeScript, no DOM or WebGPU; runs in Node (Vitest + fast-check)
            image, isometry, fit, encoder, decoder, quadtree (CPU quadtree
            encoder, blocks 16/8/4), overlap (four shifted grids, tent
            weights, blend, decodeOverlapped), effects (dream, abstraction,
            negative, kaleidoscope, shimmer composition; flags), shimmer
            (clock), viewport (zoom and pan maths), ladder (reference for the
            scale ladder, with the chroma `shift`), colour (4:2:0 planes, size
            rule, chroma switches, `colourWindow` reference), pacer (scheduler, iteration count), inspect (block
            under a pixel), photoprep (product sizing: long side 512 GPU / 128
            CPU, multiples of 32), animate (effects over time, decision 0012),
            iterate (iterates from a start image, grey and colour; the homepage plate III uses it),
            provenance, confidence, metrics
            realdecode (real-valued per-pixel decode reference, equal to
            decoder on dequantised codes; decision 0006), synthetic (seeded
            mixed-block-size encodings for tests)
src/gpu/    WebGPU device handling, WGSL shaders, GPU encoder/decoder
            device (adapter, limits, errors), layout (domain grid, dispatch
            plan), buffers (limits, packing), candidate (order, top-4 merge),
            fitmirror (f32/f64 fit mirror, ε bound), refit (host exact refit,
            completeness check; step generators that pause every 64 domains),
            hostloop (`drainYielding`, `mapYieldingSteps`, abortable turns:
            the encoders' host phase gives the browser a turn), oracle (GPU vs CPU check), auto (GPU with CPU
            fallback), encoder (passes and readback), decodelayout (range
            map, packing, isometry coordinates, limits, capture plan),
            ladderlayout, ladder (`LadderView`: scale-ladder window of the
            level-L canvas, decision 0009), present (f32 buffer to canvas),
            liveviewer (`LiveViewer`: effects, pacer, decoder, ladder, present
            per frame; one plane rig for grey, three for colour),
            colourencoder (`encodeColour`: Y, Cb, Cr through `encodeAuto`),
            decoder (GpuDecoder: ping-pong, warm start, capture; decodeGpu;
            probeDecodeShader), qtlayout (range lists, level plan, dispatch
            work plan, search shader size substitution), qtdriver (level loop
            `runQuadtree`, CPU-testable), qtencoder (`encodeGpuQuadtree`),
            overlaplayout (blend params, limits), overlapdecoder
            (`OverlapDecoder`: four GpuDecoders plus a blend pass),
            shaders/ (downsample, stats, search, blend, decode; stats and
            search are generic over block size 4/8/16; decode.wgsl body is
            author-owned)
src/app/    the product at / (index.html + product/: state (pure reducer),
            main (commands, wiring, window.__product), encodejob (GPU job,
            abortable; CPU job in encode.worker), input (decode, prepare),
            liveview (GPU and CPU live views), method (the homepage "How it works"
            plates, worked by the real CPU codec on a 64×64 piece with 4×4 blocks),
            fill (filled slider tracks), drawer (the GPU iterates helper, no longer
            a panel), config, product.css with design tokens), pumpkin (plate III and
            explainer start image), the /selftest page (selftest-quadtree,
            selftest-overlap, selftest-ladder, selftest-drawer, dev-only
            selftest-bench and selftest-live), /explainer, and the /viewer
            development page (live effects, zoom, block inspector)
studies/    the confidence study and the adaptive-blocks study (scripts, CSV results)
test-images/  licence-checked images + SOURCES.md
```

- `src/core` **is the specification**; GPU code must pass oracle tests against it.
- `src/core` never imports from `src/gpu` or `src/app`.

## Data flow

```
photo -> planes (Y, Cb, Cr) -> encoder (GPU, CPU fallback) -> Encoding (Transform[] per channel)
Encoding -> decoder (start image, zoom k, iterations) -> zoomed image
Encoding -> effects (edit s, o and the turn per block, animated over time) -> decoder
(Not in the product: provenance and the confidence heat-map exist in src/core as code and
tests only; see decisions 0003 and 0005.)
```

## Key invariants

- Every |s| ≤ sMax < 1 (contraction ⇒ convergence from any start).
- Encoder errors use the **quantised** s and o.
- Provenance consistency (src/core only): recomputing a pixel from its reported source, s and o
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
hook. Learning plan: [learning/track.md](learning/track.md). Milestones:
[roadmap.md](roadmap.md).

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
- Deploy: Vercel project `collage-fractal-compressor`, linked to the GitHub repo; `vercel.json`
  sets `pnpm build`, `dist` and one rewrite (`/photo` to `/`). Public URL:
  https://collage-fractal-compressor.vercel.app
- `pnpm test` currently: 63 files, 765 passed, 20 skipped (verified 2026-11-28 with
  `pnpm exec vitest run`, which is more reliable than
  piping `pnpm test` in PowerShell; `testTimeout` is 30 s in `vite.config.ts`)
- `/` (with `pnpm dev`, or `pnpm build` then any static server): the product page.
  Test hooks `?forceFallback=<code>` (CPU path) and `?forceLoss=1` (device lost
  after the first frame); page contract in the header of `src/app/product.spec.ts`
  (test ids include `rejected`, `rejected-message`, `rejected-next`,
  `rejected-dismiss` and `iter-note`)
- `pnpm study:colour`: colour zoom-2 quality against bicubic on four
  `test-images/colour/` crops (seconds); writes `studies/results/colour.csv`
- `python scripts/make_colour_crops.py`: rebuilds `test-images/colour/` from
  Wikimedia Commons (Pillow, network; checks the licence tag)
- `/selftest?live=<photo>&colour=1` (dev only): grey versus colour frame timing
- `/viewer?sample=colour/<name>&size=<n>`: colour viewer (size a multiple of 32,
  at least 64), with chroma switches
- `pnpm study:filters`: filter-check study on the quadtree encoder (about 1 min);
  writes `studies/results/filters.csv` (decision 0010). `pnpm study:ladder`:
  ladder against iterated decode, original and bicubic; writes
  `studies/results/ladder.csv` (decision 0009)
- `/viewer?sample=<name>&size=<n>` (with `pnpm dev`): development viewer with the
  effect controls, zoom to 1024×, shimmer and a block inspector
- `pnpm study:adaptive`: quadtree and overlap quality study (CPU); writes
  `studies/results/adaptive.csv` (minutes; overlap rows are the slow part)
- `pnpm build`: verified at the product-ui close-out (builds `index.html` (the
  product), `selftest.html`, `viewer.html`, `explainer.html` and the
  `encode.worker` chunk)
- `pnpm shaders:check`: naga 30.0.2 validates `blend.wgsl`, `decode.wgsl`,
  `downsample.wgsl`, `ladder.wgsl`, `present.wgsl`, and `search.wgsl` and
  `stats.wgsl` each at RANGE 4, 8 and 16 (11 checks, 7 shader files)
- `pnpm test:gpu` (2026-11-28, after the homepage plates, shimmer and Step-button changes):
  45 Playwright tests passed (2.4 min), including the 29 product tests in
  `src/app/product.spec.ts` (flow, fallback, cancel, device loss during encode and in the live
  view, rejected input, slow startup, keyboard, reduced motion, axe, and the four "How it works"
  plate tests) and the drawer `/selftest` cases. Earlier (before the plates replaced the drawer
  panel): 43 tests, including 27 product tests. Stop any running `pnpm dev` first (the config starts its own). It
  previously also gained the ladder and colour `/selftest` cases and the
  `/viewer` smoke tests, grey and colour (16 Playwright tests at the colour
  close-out). Earlier
  description: Playwright, headed Chrome with WebGPU, runs the 42 encoder
  `/selftest` cases, the 13 decode cases (GPU vs `decodeReal`, tolerance 1 grey
  level), the 26 quadtree cases (GPU vs CPU `encodeQuadtree`), the 4 overlap decode
  cases (GPU vs `decodeOverlapped`) and the forced-fallback test (~50 s; last run
  at adaptive-blocks task 11)
- Dev only (run with `pnpm dev`, not in `pnpm test:gpu`):
  `/selftest?live=<photo>` (live dream-slider timing check) and
  `/selftest?bench=<photo>&size=<n>` (fixed vs adaptive vs overlapped encode and
  decode, PSNR at zoom 1 and 2, per-level timings; optional `&cpu=1`, `&live=0`;
  `@tiled-8`, `@constant`, `@gradient` are synthetic images)
