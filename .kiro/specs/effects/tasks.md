# Implementation Plan: effects

## Overview

Requirements-first. Each top-level task is one coherent unit with test sub-tasks first
(TDD): write the failing tests derived from the acceptance criteria, confirm they fail
for the expected reason, then implement the smallest change that passes. Property tests
marked **[P]** are required, run in Node and ship in the same top-level task as the code
they cover (Property numbers refer to `design.md`, "Correctness Properties"). Test
sub-tasks that the workflow marks optional with `*` are only the block inspector's;
every other test is required here, because the project rules require tests with every
`src/core` function.

Ownership: **no author task in this spec.** `src/core/decoder.ts` and
`src/gpu/shaders/decode.wgsl` are never edited (the `guard-author-owned` hook blocks it;
do not work around a block). `decoder.ts` in `src/gpu` is agent-owned host code and is
extended. New shaders `ladder.wgsl` and `present.wgsl` are agent-owned; comment the why
(workgroup size, no workgroup memory, why no barrier, coordinate maths) as `gpu.md`
requires.

Prerequisites: `naga` on PATH, Google Chrome installed, `gpu-encoder`, `gpu-decoder` and
`adaptive-blocks` done. Tasks that need a browser (10.4, 12, 15, 17.3) need a desktop
session with a GPU; the dev server (`pnpm dev`) is started by the user, not by the agent.

Order: core mappings (1 to 7), checkpoint (8), GPU host pieces (9, 10), live viewer and
page (11, 12), checkpoint (13), review (14), measurements (15), filter study (16),
optional inspector (17), close-out (18). The filter study (16) needs only the core
mappings and can run in parallel with the GPU tasks.

No commits unless the author asks. Leave the working tree for review.

## Tasks

- [x] 1. Isometry composition (`src/core/isometry.ts`)
  - [x] 1.1 Write failing tests (`src/core/isometry.test.ts`)
    - **[P] Property 7**: `compose(a, b)` index map equals the composition of the maps for
      all a, b in 0 to 7 and n 1 to 16; associativity; `compose(a, inverse(a)) = 0`;
      `compose(compose(a, e), inverse(e)) = a`.
    - Example: `inverse(1) = 3`, `inverse(3) = 1`, flips and transposes are self-inverse.
    - _Requirements: 5.1, 5.2_
  - [x] 1.2 Implement `compose` and `inverse`
    - Add the two exports to `isometry.ts` using a lookup table built once from
      `forwardMap(·, 2)`; do not change existing exports. Keep `src/core` imports local.
    - _Requirements: 5.1, 5.2, 15.2_

- [x] 2. Contrast mappings and domain means (`src/core/effects.ts`)
  - [x] 2.1 Write failing tests (`src/core/effects.test.ts`)
    - **[P] Property 1** (`contrastScale`: bounds, sign, monotone in λ, ordering around 0,
      λ = 0 and ±1 values), **[P] Property 2** (`negativeScale`), **[P] Property 3**
      (`retargetOffset` mean preservation).
    - Unit tests: RangeErrors for λ = 1.01, −1.01, NaN, Infinity, sMax = 0 and 1, t = −0.01
      and 1.01; `domainMeans` equals a brute-force mean on a small plane, RangeError when a
      domain rectangle leaves the source, results in transform order.
    - Boundary values: λ and t at −1, 0, 1, 0.5 and one step inside and outside.
    - _Requirements: 1.1–1.5, 2.1–2.3, 3.1–3.4_
  - [x] 2.2 Implement `contrastScale`, `negativeScale`, `retargetOffset`, `domainMeans`
    - sign(0) = 0 (design D3); clamp s to ±sMax before mapping; f64 accumulation in
      `domainMeans`. Nothing else in the file yet.
    - _Requirements: 1.1–1.5, 2.1–2.3, 3.1–3.3_

- [x] 3. Shimmer and effect clock (`src/core/shimmer.ts`)
  - [x] 3.1 Write failing tests (`src/core/shimmer.test.ts`)
    - **[P] Property 9** (bounds, periodicity, frequency cap, a = 0 gives 1),
      **[P] Property 11** (clock under reduced motion, user step, dt clamp at 100 ms),
      **[P] Property 12** (`needsAnimation` false for shimmer off or reduced motion).
    - Unit tests: `blockPhase` is deterministic and in [0, 2π); different seeds give
      different phases for at least one index; hz above the cap behaves as the cap.
    - _Requirements: 6.1–6.3, 7.1–7.5_
  - [x] 3.2 Implement `blockPhase`, `shimmerScale`, `advanceClock`, `needsAnimation`
    - Integer hash of (index, seed) for phases; `SHIMMER_MAX_HZ = 1`; pure, no `Date` or
      `performance` use.
    - _Requirements: 6.1–6.3, 7.1–7.5_

- [x] 4. Effect composition and flags (`src/core/effects.ts`)
  - [x] 4.1 Write failing tests (extend `src/core/effects.test.ts`)
    - **[P] Property 4** (`composeSO`: finite, |s″| ≤ sMax, mean preserved within 1e-3,
      neutral identity in f32, determinism), **[P] Property 5** (contraction through
      `decodeRealFrom` on composed transforms), **[P] Property 6** (disabled effects equal
      neutral settings for `composeSO` and `composeIsos`), **[P] Property 8** (`composeIsos`:
      validity with `validateTransforms`-equivalent checks in core, e = 0 identity, equals
      `compose(e, iso)`), **[P] Property 10** (shimmer off ignores time).
    - Unit tests: `EFFECT_IDS`, `EFFECTS_ENABLED` all true, `DEFAULT_SETTINGS` (shimmer off,
      amplitude 0.5, 0.5 Hz, extra isometry 0, default kaleidoscope choice 4 when switched
      on); chained retargets equal the single retarget (design algorithm note);
      `dreamRange` with abstraction disabled is [0, 1]; `controlsFor` over all 32 flag
      subsets omits exactly the disabled ids; RangeErrors for length mismatch and invalid
      settings.
    - _Requirements: 3.5–3.9, 4.1–4.4, 5.3, 5.4, 6.4–6.6_
  - [x] 4.2 Implement `composeSO`, `composeIsos`, flags, defaults, `dreamRange`, `controlsFor`
    - Order dream or abstraction, negative, shimmer; one retarget from the original (o, s)
      to the final s; disabled effects are neutral. `composeIsos` returns a `Uint8Array`
      of isos only.
    - _Requirements: 3.5–3.9, 4.1–4.4, 5.3, 5.4, 6.4–6.6_

- [x] 5. View maths (`src/core/viewport.ts`)
  - [x] 5.1 Write failing tests (`src/core/viewport.test.ts`)
    - **[P] Property 13** (`scaleLevelFor`), **[P] Property 14** (`clampView`, `zoomAt`
      anchor invariance, `panBy` clamp and round trip), **[P] Property 15**
      (`viewSampleOffset` monotone, bounded, below 2^32).
    - Unit tests: RangeErrors (output size 0 and 4097, photo size 0); `toZ64(1) = 64`;
      zoom 1 centred view has origin 0 and sample offset i at K = 1; z = 2 at K = 2 samples
      every K-scale pixel; the z = 2.0001 boundary gives level 2.
    - _Requirements: 8.1–8.7_
  - [x] 5.2 Implement `viewport.ts`
    - Constants `BASE_ZOOM`, `LEVEL_MAX`, `ZOOM_MAX`, `MAX_VIEW`; integer-only
      `viewSampleOffset` (design D10); `viewOrigin` computed on the host from the clamped
      view.
    - _Requirements: 8.1–8.7_

- [x] 6. Scale ladder reference (`src/core/ladder.ts`)
  - [x] 6.1 Write failing tests (`src/core/ladder.test.ts`)
    - **[P] Property 16** (`ladderStep` equals `decodeRealFrom(enlarge(·, 2), ts, 2k, 1)`,
      difference 0), **[P] Property 17** (`ladderPixel` and `ladderView` equal the repeated
      `ladderStep` canvas, sampled at `viewOrigin + viewSampleOffset`), **[P] Property 18**
      (range, L = 0 identity, contraction in the base), **[P] Property 19 (cell map part)**
      (`rangeCellMap` names a block containing the cell).
    - Unit tests: RangeErrors (origin not a multiple of 4, L = 11, base size mismatch,
      transforms that do not tile); a pinned small example for one level worked by hand
      from the formula of design D1; all 8 isometries appear in the synthetic test
      encoding (as `synthetic.test.ts` does).
    - Images 16 to 48 px; 25 to 50 runs for the canvas-based properties.
    - _Requirements: 9.1–9.8_
  - [x] 6.2 Implement `ladder.ts`
    - `rangeCellMap`, `ladderStep` (via the same pixel formula, `Math.fround` and clamp per
      level), `ladderPixel` (walk down, fold up), `ladderView`. Import only from
      `src/core`. No change to `realdecode.ts` or `decoder.ts`.
    - _Requirements: 9.1–9.8, 15.2_

- [x] 7. Pacing and scheduling (`src/core/pacer.ts`)
  - [x] 7.1 Write failing tests (`src/core/pacer.test.ts`)
    - **[P] Property 20** (`schedulerNext`: coalescing, one update per tick, exactly
      SETTLE_FRAMES settle ticks, then idle), **[P] Property 21** (`chooseIterations`:
      bounds, monotone, mMax when it fits in half the budget).
    - Unit tests: constants (`FRAME_BUDGET_MS`, `SETTLE_FRAMES` = 8, `M_MAX` = 8,
      `M_MIN` = 1); invalid inputs (non-positive times) throw RangeError.
    - _Requirements: 12.1–12.3_
  - [x] 7.2 Implement `pacer.ts`
    - Pure transition function and `chooseIterations`; no timers, no DOM.
    - _Requirements: 12.1–12.3_

- [x] 8. Checkpoint: core complete
  - Ensure `pnpm test` and `pnpm typecheck` pass; ask the user if questions arise.

- [x] 9. GPU pure helpers and decoder host additions (`src/gpu/ladderlayout.ts`, `src/gpu/decoder.ts`)
  - [x] 9.1 Write failing tests
    - `src/gpu/ladderlayout.test.ts`: **[P] Property 19 (layout part)** (params round-trip,
      limits monotone, `buildCellMap` equals `rangeCellMap` and locates blocks), dispatch
      size for non-multiples of 8, RangeErrors.
    - `src/gpu/decoder.test.ts` (fake device, extend, existing tests unchanged): 
      `updateTransforms` writes only the transform buffer (one `writeBuffer`), keeps the
      image and iteration count, throws RangeError when a field other than `iso` differs,
      and rejects a wrong length; accessors `transformBuffer` and `soBuffer` return the
      live buffers.
    - _Requirements: 5.5, 10.1, 10.2_
  - [x] 9.2 Implement
    - `ladderlayout.ts` (pure, no WebGPU globals; params 48 bytes, 12 words). In
      `decoder.ts` add `updateTransforms`, `transformBuffer`, `soBuffer` only. Do not touch
      `decode.wgsl`.
    - _Requirements: 5.5, 10.1, 10.2, 10.9_

- [x] 10. Ladder and present on the GPU (`ladder.wgsl`, `present.wgsl`, `ladder.ts`, `present.ts`)
  - [x] 10.1 Write failing tests first
    - `src/gpu/ladder.test.ts` and `src/gpu/present.test.ts` (fake device): bind group
      follows the decoder's current image after `step`; one dispatch per pass;
      `limit-insufficient` for oversize output or level; device-lost failure; `Present` records
      one render pass and no readback.
    - `src/app/selftest-ladder.ts`: GPU `LadderView` vs `ladderView` for L = 0 to 4, several
      origins and sizes on a 64 × 64 photo crop (default quadtree parameters), the dream s/o
      case (λ = 0.8 through `composeSO`), composed isos e = 4 and one rotation, plus a decode
      case: GPU decode with composed isos vs `decodeReal` (R5.7). Wire into `selftest.ts`; add
      assertions to `selftest.spec.ts` (all ladder cases present, pass, really ran; skipped
      cases listed with their limit). Cases report "waiting" until the shader exists.
    - Comment lint test for both shaders (like `search-comments.test.ts`) pinning the
      required explanations (R10.8).
    - _Requirements: 5.7, 10.4, 10.6, 10.7, 10.8, 11.1_
  - [x] 10.2 Write the shaders
    - `ladder.wgsl` per design D11 and the bindings of "Shaders (agent-owned)"; workgroup
      8 × 8, bounds check, private array of `LEVEL_MAX` pairs, integer sampling of D10, the
      isometry `switch` with a comment pointing at `isoSourceCoord` as the answer key.
      `present.wgsl` per D8. Add both to `scripts/hooks/check-wgsl.mjs` and run
      `pnpm shaders:check`. No barrier in non-uniform control flow (there is none).
    - _Requirements: 10.3, 10.8, 11.1_
  - [x] 10.3 Implement the host classes
    - `LadderView` (bind groups per decoder buffer, `run`, `output`, `resize`, `readback`,
      `destroy`; explicit layouts, error scopes via `withErrorScopes`), `Present`
      (render pipeline, canvas format, fullscreen triangle). Failures are `GpuFailure`.
    - _Requirements: 10.3, 10.4, 10.5, 10.7, 11.1_
  - [x] 10.4 Run the oracle on a GPU
    - Run `pnpm test:gpu` (desktop session) and iterate until all ladder cases and the
      composed-iso decode case pass within DECODE_TOL and the existing 85 cases stay green.
      Record worst difference per case and the adapter in the task notes. Run `pnpm test`,
      `pnpm typecheck`, `pnpm shaders:check`.
    - _Requirements: 5.7, 10.5, 10.6_

- [x] 11. Live viewer orchestration (`src/gpu/liveviewer.ts`)
  - [x] 11.1 Write failing tests (`src/gpu/liveviewer.test.ts`, fake device)
    - A frame with a changed λ calls `composeSO`, one `updateSO`, no `updateTransforms`,
      `step(m)` with m from the Pacer, one ladder run, one present; a kaleidoscope change
      calls `updateTransforms` and does not reallocate; a frame with no input outside settle
      does no work; reduced motion freezes time unless `stepClock` is called; a disabled
      effect flag makes its setting have no effect.
    - _Requirements: 4.5, 5.6, 7.6, 11.2, 12.1_
  - [x] 11.2 Implement `LiveViewer`
    - Join `composeSO`, `composeIsos`, `domainMeans` (computed once per encoding),
      `FrameScheduler`, `chooseIterations`, `GpuDecoder`, `LadderView`, `Present`. Report
      per-frame ms (decode step, total to `onSubmittedWorkDone`) for the Pacer and the
      page. Failures are surfaced as `GpuFailure`, never swallowed.
    - _Requirements: 4.5, 5.6, 7.6, 11.2, 12.1–12.3_

- [x] 12. Development viewer page (`src/app/viewer.html`, `viewer.ts`, `viewer.spec.ts`)
  - [x] 12.1 Write the failing Playwright smoke (`src/app/viewer.spec.ts`)
    - Load a sample; assert controls built from `controlsFor`; move the dream slider and
      assert the checksum changes; set zoom at level 3 or higher and assert it changes;
      assert stability without input; assert no GPU error; keyboard-only operation of the
      sliders; a reduced-motion run where shimmer time does not advance by itself and the
      step button advances it; a forced-fallback run showing the failure message.
    - _Requirements: 4.5, 7.7, 11.3–11.7_
  - [x] 12.2 Build the page
    - Plain TypeScript and DOM, CSS with custom properties; register `viewer.html` in the
      Vite config like `selftest.html`. Controls per R11.3, built only from `controlsFor`;
      visible focus; the honesty line (R11.4); `window.__viewer` (R11.5); CPU path for images
      of at most 128 × 128 using the core references (R11.6); a link from `index.html`
      beside the self-test link. Not the product UI: no drawer, no polish (R11.8).
    - _Requirements: 4.5, 7.6, 7.7, 11.3–11.8, 15.3_

- [x] 13. Checkpoint: pipeline complete
  - Ensure `pnpm test`, `pnpm typecheck`, `pnpm shaders:check`, `pnpm build` and
    `pnpm test:gpu` pass; ask the user if questions arise.

- [x] 14. Shader and host review
  - [x] 14.1 Run the `shader-reviewer` agent and fix findings
    - Start `pnpm dev` first so it can open `/selftest` and `/viewer` through the
      Playwright MCP. Scope: `ladder.wgsl`, `present.wgsl`, `ladder.ts`, `present.ts`,
      `liveviewer.ts`, the `decoder.ts` additions, against `gpu.md` and the brief. It
      reports; it does not edit. Fix every high and medium finding in agent-owned code,
      list low findings and anything for the author in `docs/current-state.md`, and rerun
      the five check commands until green.
    - _Requirements: 15.5, 15.6_

- [x] 15. Measurements (dev pages, results in docs)
  - [x] 15.1 Ladder quality study (`studies/ladderstudy.ts`, `pnpm study:ladder`)
    - Tests first (`studies/ladderstudy.test.ts`): PSNR plumbing on a tiny image, CSV schema.
      Then implement: for the three named photos (256 × 256 crops, default quadtree) compare
      the ladder at K = 2, 4, 8 with the iterated full decode (12 iterations from mid-grey)
      and with the original photo (zoom 2 per decision 0008 D14: downsample, encode, zoom),
      next to bicubic. Writes `studies/results/ladder.csv`. The finding feeds Q1 and decision
      0009; it is not a gate.
    - _Requirements: 9.2, 12.6, 15.3_
  - [x] 15.2 Extend the dev timing page
    - Replace the throwaway mapping in `src/app/selftest-live.ts` with `composeSO`, present
      to a canvas instead of readback, and add the ladder-pass timing at L = 0, 5, 10 for a
      1024 × 1024 output. Keep the sweep method (100 updates, three sweeps, m = 8, 512 × 512
      photo) and add the warm-versus-cold check at λ = 1 and at the end. Also record a
      qualitative judgement of the shimmer amplitude and the kaleidoscope order (Q3, Q4).
    - _Requirements: 12.4, 12.5_
  - [x] 15.3 Run and record
    - Run on the reference GPU (desktop session). Record in `docs/current-state.md` "Known
      findings": adapter, Chrome version, OS, image type, medians and worst times, whether the
      16.7 ms target holds, the Pacer's m if it had to lower it, what was not measured (R12.6).
      State plainly if the target is missed.
    - _Requirements: 12.4–12.6_

- [x] 16. Filter-check study on the M5 encoder (`studies/filters.ts`, `studies/filtercheck.ts`)
  - [x] 16.1 Write failing tests (`studies/filters.test.ts`)
    - **[P] Property 22** (per-leaf fit exact on a·P + b data; tone-curve-plus-kernel fit
      recovers a known curve and kernel), **[P] Property 23** (`claimVerdict` monotone,
      thresholds 3 dB and 30 dB), plumbing on a tiny encoding (CSV columns, PSNR of identical
      images is the cap value, aligned and shifted grids cover every pixel once).
    - _Requirements: 13.3–13.6_
  - [x] 16.2 Implement the study and the script
    - `filters.ts` (pure fits per design D14, claim rule), `filtercheck.ts` (protocol of
      R13.2, `--overlap` option off by default), `pnpm study:filters`, output
      `studies/results/filters.csv`, summary on stdout including the limits of R13.7. Uses
      `src/core` only.
    - _Requirements: 13.1–13.4, 13.7_
  - [x] 16.3 Run and record
    - Run `pnpm study:filters` (minutes on the CPU; add `--overlap` only if time allows).
      Write decision `docs/decisions/0010-filter-check-on-adaptive-encoder.md` (Proposed): the
      numbers, the verdict per effect, sample limits, and the KIV outcome input for
      `product-ui` (which effects are worth shipping). Update the "Effects vs pixel filters"
      finding in `docs/current-state.md`: the old numbers stay labelled as the fixed 8 × 8
      throwaway; the new ones are the quotable ones. Do not edit README or product copy with
      the numbers.
    - _Requirements: 13.6, 13.7, 15.4_

- [x] 17. Block inspector (optional)
  - [x] 17.1 Write failing tests (`src/core/inspect.test.ts`)
    - **[P] Property 24**: returned range rectangle contains the pixel; domain rectangle inside
      the photo; levels 0 to 3.
    - _Requirements: 14.1, 14.2_
  - [x] 17.2 Implement `inspectPixel` (`src/core/inspect.ts`)
    - Reuses `rangeCellMap` and the level walk of `ladderPixel`; returns index, rectangles,
      iso, s and o of the first level.
    - _Requirements: 14.1, 14.2_
  - [x] 17.3 Show it in the dev viewer
    - Pointer hover and arrow-key focus show the result in a readout; add one Playwright
      assertion.
    - _Requirements: 14.3_

- [x] 18. Close-out and records
  - [x] 18.1 Decision records
    - `docs/decisions/0009-scale-ladder-zoom.md` (Proposed): the ladder definition, options A to
      D of D1, the measured difference from the iterated decode, Q1 and Q2 outcomes, what the
      author would change in `decode.wgsl` for option D. Record Q3 to Q8 outcomes from tasks 15
      and 16 (kaleidoscope order, shimmer defaults, thresholds). Set 0010 as written in 16.3.
    - _Requirements: 15.4_
  - [x] 18.2 Update the project records
    - `docs/current-state.md` (M6 status, test counts, timings, known issues, next step
      `colour` then `product-ui`; mark the filter-check follow-up of `adaptive-blocks` done and
      the KIV note with the result), `docs/architecture.md` (new modules, `/viewer`,
      `pnpm study:filters`, `pnpm study:ladder`, test counts), `docs/kiro/spec-seeds.md` §6
      (mark delivered, note the ladder), `docs/kiro/usage-journal.md` (properties that caught
      bugs, the shader review, the ladder design change from the seed's "viewport decode"),
      `docs/kiro/handoff.md` if it lists specs. Use repository-relative paths only. List any
      check that could not run.
    - _Requirements: 15.1, 15.3, 15.4, 15.6_

## Notes

- Tasks marked `*` are optional and can be skipped for a faster path to the cut line
  (M0 to M6 with the dream slider and zoom); only the inspector is optional.
- Each task references the requirement clauses it satisfies; properties reference their
  design numbers.
- Do not start task N+1 inside task N. No commits unless the author asks.
- If the 16.7 ms target is missed (15.3), the first remedy is the Pacer lowering m and a
  smaller canvas, not a shader change; record the measurement either way.
- If `shader-reviewer` finds an issue in `decode.wgsl`, report it for the author; do not
  edit the file.

## Task Dependency Graph

Tasks 1 to 7, 9 to 12, 14 to 18 have decimal leaves; checkpoints 8 and 13 are not in the
graph. Leaves that write the same file are in different waves (`effects.ts`: 2.x then 4.x;
`decoder.test.ts`: 9.1 only; `selftest.ts`, `selftest.spec.ts`: 10.1 only;
`docs/current-state.md`: 15.3, 16.3, 18.2; `viewer.ts`: 12.2 then 17.3).

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "3.1", "5.1", "6.1", "7.1", "9.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "3.2", "5.2", "6.2", "7.2", "9.2"] },
    { "id": 2, "tasks": ["4.1", "10.1", "10.2"] },
    { "id": 3, "tasks": ["4.2", "10.3", "16.1", "17.1"] },
    { "id": 4, "tasks": ["10.4", "11.1", "15.1", "16.2", "17.2"] },
    { "id": 5, "tasks": ["11.2", "12.1"] },
    { "id": 6, "tasks": ["12.2"] },
    { "id": 7, "tasks": ["14.1"] },
    { "id": 8, "tasks": ["15.2", "17.3"] },
    { "id": 9, "tasks": ["15.3"] },
    { "id": 10, "tasks": ["16.3", "18.1"] },
    { "id": 11, "tasks": ["18.2"] }
  ]
}
```
