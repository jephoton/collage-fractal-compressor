# Requirements: adaptive-blocks

Seed: `docs/kiro/spec-seeds.md` §5. Milestone M5. Design: `design.md` (cited as
D*n* and §n). Brief: `docs/briefs/fractal-webgpu.md` (§6.3 search, §6.4 decoder,
§9 oracle). Product direction and prototype numbers:
`docs/decisions/0005-living-photo-pivot.md`. Precision and oracle bound:
`docs/decisions/0004-gpu-encoder-precision.md`. GPU rules: `.kiro/steering/gpu.md`.
Depends on `core-codec`, `gpu-encoder`, `gpu-decoder` (all complete). Feeds `effects`.

## Introduction

Raise picture quality with two features, CPU reference first, then the GPU.
(1) Quadtree range blocks of 16, 8 and 4 pixels with a split rule on the collage
RMS. (2) Overlapped grids: four encodings on grids shifted by 8 pixels, decoded
separately and blended with tent weights. The GPU search is generalised to the
three block sizes and passes the existing oracle; the watchdog dispatch cap left
open by decision 0004 is closed; quality and encode time are measured and recorded
with GPU, browser and image type.

Ownership: `src/core/decoder.ts` and `src/gpu/shaders/decode.wgsl` are author-owned
and are not edited. This spec needs no author task: the existing `decode.wgsl`
decodes mixed block sizes already, and the blend is a separate agent-owned shader.

Requirements marked **[P]** are required fast-check property tests that run in Node
(`pnpm test`). Requirements verified on the `/selftest` page are driven by
Playwright (`pnpm test:gpu`) and are not run by `pnpm test`. Measurement
requirements record findings; they are not pass/fail gates unless they say so.

## Glossary

- **Quadtree_Encoder**: `src/core/quadtree.ts` (`encodeQuadtree`, `bestFitBlock`,
  `quadrants`, `strideAt`, `levelSizes`, `isCanonicalOrder`).
- **Overlap_Module**: `src/core/overlap.ts` (`shiftedPlane`, `encodeOverlapped`,
  `tentWeights`, `blendWeights`, `blendPlanes`, `decodeOverlapped`).
- **Leaf**: a range block of the final tiling; one `Transform`.
- **Split_Threshold**: `splitThreshold`, the largest collage RMS (grey levels) a
  block above `minRange` may have and still be a leaf.
- **Collage_RMS**: `sqrt(E / n)` with E the fit error at the quantised s and o, n the
  pixel count of the block (`Transform.collageRms`).
- **Canonical_Order**: leaves in Z-order inside each 16×16 cell, cells in raster order.
- **Grid_Shift**: one of (0,0), (8,0), (0,8), (8,8); `L` is the shift.
- **Shifted_Plane**: the photo edge-replicated to (W+16)×(H+16) so that the grid
  boundaries fall at the shift (D9).
- **Tent_Weight**: the per-pixel weight of D10, strictly positive.
- **Blend_Weights**: Tent_Weights normalised to sum 1 over the four grids per photo pixel.
- **Level**: one block size (16, 8 or 4) searched in one pass of the host loop.
- **Range_List**: the list of range-block origins a Level's search handles.
- **GPU_Quadtree_Encoder**: `src/gpu/qtencoder.ts` (`encodeGpuQuadtree`).
- **Quadtree_Driver**: `src/gpu/qtdriver.ts` (`runQuadtree`), pure orchestration.
- **Qt_Layout**: `src/gpu/qtlayout.ts`, pure helpers (levels, range lists, canonical
  sort, work plan, limits, shader substitution).
- **Search_Shader / Stats_Shader**: `search.wgsl` and `stats.wgsl`.
- **Blend_Shader**: `src/gpu/shaders/blend.wgsl`, agent-owned.
- **Overlap_Decoder**: `src/gpu/overlapdecoder.ts` (`OverlapDecoder`).
- **Decode_Shader**: `decode.wgsl` (author-owned, unchanged).
- **Oracle**: the comparison of GPU against CPU (`oracle.ts`, `/selftest`).
- **Work_Budget**: `WORK_BUDGET`, maximum estimated multiply-adds per dispatch (D8).
- **Unresolved_Block**: a block whose completeness check failed and was searched
  exactly on the host (decision 0004).
- **Selftest_Page**: `src/app/selftest.html` and `selftest.ts`, served at `/selftest`.
- **Reference_GPU**: the adapter, browser and OS stated beside every measurement.

## Requirements

### Requirement 1: CPU quadtree encoder

**User Story:** As the encoder's author, I want an adaptive-block encoder in
`src/core` that is the specification, so that the GPU path has something exact to
be tested against.

#### Acceptance Criteria

1. THE Quadtree_Encoder SHALL provide `encodeQuadtree(plane, params)` returning an
   `Encoding` with `channels` 1, one transform array, `minRange` and `maxRange` taken
   from `params`.
2. WHEN a block of size s above `minRange` has Collage_RMS greater than the
   Split_Threshold, THE Quadtree_Encoder SHALL discard it and encode its four
   quadrants of size s/2 in Z-order.
3. WHEN a block has Collage_RMS not greater than the Split_Threshold, or has size
   `minRange`, THE Quadtree_Encoder SHALL keep it as a Leaf.
4. THE Quadtree_Encoder SHALL fit each block against a domain pool of 2s×2s blocks
   shrunk 2× at stride `domainStride · s / 8`, with ties resolved to the lower
   (domain index, isometry) as `encodePlane` does.
5. THE Quadtree_Encoder SHALL list Leaves in Canonical_Order.
6. WHEN `params.splitThreshold` is `Infinity`, THE Quadtree_Encoder SHALL produce
   only blocks of size `maxRange`.
7. THE Quadtree_Encoder SHALL produce identical output for identical input (deterministic).
8. IF the image width or height is not a multiple of `maxRange`, or is smaller than
   `2 · maxRange`, THEN THE Quadtree_Encoder SHALL throw a RangeError naming the rule.
9. IF `minRange` is greater than `maxRange`, or `splitThreshold` is NaN or negative,
   THEN THE Quadtree_Encoder SHALL throw a RangeError.
10. THE Quadtree_Encoder SHALL take `splitThreshold` from an optional field of
    `EncodeParams` that existing fixed-size encoders ignore.

### Requirement 2: Quadtree tiling and fit invariants **[P]**

**User Story:** As a reviewer, I want universal rules about the quadtree enforced by
tests, so that every encoding is valid input for both decoders.

#### Acceptance Criteria

1. FOR ALL images and valid parameters, THE Quadtree_Encoder SHALL return Leaves
   that tile the image exactly: every pixel in exactly one Leaf, Leaf sizes in
   {`minRange` … `maxRange`} powers of two, each Leaf aligned to a multiple of its size.
2. FOR ALL images and valid parameters, every Leaf above `minRange` SHALL have
   Collage_RMS not greater than the Split_Threshold.
3. FOR ALL images and valid parameters, every Leaf of size s below `maxRange` SHALL
   have a parent block whose best-fit Collage_RMS exceeds the Split_Threshold.
4. FOR ALL images and valid parameters, every Leaf SHALL satisfy |s| ≤ `sMax` < 1 and
   have codes within the quantiser ranges.
5. FOR ALL images and valid parameters, every Leaf's `collageRms` SHALL equal the RMS
   of `s·a + o − b` computed from the dequantised codes, the transformed domain and
   the range pixels, to a relative tolerance of 1e-9.
6. FOR ALL thresholds t₁ ≤ t₂, THE tree for t₁ SHALL refine the tree for t₂ (every
   Leaf of t₂ is a Leaf or a union of Leaves of t₁).
7. FOR ALL images, WHEN `minRange = maxRange = 8`, THE Quadtree_Encoder SHALL return
   exactly the transforms of `encodePlane` with size 8.
8. FOR ALL images and valid parameters, every Leaf's domain rectangle SHALL lie
   inside the image.

### Requirement 3: Decoder compatibility

**User Story:** As the author of the decoders, I want quadtree encodings to decode
unchanged, so that nothing in `decoder.ts` or `decode.wgsl` has to change.

#### Acceptance Criteria

1. THE Quadtree_Encoder output SHALL be accepted by `toRealTransforms`, `decodeReal`
   and, on the GPU side, by `validateTransforms` and `buildRangeMap` without error.
2. FOR ALL quadtree encodings, decoding with `decodeReal` from two different start
   images for n iterations SHALL give images whose maximum difference is at most
   `sMax^n · 255` (contraction bound with mixed block sizes).
3. THE Quadtree_Encoder work SHALL NOT modify `src/core/decoder.ts` or
   `src/gpu/shaders/decode.wgsl`.

### Requirement 4: Threshold selection and CPU quality

**User Story:** As the product owner, I want the split threshold chosen from data,
so that adaptive blocks buy accuracy at an acceptable block count.

#### Acceptance Criteria

1. WHEN the quality study runs, THE study script SHALL sweep the Split_Threshold over
   a stated list and record, per photo and threshold, leaf count per size, PSNR at
   zoom 1 and PSNR at zoom 2 against the original photo, in a CSV under `studies/results/`.
2. THE study script SHALL report fixed 8×8, quadtree, quadtree with overlapped grids,
   and bicubic enlargement at zoom 2 on the same photos.
3. THE study SHALL record the photos, crop size, decode iterations and start image.
4. WHEN the sweep is complete, THE `DEFAULT_QUADTREE_PARAMS` SHALL carry the chosen
   threshold, and decision `0008` SHALL state the choice and the numbers.
5. THE reported numbers SHALL state that zoom-2 PSNR is against the original photo
   and that bicubic may score higher.

### Requirement 5: Overlapped grids, CPU

**User Story:** As a viewer of the zoomed image, I want the block grid hidden, so
that the picture reads as a photo.

#### Acceptance Criteria

1. THE Overlap_Module SHALL build, for each Grid_Shift, a Shifted_Plane of size
   (W+16)×(H+16) with `R(x, y) = P(clamp(x − Lx), clamp(y − Ly))`.
2. THE Overlap_Module SHALL encode each Shifted_Plane with `encodeQuadtree`.
3. FOR ALL photos, THE four Shifted_Planes SHALL cover every photo pixel and cropping
   a Shifted_Plane at (Lx, Ly) SHALL return the photo exactly. **[P]**
4. FOR ALL photos and Grid_Shifts, every Leaf of the grid's encoding SHALL have an
   origin that is a multiple of its size in Shifted_Plane coordinates, so that in
   photo coordinates its origin is `rx − L` with `(rx − L + L) mod size = 0`; in
   particular the grid boundaries at size 16 lie at 16k − L in photo coordinates. **[P]**
5. IF the photo width or height is not a multiple of 16, THEN THE Overlap_Module SHALL
   throw a RangeError.

### Requirement 6: Tent weights and blend **[P]**

**User Story:** As a reviewer, I want the blend proven to be a safe average, so that
it cannot create brightness or artefacts of its own.

#### Acceptance Criteria

1. FOR ALL tilings and zoom k, every Tent_Weight SHALL be greater than 0 and not
   greater than 1.
2. FOR ALL tilings and zoom k, THE Blend_Weights of the four grids SHALL be positive
   and sum to 1 within 1e-6 at every photo pixel.
3. FOR ALL input planes and valid weights, every blended pixel SHALL lie between the
   minimum and maximum of its four inputs, within 1e-9 relative.
4. FOR ALL planes c, blending four copies of c SHALL return c within 1e-6.
5. FOR four uniform 16-block tilings shifted by 8 in x and y, THE unnormalised
   Tent_Weights SHALL sum to the same constant at every pixel away from the borders. **[P]**
6. THE blend SHALL be deterministic.

### Requirement 7: Overlapped decode, CPU reference

**User Story:** As the GPU path's author, I want a CPU overlapped decode, so that the
GPU blend has a specification.

#### Acceptance Criteria

1. THE Overlap_Module SHALL provide `decodeOverlapped(enc, k, iterations, start)`
   returning a W·k × H·k plane: each grid decoded with `decodeReal` at zoom k, cropped
   at (L·k), blended with the Blend_Weights.
2. FOR ALL photos, WHEN the four grids decode to the same canvas, THE result SHALL equal
   that canvas (partition of unity). **[P]**
3. WHEN iterations is 0, THE result SHALL be the blended enlarged start image.

### Requirement 8: Search shader generalised to block sizes

**User Story:** As the GPU encoder's maintainer, I want one search kernel for sizes
16, 8 and 4, so that all levels share one tested algorithm.

#### Acceptance Criteria

1. THE Search_Shader and Stats_Shader SHALL take the range-block size from one
   constant (`RANGE`) substituted by the host before compilation, and the workgroup
   size from a second constant (`WG`).
2. THE Search_Shader SHALL read the origin of each range block from a Range_List
   binding instead of computing it from the raster index.
3. THE Search_Shader SHALL keep workgroup memory at or below 16 384 bytes for every
   supported size: 8 704 B (size 4, WG 256), 10 240 B (size 8, WG 256), 12 288 B
   (size 16, WG 128).
4. THE Search_Shader SHALL keep the finalist count (4), the tie rule
   (key = domain index · 8 + isometry, lower wins) and the barrier structure.
5. WHEN `RANGE` is 8 and the Range_List is the raster list, THE encoder SHALL produce
   exactly the results it produced before this change; the 42 existing encoder cases
   SHALL still pass.
6. THE host helper `searchShaderSource` SHALL change only the declarations of `RANGE`
   and `WG`. **[P]** FOR ALL sizes in {4, 8, 16}, the output differs from the template
   only on those lines.
7. WHEN `pnpm shaders:check` runs, naga SHALL validate `search.wgsl`, `stats.wgsl` and
   `blend.wgsl`, and `search.wgsl` at each of the sizes 4, 8 and 16.
8. THE comments in `search.wgsl` SHALL explain why `RANGE` and `WG` are constants and
   why size 16 uses 128 invocations, and the L3 comment lint test SHALL pass.
9. THE `epsilonBound` and `refit.ts` functions SHALL take the block size (default 8)
   so that the host re-rank and completeness check are exact at sizes 16 and 4.

### Requirement 9: Level-by-level GPU quadtree encode

**User Story:** As a user, I want adaptive encoding on my GPU in well under the CPU
time, so that a dropped photo is encoded quickly.

#### Acceptance Criteria

1. THE GPU_Quadtree_Encoder SHALL upload and shrink the image once and, for each
   Level from largest to smallest, search the pending Range_List, read back 32 bytes
   per range block, refit and check completeness on the host, and decide splits.
2. THE Quadtree_Driver SHALL be a pure function of the plane, the parameters and an
   injected per-level search, with no WebGPU globals.
3. FOR ALL images and parameters, THE Quadtree_Driver with a search that returns the
   CPU's `bestFitBlock` result SHALL equal `encodeQuadtree` exactly. **[P]**
4. FOR ALL leaf sets, `sortCanonical` SHALL return Canonical_Order and be idempotent. **[P]**
5. FOR ALL split sets, `childRanges` SHALL return four quadrants per block in Z-order,
   inside the parent, tiling it. **[P]**
6. THE GPU_Quadtree_Encoder SHALL return, per Level: ranges searched, unresolved
   blocks, dispatches, device milliseconds and host milliseconds.
7. THE GPU_Quadtree_Encoder SHALL take at most one readback per Level.
8. IF the device cannot meet `requiredQuadtreeLimits`, THEN THE GPU_Quadtree_Encoder
   SHALL return a `limit-insufficient` failure listing the shortfalls.
9. IF the image or parameters are invalid, THEN THE GPU_Quadtree_Encoder SHALL throw
   the CPU's RangeErrors.

### Requirement 10: GPU quadtree oracle

**User Story:** As the project's owner, I want the GPU adaptive encode tested against
the CPU specification, so that the product can trust it.

#### Acceptance Criteria

1. WHEN the oracle runs a quadtree case, THE Selftest_Page SHALL encode the image on
   the GPU and on the CPU with the same parameters and compare them.
2. THE oracle SHALL require the same leaf set (origins and sizes); WHEN the sets
   differ, THE oracle SHALL report the first differing block and SHALL accept the
   difference only when the CPU Collage_RMS of the block lies within the oracle
   tolerance of the Split_Threshold.
3. FOR each Leaf present in both, THE oracle SHALL require GPU error ≤ CPU best ×
   (1 + 1e-4) + 1e-2 grey² (decision 0004).
4. THE oracle SHALL check the invariants of `checkInvariants` (|s| ≤ sMax, codes,
   quantised error) on the GPU encoding.
5. THE quadtree cases SHALL cover kinds noise, smooth-noise, gradient, tiled and a
   real photo crop, at sizes 32, 64 and 128 minimum, and at least one case where all
   three Levels are searched.
6. THE existing 42 encoder cases, 13 decode cases and the forced-fallback test SHALL
   stay green.

### Requirement 11: Watchdog dispatch cap

**User Story:** As a Windows user, I want long searches split into short GPU packets,
so that the OS does not reset my GPU.

#### Acceptance Criteria

1. THE Qt_Layout SHALL provide `planWork(ranges, domains, size, limit, budget)` that
   splits a Range_List into dispatches whose estimated work (`ranges · domains · 8 ·
   size²`) does not exceed the budget, except that a dispatch holds at least one range.
2. FOR ALL inputs, THE plan SHALL cover every range exactly once, in order, with each
   dispatch dimension within `limit`. **[P]**
3. THE encoders SHALL submit each dispatch as its own command buffer with its own
   `queue.submit`.
4. THE default budget `WORK_BUDGET` SHALL be a named constant with its calibration
   in a comment, and the fixed-size `encodeGpu` SHALL use it by default.
5. WHERE the caller passes `maxRangesPerDispatch` or `workBudget`, THE encoder SHALL
   use the smaller resulting dispatches.
6. THE report for task 12 SHALL state the encode time with one submit and with the
   default plan on the Reference_GPU.

### Requirement 12: Overlapped decode on the GPU

**User Story:** As a viewer, I want the blended picture on screen at interactive
rates, so that the dream slider and zoom stay live.

#### Acceptance Criteria

1. THE Overlap_Decoder SHALL own four GPU decoders, one per grid, built from the
   existing `GpuDecoder` and the unchanged Decode_Shader.
2. THE Blend_Shader SHALL compute, per output pixel, the weighted sum of the four
   decoders' current images at the crop offset, using precomputed Blend_Weights, with
   no workgroup memory.
3. THE `GpuDecoder` SHALL expose a read-only accessor for its current image buffer
   without changing any existing behaviour.
4. WHEN `updateSO` is called, THE Overlap_Decoder SHALL write only the s/o buffers of
   the four decoders.
5. WHEN `step(n)` is called, THE Overlap_Decoder SHALL run n iterations on each grid
   and then the blend, and resolve with the elapsed milliseconds.
6. THE Overlap_Decoder SHALL expose the output buffer so a viewer can draw from it
   without a readback, and a `readback` returning the blended plane.
7. FOR ALL zoom k, THE required limits (`requiredOverlapLimits`) SHALL be monotone in
   canvas size and count, and WHEN a limit is not met, THE Overlap_Decoder SHALL
   return a `limit-insufficient` failure. **[P]**
8. FOR ALL tilings, packing and unpacking the blend parameters SHALL round-trip. **[P]**
9. WHEN the oracle runs an overlapped decode case, THE GPU result SHALL differ from
   `decodeOverlapped` by at most `DECODE_TOL` (1 grey level) at every pixel, for zoom
   1, 2 and 4 where limits allow.

### Requirement 13: Fallback and `encodeAuto`

**User Story:** As a user without WebGPU, I want the same adaptive result on the CPU,
so that the product still works.

#### Acceptance Criteria

1. THE `encodeAuto` function SHALL accept an `adaptive` option selecting the quadtree.
2. WHEN WebGPU is unavailable, fails, or a limit is not met, THE `encodeAuto` function
   SHALL run `encodeQuadtree` and report the Fallback_Code.
3. WHEN `adaptive` is not set, THE `encodeAuto` function SHALL behave as before.
4. THE forced-fallback test SHALL cover the adaptive option.

### Requirement 14: Measurements

**User Story:** As the author preparing the demo and write-up, I want honest quality
and speed numbers, so that I claim only what is true.

#### Acceptance Criteria

1. THE measurement task SHALL record PSNR at zoom 1 and zoom 2 for fixed 8×8,
   quadtree and quadtree plus overlap on at least the three photos
   `tetons-snake-river`, `dresden-zwinger`, `hine-scout-troop`, and bicubic at zoom 2.
2. THE measurement task SHALL record GPU encode time per Level (device and host),
   the unresolved fraction per Level, and CPU time on the same input where it can be run.
3. EVERY recorded number SHALL state the GPU adapter, browser, OS, image name and type
   (textured photo, or flat and repeating where measured), image size and iteration count.
4. THE measurement task SHALL record overlapped decode `step` time and input-to-draw
   time at zoom 1 with the same method as the gpu-decoder smoke check, as a finding
   against the 30 updates per second hypothesis.
5. IF a measurement is not run or a case is untested (other GPUs, colour, flat images),
   THEN THE recorded report SHALL say so.
6. THE reported text SHALL state that the zoom invents detail and that bicubic can
   score higher; it SHALL NOT claim AI-free quality advantage beyond measured facts.

### Requirement 15: Ownership, boundaries and documentation

**User Story:** As the project's author, I want the learning-track boundaries and the
docs kept, so that the repository stays consistent and the handoff stays current.

#### Acceptance Criteria

1. THE work SHALL NOT edit `src/core/decoder.ts` or `src/gpu/shaders/decode.wgsl`.
2. THE `src/core` modules SHALL NOT import from `src/gpu` or `src/app`.
3. EVERY new `src/core` function SHALL ship with tests in the same task.
4. WHEN the work completes, THE docs SHALL be updated: `docs/current-state.md`,
   `docs/architecture.md` (modules, commands), decision `0008`, `docs/kiro/usage-journal.md`.
5. THE close-out SHALL record, as a follow-up gate on the `effects` spec, that the
   effect pixel-filter checks (current-state "Effects vs pixel filters") are rerun on
   the M5 encoder before their numbers are quoted, with the adaptive grid defined as
   per-Leaf filters.
6. THE `shader-reviewer` agent SHALL review the changed shaders and host code and its
   high and medium findings in agent-owned code SHALL be fixed.
7. THE work SHALL leave `pnpm test`, `pnpm typecheck`, `pnpm shaders:check`,
   `pnpm build` and `pnpm test:gpu` passing.
