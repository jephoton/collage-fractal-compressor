# Implementation Plan: product-ui

## Overview

Requirements-first, test-driven: each top-level task writes its failing tests first, confirms they
fail for the expected reason, then implements the smallest change that passes. **[P]** marks
required fast-check properties (numbers from `design.md`). Browser tests run under Playwright
(`pnpm test:gpu`); start `pnpm dev` as a background process for interactive checks and stop it
afterwards.

Ownership: no author task. `src/core/decoder.ts` and `src/gpu/shaders/decode.wgsl` are never
edited. Author decisions Q1 to Q5 of the design have defaults; the code keeps each one in a single
constant so a later decision is a one-line change.

Order: pure core and state (1 to 3), checkpoint (4), encode job (5), live view and page skeleton
(6, 7), drawer (8), content, design and accessibility (9), measurements (10), checkpoint (11),
review (12), close-out (13).

No commits unless the author asks.

## Tasks

- [x] 1. Photo sizing (`src/core/photoprep.ts`)
  - [x] 1.1 Write failing tests (`src/core/photoprep.test.ts`): **[P] Property 1**; boundary values
    (63, 64, 95, 96 pixels; 512 and 513; 128 and 129 on the CPU limit); no upscaling of a 100×100
    image; RangeError for non-positive or non-integer input.
    - _Requirements: 1.3, 1.4_
  - [x] 1.2 Implement `prepSize` and the constants.
    - _Requirements: 1.3_

- [x] 2. Drawer iterates (`src/core/iterate.ts`)
  - [x] 2.1 Write failing tests (`src/core/iterate.test.ts`): **[P] Property 5** for grey and colour
    on synthetic encodings (16 to 64 px), n from 0 to 16; RangeError for mismatched sizes.
    - _Requirements: 5.2, 5.6_
  - [x] 2.2 Implement `iterateGrey` and `iterateColour` (via `decodeRealFrom` per step and
    `planesToRgba`).
    - _Requirements: 5.2, 5.6_

- [x] 2b. Kaleidoscope amount and animation (`src/core/effects.ts`, `src/core/animate.ts`, `shimmer.ts`)
  - [x] 2b.1 Write failing tests: **[P] Property 7** (extend `effects.test.ts`; existing tests
    unchanged), **[P] Property 8** and **[P] Property 9** (`animate.test.ts`); boundary values of the
    speed clamp (0.01, 0.02, 0.5, 0.6 Hz) and of α (0, one block, N − 1 blocks, 1).
    - _Requirements: 4b.1–4b.7_
  - [x] 2b.2 Implement `kaleidoscopeAmount` in `composeIsos` (seeded rank permutation, cached),
    `animateSettings`, `ANIMATION_PHASES`, and widen `needsAnimation`.
    - _Requirements: 4b.1–4b.7_
  - [x] 2b.3 `LiveViewer.setAnimation` (extend `liveviewer.test.ts`: an animated frame recomposes s/o;
    an animated kaleidoscope amount writes transforms only when the switched set changes; reduced
    motion freezes animation until Step; no allocation per frame). Grey and colour.
    - _Requirements: 4b.5, 4b.8_

- [x] 3. App state machine (`src/app/product/state.ts`, `config.ts`)
  - [x] 3.1 Write failing tests (`src/app/product/state.test.ts`): **[P] Property 2**, **[P]
    Property 3** (random event sequences), **[P] Property 4**; one example test per arrow of the
    state diagram, including the forbidden transitions.
    - _Requirements: 2.3, 2.5, 4.5, 4.7, 6.3, 6.5_
  - [x] 3.2 Implement the reducer, events, commands and `PRODUCT_EFFECTS`, `PRODUCT_SAMPLES`,
    `ENCODE_OPTIONS` (Q1, Q3, Q4).
    - _Requirements: 2.3, 2.5, 4.5, 4.6, 6.5_

- [x] 4. Checkpoint: `pnpm test` and `pnpm typecheck` pass.

- [x] 5. Encode job with cancellation and yielding
  - [x] 5.1 Write failing tests: `src/gpu/encoder.test.ts` / `qtdriver.test.ts` (fake device):
    **[P] Property 6** (same transforms with and without `yieldEvery`), and with `yieldEvery` the
    host loop awaits at least once on a large fake workload; `src/app/product/encodejob.test.ts`
    (fake worker and fake encoders): GPU success, per-plane fallback reported, CPU job posts the
    encodings back, cancel terminates the worker and a late GPU result is dropped.
    - _Requirements: 2.2, 2.3, 2.4_
  - [x] 5.2 Implement `yieldEvery` in the encoder host loops (default off), `encode.worker.ts`
    (imports `src/core` only) and `encodejob.ts`.
    - _Requirements: 2.1, 2.2, 2.3, 2.4_

- [x] 6. Live view (`src/app/product/liveview.ts`, `pumpkin.ts`)
  - [x] 6.1 Write failing tests: `liveview.test.ts` with a fake `LiveViewer` (settings and view are
    forwarded; `snapshotRgba` converts grey and colour windows exactly as the core does) and the
    `CpuLiveView` on a small synthetic encoding (frame renders; equal inputs give equal pixels).
    - _Requirements: 3.3, 3.5, 3.7_
  - [x] 6.2 Implement `GpuLiveView`, `CpuLiveView` and move the pumpkin from `explainer.ts` into
    `src/app/pumpkin.ts` (explainer imports it; its behaviour unchanged).
    - _Requirements: 3.3, 3.5, 3.7_

- [x] 7. Page: empty, loading, live, error (`index.html`, `product/main.ts`, `views.ts`, `input.ts`)
  - [x] 7.1 Write the failing Playwright tests (`src/app/product.spec.ts`): the flow of R9.1 up to
    the live state; drop a file; paste; a rejected file type; Cancel during loading; forced CPU path
    with its notice; GPU loss simulated with `?forceLoss=1` (a dev-only hook that destroys the
    device after the first frame) recovers on the CPU; a non-square photo (for example 384×256)
    encodes and displays; Download gives a PNG of the canvas size.
    - _Requirements: 1.1–1.3, 1.5, 2.1–2.4, 3.1–3.7, 6.1–6.4, 9.1, 9.2_
  - [x] 7.2 Build the page: drop zone, samples, loading view with elapsed timer and Cancel, live view
    with the dream slider, zoom and pan, More effects (negative, kaleidoscope with symmetry and
    amount, shimmer), an Animate switch per effect and one speed control, Reset, Download, the honesty
    line, error and notice views, footer links to the dev pages. Playwright (7.1) also asserts that an
    animated effect changes the picture over time without input and stays still under reduced motion
    until Step.
    - _Requirements: 1.1–1.6, 2.1–2.4, 3.1–3.7, 4.1–4.6, 6.1–6.4_

- [x] 8. How it works (`product/drawer.ts`)
  - [x] 8.1 Write the failing tests: Playwright (open, focus inside, scrub changes the picture,
    Escape closes and focus returns, reduced motion: no autoplay); a `/selftest` case comparing the
    drawer's GPU iterates with `iterateGrey`/`iterateColour` within the decode tolerance, on a square
    and a non-square photo.
    - _Requirements: 5.1–5.5, 9.1_
  - [x] 8.2 Implement the drawer (own decoders, capture 0..12, iterates as bitmaps, Play limited to
    4 steps per second, the three-step text).
    - _Requirements: 5.1–5.5_

- [x] 9. Content, design system and accessibility
  - [x] 9.1 Write the failing tests: token contrast (`src/app/product/tokens.test.ts`: text and UI
    pairs meet 4.5:1 and 3:1); Playwright keyboard-only pass over every control with focus-ring
    checks; `aria-valuetext` on sliders; reduced motion; axe (`@axe-core/playwright`, added as a dev
    dependency) with no serious or critical violations in empty, live and drawer-open states; layout
    at 360 px has no horizontal scroll.
    - _Requirements: 7.1–7.7_
  - [x] 9.2 Implement the CSS tokens and layout, the about section, the effect descriptions, the
    plain kaleidoscope names, and fix what the checks find. Simulate colour-vision deficiencies on a
    screenshot ([J], record the result).
    - _Requirements: 4.1–4.3, 7.1–7.6, 8.1–8.3_

- [x] 10. Measurements [M]
  - Encode time (adaptive, with yielding) and frame time on the reference GPU for a colour and a grey
    sample at 512; the longest main-thread task during the GPU encode (PerformanceObserver `longtask`);
    record in `docs/current-state.md`. If adaptive encode at 512 is too slow for the loading state
    (author's call, Q3), record it and switch `ENCODE_OPTIONS` only with the author.
    - _Requirements: 2.2, 9.3_

- [x] 11. Checkpoint: the five checks pass (`pnpm test`, `pnpm typecheck`, `pnpm shaders:check`,
  `pnpm build`, `pnpm test:gpu`), including the dev-page tests.

- [x] 12. Review
  - [x] 12.1 Run the `semantic_reviewer` on the diff (behaviour, state machine, error paths) and the
    `shader-reviewer` on the encoder `yieldEvery` change and the drawer's decoder use; fix high and
    medium findings; check the UI text against the honesty rules ([J], R8.4).
    - _Requirements: 8.4, 10.3_

- [x] 13. Close-out
  - [x] 13.1 Update `docs/current-state.md`, `docs/architecture.md` (the product modules, commands),
    `docs/roadmap.md` (M7a), `docs/kiro/handoff.md`, `docs/kiro/spec-seeds.md` §7 and the usage
    journal; record any author decision on Q1 to Q5 in `docs/decisions/0012-…`. List checks that could
    not run.
    - _Requirements: 10.4_

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "2b.1", "3.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "2b.2", "3.2"] },
    { "id": 2, "tasks": ["2b.3"] },
    { "id": 2.5, "tasks": ["5.1", "6.1"] },
    { "id": 3, "tasks": ["5.2", "6.2"] },
    { "id": 4, "tasks": ["7.1"] },
    { "id": 5, "tasks": ["7.2"] },
    { "id": 6, "tasks": ["8.1", "9.1"] },
    { "id": 7, "tasks": ["8.2"] },
    { "id": 8, "tasks": ["9.2"] },
    { "id": 9, "tasks": ["10"] },
    { "id": 10, "tasks": ["12.1"] },
    { "id": 11, "tasks": ["13.1"] }
  ]
}
```
