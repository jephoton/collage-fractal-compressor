# Tasks: adaptive-blocks

Design-First. Each task maps to requirements in `requirements.md` and decisions in
`design.md` (D*n*). Property tests marked **[P]** are required, run in Node, and ship
in the same task as the code they cover (Property numbers refer to `design.md` §13).

Ownership: **no author tasks in this spec.** `src/core/decoder.ts` and
`src/gpu/shaders/decode.wgsl` are never edited (the `guard-author-owned` hook blocks
it; do not work around a block). `search.wgsl` is agent-owned but the author reads it
for exercise L3: keep it commented and keep `search-comments.test.ts` green.

Prerequisites: `naga` on PATH, Google Chrome installed, `gpu-encoder` and
`gpu-decoder` done. Tasks needing a browser (8, 10, 12) need a desktop session with
a GPU; the dev server (`pnpm dev`) is started by the user, not by the agent.

Ordering: CPU specification first (1, 2), then the study that fixes the threshold (3),
then the pure GPU helpers (4), the shader (5), the encoder refactor and dispatch cap
(6), the GPU quadtree encoder (7) and its oracle (8), the overlapped decoder (9) and
its oracle (10), review (11), measurements (12), close-out (13).

No commits unless the author asks.

## CPU specification

- [ ] 1. Quadtree encoder (`src/core/quadtree.ts`, `src/core/encoder.ts`)
  - Add optional `splitThreshold?: number` to `EncodeParams` in `encoder.ts` (D5); no
    other change there.
  - `quadtree.ts`: `QuadtreeParams`, `DEFAULT_QUADTREE_PARAMS` (minRange 4, maxRange
    16, domainStride 8, threshold placeholder 4, replaced in task 3), `strideAt`,
    `levelSizes`, `bestFitBlock` (same loop body and tie rule as `encodePlane`; a pool
    memoised per size; moments accumulated in `encodePlane` order so results are
    bit-identical), `quadrants`, `encodeQuadtree`, `isCanonicalOrder`. RangeErrors for
    R1.8 and R1.9 with messages naming the rule. Do not change `encodePlane`.
  - **[P]** Property 1: tiling, sizes, alignment, domain bounds, canonical order.
  - **[P]** Property 2: split rule (use `bestFitBlock` on each leaf's parent).
  - **[P]** Property 3: |s| ≤ sMax, code ranges, quantised RMS recomputed from codes
    (the test recomputes from pixels; it must not import from `src/gpu`).
  - **[P]** Property 4: threshold refinement, and `Infinity` gives uniform `maxRange`.
  - **[P]** Property 5: `minRange = maxRange = 8` equals `encodePlane`.
  - **[P]** Property 6 (quadtree part): determinism.
  - Unit tests: RangeErrors (size not a multiple of 16, smaller than 32, `minRange >
    maxRange`, negative and NaN threshold); a pinned PSNR guard on a 64×64 synthetic
    or study-crop image (quadtree at zoom 1 ≥ fixed 8×8 − 0.1 dB, so adaptive does
    not lose accuracy at the default threshold; record the value in the test comment).
  - Images in properties are 32 to 64 px per side so CPU encoding stays quick.
  - _Requirements: R1.1–R1.10, R2.1–R2.8, R15.2, R15.3_

- [ ] 2. Overlapped grids (`src/core/overlap.ts`)
  - `OVERLAP_SHIFTS`, `overlapPad`, `shiftedPlane` (edge-replicated, D9),
    `encodeOverlapped` (four `encodeQuadtree` calls), `tentWeights`, `blendWeights`
    (normalised, cropped to the photo canvas, D10), `blendPlanes`, `decodeOverlapped`
    (`decodeReal` per grid, crop at L·k, blend). RangeError when a side is not a
    multiple of 16 (R5.5). `src/core` imports only from `src/core`.
  - Mixed-size decode acceptance (Property 7): in `src/gpu/decodelayout.test.ts` or a
    new `src/gpu/qtcompat.test.ts` (tests may import both sides; the boundary is for
    source files), check `validateTransforms`, `buildRangeMap` and `decodeReal`
    contraction on quadtree encodings.
  - **[P]** Property 7: acceptance and contraction with mixed block sizes.
  - **[P]** Property 8: shifted plane size, crop returns the photo, leaf alignment.
  - **[P]** Property 9: weights in (0, 1], normalised weights positive, sum to 1.
  - **[P]** Property 10: blend within input range; four equal planes give the plane.
  - **[P]** Property 11: uniform shifted 16-tents sum to a constant away from borders.
  - **[P]** Property 6 (overlap part): determinism of `encodeOverlapped`,
    `blendWeights`, `decodeOverlapped`.
  - Unit tests: `decodeOverlapped` at zoom 1 and 2 on a 32×32 image has the right
    size; zero iterations equals the blended enlarged start (R7.3); RangeError case.
  - _Requirements: R3.1, R3.2, R5.1–R5.5, R6.1–R6.6, R7.1–R7.3, R15.2, R15.3_

- [ ] 3. Quality study and threshold choice (`studies/adaptive.ts`, decision 0008)
  - `studies/adaptive.ts` and `pnpm study:adaptive` (add to `package.json`; reuses
    the study helpers): for the photos named in R14.1 plus up to five more study
    photos, 256×256 greyscale centre crops. Zoom 1: encode, `decodeReal` from
    mid-grey (state iterations, 12 as before), PSNR vs the crop. Zoom 2: box-downsample
    the 256 crop to 128, encode, decode at zoom 2, PSNR vs the 256 crop (the
    original). Variants: fixed 8×8, quadtree at thresholds {2, 3, 4, 6, 8, 12}, quadtree
    plus overlap at the chosen candidates, bicubic enlargement (Catmull-Rom, helper in
    `studies/`, with a unit test) at zoom 2. Also try the level-4 domain stride of 8
    (Q1) and record the effect.
  - Output `studies/results/adaptive.csv` (photo, variant, threshold, stride, leaves
    per size, PSNR zoom 1, PSNR zoom 2, encode seconds). CPU encode of overlap on 256²
    takes minutes: allow the overlap rows on the three named photos only.
  - Pick `DEFAULT_QUADTREE_PARAMS.splitThreshold` (and the level-4 stride rule if
    Q1 says so) from the knee of PSNR against leaf count; update `quadtree.ts` and the
    pinned test comment. Write `docs/decisions/0008-adaptive-block-parameters.md`
    (Proposed): threshold, strides, shift 8 with edge-replicate padding, WG 128 at
    size 16, blend on the GPU, the numbers, the honesty caveats (R4.5). Unit test for
    the study's PSNR plumbing on a tiny image (like `studies/pipeline.test.ts`).
  - Do not claim the prototype numbers (decision 0005); report what this run measures.
  - _Requirements: R4.1–R4.5, R14.6_

- [ ] 3a. Checkpoint: ensure `pnpm test` and `pnpm typecheck` pass; ask the user if questions arise.

## Pure GPU helpers and shaders

- [ ] 4. Size-generic pure helpers (`src/gpu/layout.ts`, `buffers.ts`, `fitmirror.ts`, `refit.ts`, new `qtlayout.ts`, `qtdriver.ts`)
  - `layout.ts`: `domainGridFor(size, width, height, stride)` (the existing
    `domainGrid` calls it with size 8; behaviour unchanged). `buffers.ts`: `Params`
    carries `rangeSize` in the former `pad0` word (`packParams` / `unpackParams`
    round-trip), `packRangeList` home or re-export, `requiredLimits` generalised by
    size with the old signature kept working. `fitmirror.ts`: `epsilonTerms` and
    `epsilonBound` take the block size (default 8; `N_PIX` stays exported for 8).
    `refit.ts`: thread a `size` parameter (default 8) through `exactMoments`,
    `refitFinalists`, `saaMaxOf`, `sbbCOf`, `buildPool`, `lazyPool`, `exactScanBlock`,
    `resolveBlock`. All existing tests must stay green unchanged.
  - `qtlayout.ts` and `qtdriver.ts` as in design §4.3: `levelsFor`, `initialRanges`,
    `childRanges`, `packRangeList`, `leafOrderKey`, `sortCanonical`, `WORK_BUDGET`
    (2e9, comment with the calibration of D8), `workEstimate`, `planWork` (built on
    `planDispatches`), `requiredQuadtreeLimits`, `searchShaderSource(template, size)`
    (replaces exactly the `RANGE` and `WG` declarations; throws if a declaration is
    missing), `runQuadtree`. Pure, no WebGPU globals.
  - **[P]** Property 12: substitution changes only two lines; workgroup memory ≤ 16 384
    for sizes 4, 8, 16 with their WG.
  - **[P]** Property 13: host `resolveBlock` at sizes 4, 8, 16 equals `bestFitBlock`
    (with a stand-in finalist list built from the CPU ranking); `epsilonBound` monotone.
  - **[P]** Property 14: `runQuadtree` with a CPU search equals `encodeQuadtree`.
  - **[P]** Property 15: `sortCanonical` idempotent and canonical; `childRanges`.
  - **[P]** Property 16: `planWork` covers once, in order, within budget and limit.
  - Unit tests: `requiredQuadtreeLimits` for 512×512; `planWork` for the level-4
    worst case at 512×512 gives several dispatches; a single huge range still gets one.
  - _Requirements: R8.3, R8.6, R8.9, R9.2–R9.5, R11.1, R11.2, R15.2, R15.3_

- [ ] 5. Search and stats shaders for sizes 16, 8, 4 (`search.wgsl`, `stats.wgsl`, `scripts/hooks/check-wgsl.mjs`)
  - `search.wgsl`: `const RANGE`, `const WG` (and `N_PIX = RANGE²`), range list
    binding (`array<vec2<u32>>`) replacing the raster-index maths (D6), domain window
    RANGE×RANGE in the half image, `bCopies` and reduction arrays sized from the
    constants, tree reduction from `WG / 2`, load loop strided by `WG`,
    `@workgroup_size` from `WG`. Keep the finalists, the tie key and the barrier
    structure; keep comments in the established style and add the why of `RANGE` /
    `WG` and of 128 at size 16. `stats.wgsl`: same constants, range stats from the
    list, domain stats over RANGE×RANGE windows.
  - Never put a barrier in non-uniform control flow; the dispatch-end early return
    stays uniform.
  - Extend `check-wgsl.mjs` to validate `search.wgsl` and `stats.wgsl` at sizes 4, 8
    and 16 (write the substituted text to a temp file, run naga, delete it); keep the
    single-file check for the other shaders. Update `search-comments.test.ts` for new
    comment requirements without weakening existing ones.
  - Create `src/gpu/shaders/blend.wgsl` here as well (agent-owned): bindings of
    design §4.4, `@workgroup_size(8, 8, 1)`, bounds check, comment block (inputs,
    outputs, why no workgroup memory, crop offset).
  - Run `pnpm shaders:check` (all pass) and `pnpm test`.
  - _Requirements: R8.1–R8.8, R12.2_

- [ ] 6. Make `encodeGpu` size-generic and add the dispatch cap (`src/gpu/encoder.ts`, `src/gpu/auto.ts`)
  - Refactor the passes in `encoder.ts` so a level routine takes (size, Range_List,
    domain grid): per-level `Params` with `rangeSize`, range-list buffer, stats for
    that size, search compiled from `searchShaderSource(searchSrc, size)`, plan from
    `planWork`, **one `queue.submit` per dispatch** (R11.3), one staging readback per
    call. `encodeGpu` (fixed 8×8) becomes a thin caller with the raster list, so the
    42 existing cases are the regression gate for the shader generalisation.
    `maxRangesPerDispatch` and a new `workBudget` option keep working (R11.5).
  - Fake-device unit test: dispatches are submitted separately and counted; options cap.
  - Run `pnpm test:gpu` (needs a desktop session): 42 encoder, 13 decode and fallback
    all green; record encode times for `timing-512` before and after in the task notes
    (one submit vs default plan, R11.6). `pnpm shaders:check`, `pnpm test`,
    `pnpm typecheck`.
  - _Requirements: R8.2, R8.5, R11.3–R11.6, R10.6_

## GPU quadtree

- [ ] 7. GPU quadtree encoder and `encodeAuto` (`src/gpu/qtencoder.ts`, `src/gpu/auto.ts`)
  - `encodeGpuQuadtree(gpu, plane, params, options)` per D7: upload and shrink once;
    per level: search the pending list (task 6 routine), one readback, host
    `resolveBlock` at that size, decide splits, next list via `childRanges`; assemble
    leaves with `sortCanonical`. Return per-level `ranges`, `unresolved`, `dispatches`,
    `deviceMs`, `hostMs` and the total `gpuMs`. Limits through
    `requiredQuadtreeLimits`; invalid input throws the CPU RangeErrors; failures are
    `GpuFailure` with Fallback_Codes.
  - Use `runQuadtree` for the loop with a `searchLevel` that calls the GPU routine, so
    the orchestration is the code Property 14 tests.
  - `auto.ts`: `adaptive` option; failure paths run `encodeQuadtree`; behaviour without
    the option unchanged. Update `auto.test.ts` (fake GPU encode functions): adaptive
    selects the quadtree, fallback runs the CPU quadtree with the code, non-adaptive
    unchanged.
  - Fake-device test: at most one readback per level; limit shortfall gives
    `limit-insufficient`.
  - _Requirements: R9.1, R9.6–R9.9, R13.1–R13.3_

- [ ] 8. Quadtree oracle on `/selftest` (`src/gpu/oracle.ts`, `src/app/selftest*.ts`, `selftest.spec.ts`)
  - `oracle.ts`: `compareQuadtrees(plane, gpuEnc, cpuEnc, params, tol)` (leaf-set
    equality with the threshold-edge allowance of R10.2, per-leaf error bound of
    decision 0004, `checkInvariants`), pure and unit-tested (equal, differing leaf,
    threshold-edge difference accepted, worse error rejected).
  - Cases (`selftest-cases.ts`, debug order 32 then 64 then 128): kinds noise,
    smooth-noise, gradient, tiled-8 and a real photo crop (`dresden-zwinger` 128×128),
    each GPU vs CPU `encodeQuadtree` with the default parameters and with a low
    threshold that forces all three Levels. Report per case: leaves per size, per-level
    unresolved, worst gpuErr/cpuErr, differing leaves, GPU and CPU ms.
  - `selftest.spec.ts` asserts all quadtree cases pass and the existing cases are
    unchanged; forced-fallback test also runs with `adaptive`.
  - Run `pnpm test:gpu`, `pnpm test`, `pnpm typecheck`, `pnpm build`.
  - _Requirements: R10.1–R10.6, R13.4_

## Overlapped decode

- [ ] 9. GPU overlapped decoder (`src/gpu/overlapdecoder.ts`, `overlaplayout.ts`, `decoder.ts`)
  - `decoder.ts`: add a read-only accessor for the current image buffer (no other
    change; `decoder.test.ts` unchanged and green). Do not touch `decode.wgsl`.
  - `overlaplayout.ts` (pure): `packBlendParams` / `unpackBlendParams`,
    `requiredOverlapLimits`, weight packing from core `blendWeights`.
  - `overlapdecoder.ts`: `OverlapDecoder.create/updateSO/step/readback/destroy` and
    `outputBuffer` (D11); four `GpuDecoder`s, weights uploaded once per create, the
    blend pass after the four decodes in one submit per grid plus one for the blend;
    `limit-insufficient` failure when limits fail (D12).
  - **[P]** Property 17: limits monotone; blend params round-trip.
  - Fake-device tests: `updateSO` writes four s/o buffers only; `step(n)` runs n
    iterations per grid then one blend; limit failure.
  - `pnpm shaders:check` validates `blend.wgsl`.
  - _Requirements: R12.1–R12.8_

- [ ] 10. Overlapped decode oracle (`src/app/selftest*.ts`, `selftest.spec.ts`)
  - Cases: `overlap-z1`, `overlap-z2`, `overlap-z4` (64×64 photo crop, default
    parameters; z4 only if `requiredOverlapLimits` allows, else reported as skipped
    with the limit), `overlap-so` (real-valued s/o pushed towards sMax by λ = 0.8 via
    `updateSO`, as in the decode cases), each GPU `OverlapDecoder` vs `decodeOverlapped`
    (or the CPU blend of `decodeRealFrom` results for the modified s/o), tolerance
    `DECODE_TOL`; report max and mean difference, canvas size, ms.
  - `selftest.spec.ts`: all overlap cases pass; skipped-by-limits cases are listed.
  - Run `pnpm test:gpu`, `pnpm test`, `pnpm typecheck`, `pnpm build`.
  - _Requirements: R12.9, R10.6_

- [ ] 10a. Checkpoint: ensure `pnpm test`, `pnpm typecheck`, `pnpm shaders:check`, `pnpm build` and `pnpm test:gpu` pass; ask the user if questions arise.

## Review, measurement, close-out

- [ ] 11. Shader and host review
  - Invoke the `shader-reviewer` agent (start `pnpm dev` first so it can open
    `/selftest` through the Playwright MCP): `search.wgsl`, `stats.wgsl`, `blend.wgsl`,
    `qtencoder.ts`, `overlapdecoder.ts`, `encoder.ts` against `gpu.md` and the brief.
    It reports; it does not edit. Fix every high and medium finding in agent-owned
    code; list findings for the author (for `search.wgsl` readers) in
    `docs/current-state.md`. Re-run all five check commands until green.
  - _Requirements: R15.6, R15.7_

- [ ] 12. Measurements (`/selftest?bench=<photo>`, dev only, and `studies/results/adaptive.csv`)
  - Dev page mode in `src/app/selftest-bench.ts` (not part of `pnpm test:gpu`, like
    `?live=`): for a photo, run `encodeAuto` fixed and adaptive, then decode quadtree
    and overlapped on the GPU at zoom 1 and 2, show and publish in
    `window.__selftest.bench`: PSNR zoom 1 and zoom 2 (zoom 2 per D14), per-level
    device and host ms, unresolved per level, dispatches, adapter, browser, image.
  - Scripted run: the three named photos at 256×256 and one at 512×512; overlapped
    `step` and input-to-draw times at zoom 1 with the method of the gpu-decoder smoke
    check (100-update λ sweep, throwaway mapping, m = 8). Run one flat or repeating
    image so the report states the slow case honestly. Compare one-submit vs default
    dispatch plan (R11.6). CPU adaptive time where it can be run (256² only).
  - Record results with GPU, browser, OS, image type in `docs/current-state.md`
    ("Known findings"); say what was not measured (other GPUs, colour, higher zoom).
    Note: zoom invents detail and bicubic may score higher (R14.6).
  - _Requirements: R14.1–R14.6_

- [ ] 13. Close-out and follow-ups (docs)
  - `docs/current-state.md`: M5 status, test counts, timings, known issues, next
    step `effects`; `docs/architecture.md`: new modules (`quadtree.ts`, `overlap.ts`,
    `qtlayout.ts`, `qtdriver.ts`, `qtencoder.ts`, `overlapdecoder.ts`, `overlaplayout.ts`,
    `blend.wgsl`) and commands (`pnpm study:adaptive`, `/selftest?bench=`); mark the
    decision 0004 dispatch-cap item closed in `current-state.md`.
  - Decision `0008`: set Accepted or amended from the measurements.
  - **Effects follow-up (R15.5):** in `current-state.md` "Effects vs pixel filters" and
    in `docs/kiro/spec-seeds.md` §6 add: rerun the filter checks (dream, abstraction,
    detail negative, kaleidoscope vs tone curve plus 7×7 kernel and per-block fit) on
    the M5 encoder before the numbers are quoted; with adaptive blocks the "aligned
    8×8 fit" becomes a per-leaf fit and the "shifted grid" check applies to the
    overlapped output; the throwaway script is not in the repository, so it is rewritten
    inside `effects` once the effect mappings exist. This spec does not rebuild it.
  - `docs/kiro/usage-journal.md`: notable events (properties that caught bugs, the
    model-based driver property, the review findings). `docs/kiro/handoff.md` if it
    lists specs.
  - _Requirements: R15.4, R15.5_

## Notes

- Property tests are required and live beside the code they cover; `pnpm test` runs
  them in Node. GPU cases run only under `pnpm test:gpu`.
- Task 3 replaces the placeholder threshold; tasks 7 onwards use the chosen default.
- If level 4 proves too slow (unresolved fraction), the first remedy is the level-4
  stride (Q1), not a shader change; record the measurement either way.
- Each task is a coherent unit: do not start task N+1 inside task N.
- No commits unless the author asks; leave the working tree for review.

## Task Dependency Graph

Tasks are flat (no decimal sub-tasks), matching `gpu-encoder` and `gpu-decoder`, so the
graph lists the numbered tasks; checkpoints (3a, 10a) are not in the graph. Tasks that
write the same file are in different waves (`encoder.ts`: 6; `selftest.ts`,
`selftest-cases.ts`, `selftest.spec.ts`: 8, 10, 12; `auto.ts`: 7; `decoder.ts`: 9;
`docs/current-state.md`: 11, 12, 13; `quadtree.ts`: 1, 3; `search.wgsl`: 5).

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2", "4"] },
    { "id": 2, "tasks": ["3", "5"] },
    { "id": 3, "tasks": ["6", "9"] },
    { "id": 4, "tasks": ["7"] },
    { "id": 5, "tasks": ["8"] },
    { "id": 6, "tasks": ["10"] },
    { "id": 7, "tasks": ["11"] },
    { "id": 8, "tasks": ["12"] },
    { "id": 9, "tasks": ["13"] }
  ]
}
```
