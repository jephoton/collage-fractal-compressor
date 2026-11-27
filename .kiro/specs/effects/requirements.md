# Requirements Document

Spec: effects.

Seed: `docs/kiro/spec-seeds.md` §6. Milestone M6. Product direction:
`docs/decisions/0005-living-photo-pivot.md` and `.kiro/steering/product.md`.
Depends on `core-codec`, `gpu-encoder`, `gpu-decoder` and `adaptive-blocks` (all
complete). Feeds `colour` (M6b) and `product-ui` (M7). Design: `design.md` (cited as
D*n* and §n). GPU rules: `.kiro/steering/gpu.md`. Requirement IDs are `R<n>.<m>`.

## Introduction

Build the product's live features on top of the existing codec and GPU decoder:

1. **Dream slider.** One control over λ ∈ [−1, 1]: λ > 0 pushes every block's
   contrast towards the contraction limit (dream), λ < 0 pulls it towards zero
   (abstraction). Block mean brightness is kept.
2. **Detail negative.** Contrast scaled by (1 − 2t), block mean kept.
3. **Kaleidoscope.** One extra isometry composed onto every block's isometry.
4. **Shimmer.** A time-varying contrast wobble per block. Off by default; never
   advances on its own under `prefers-reduced-motion`.
5. **Infinite zoom.** Zoom and pan of the live image beyond the zoom that fits in
   memory, by decoding only the visible pixels through a scale ladder (design D1).
6. **Real-time update.** A slider change reaches the screen within one animation
   frame on the reference GPU, measured and stated with the GPU and browser.
7. **Filter-check rerun.** The throwaway filter experiment of decision 0005 is
   rewritten as a study on the M5 (adaptive) encoder, so that numbers can be quoted.
8. **Block inspector** (optional).

Pure mappings live in `src/core` and are tested with fast-check. GPU host code lives
in `src/gpu`. A minimal development viewer page proves the pipeline end to end; the
polished interface belongs to `product-ui`.

**Ownership.** `src/core/decoder.ts` and `src/gpu/shaders/decode.wgsl` are
author-owned and are **not edited** by this spec. Everything the effects need is done
with host-side buffer writes (s/o and isometry words) and with new agent-owned
shaders (`ladder.wgsl`, `present.wgsl`). This spec has no author task. Design D1 and
D2 explain why the unchanged decode shader suffices.

**KIV (author).** Abstraction and detail negative may be dropped from the final UI
(they are reproducible by a per-block filter, decision 0005). They are built so a
single flag removes them (R4).

**Honesty.** Only dream may be described as something a pixel filter cannot do, and
only if the rerun study (R13) supports it. The zoom invents detail and is less
accurate than bicubic. No number is quoted before R13 and R12 record it.

Requirements marked **[P]** are required fast-check properties that run in Node
(`pnpm test`). Requirements verified on `/selftest` or the viewer page run under
Playwright (`pnpm test:gpu`). Requirements marked **[M]** are measurements: they
record findings with the GPU, browser and image type, and a miss is reported, not
hidden. Requirements marked **[OPTIONAL]** need no work to close the spec.

## Glossary

- **Effect_Mapper**: `src/core/effects.ts` (`contrastScale`, `negativeScale`,
  `retargetOffset`, `domainMeans`, `composeSO`, `composeIsos`, `EFFECTS_ENABLED`,
  `controlsFor`).
- **Shimmer_Module**: `src/core/shimmer.ts` (`blockPhase`, `shimmerScale`,
  `advanceClock`, `needsAnimation`).
- **Iso_Algebra**: `compose` and `inverse` added to `src/core/isometry.ts`.
- **View_Module**: `src/core/viewport.ts` (`View`, `clampView`, `zoomAt`, `panBy`,
  `scaleLevelFor`, `viewSampleOffset`).
- **Ladder_Reference**: `src/core/ladder.ts` (`ladderStep`, `ladderPixel`,
  `ladderView`, `rangeCellMap`), the CPU specification of the scale ladder.
- **Pacer**: `src/core/pacer.ts` (`chooseIterations`, `FrameScheduler`).
- **Ladder_Layout**: `src/gpu/ladderlayout.ts`, pure host helpers (cell map, params,
  limits).
- **Ladder_View**: `src/gpu/ladder.ts` (`LadderView`), host code for the ladder pass.
- **Ladder_Shader**: `src/gpu/shaders/ladder.wgsl`, agent-owned.
- **Present**: `src/gpu/present.ts` and `shaders/present.wgsl`, draws an image buffer
  to a canvas.
- **Live_Viewer**: `src/gpu/liveviewer.ts` (`LiveViewer`), joins Effect_Mapper,
  GPU_Decoder, Ladder_View and Present.
- **Dev_Viewer**: `src/app/viewer.html` and `viewer.ts`, served at `/viewer`; a
  development page, not the product UI.
- **Filter_Study**: `studies/filtercheck.ts` and `pnpm study:filters`.
- **GPU_Decoder**: `src/gpu/decoder.ts` (`GpuDecoder`). **Decode_Shader**:
  `decode.wgsl` (author-owned, unchanged). **Real_Decoder**: `src/core/realdecode.ts`.
- **Selftest_Page**: `/selftest`, driven by `pnpm test:gpu`.
- **Contrast_Scale**: s′ = f(s), the new contrast of a block. **Mean_Preservation**:
  s′·μ + o′ = s·μ + o, where μ is the mean of the block's domain, so the block's
  mean brightness is unchanged (design D4).
- **Domain_Mean (μ)**: mean of the (2·size)² source rectangle of a block's domain
  in the source plane.
- **sMax**: the contraction limit of the encoding (`DEFAULT_QUANT.sMax`, below 1).
- **Base_Image**: the converged image at base zoom Zb = 1 (default), held by
  GPU_Decoder and updated with warm starts.
- **Scale_Ladder**: image at scale 2k = one application of every block map to the
  pixel-repeated image at scale k (design D1). **Level L**: number of ladder steps;
  the decoded scale is K = Zb·2^L.
- **View_Zoom (z)**: the real zoom the user sees, 1 ≤ z ≤ ZOOM_MAX (1024 by default).
- **Z64**: z rounded to 1/64 as the integer `round(z·64)`.
- **Frame_Budget**: 1000/60 ms, the time between animation frames at 60 Hz.
- **Reference_GPU**: the GPU named in `docs/current-state.md` for measurements (AMD
  RDNA 2, Chrome 157, Windows 11 at the time of writing).
- **Effect_Flags**: `EFFECTS_ENABLED`, one boolean per effect id.
- **DECODE_TOL**: 1 grey level, the GPU-versus-CPU bound (`decodelayout.ts`).

## Requirements

### R1 — Dream and abstraction contrast mapping (src/core)

**User story:** As a user, I want one slider that takes a photo towards a dream look in
one direction and towards abstraction in the other, so that I can explore both with
one control.

#### Acceptance Criteria

1. THE Effect_Mapper SHALL provide `contrastScale(s, lambda, sMax)` that, after clamping
   s to [−sMax, sMax], returns sign(s)·(|s| + λ·(sMax − |s|)) for λ in [0, 1] and
   s·(1 + λ) for λ in [−1, 0), with sign(0) = 0.
2. **[P]** FOR ANY finite s, any λ in [−1, 1] and any sMax in (0, 1), THE Effect_Mapper
   SHALL return s′ with |s′| ≤ sMax and s′·s ≥ 0.
3. **[P]** FOR ANY s with |s| ≤ sMax, THE Effect_Mapper SHALL return |s′| ≤ |s| when
   λ ≤ 0, SHALL return |s′| ≥ |s| when λ ≥ 0, and |s′| SHALL be non-decreasing in λ
   over [−1, 1].
4. **[P]** FOR ANY s with |s| ≤ sMax, λ = 0 SHALL return s, λ = −1 SHALL return 0, and
   λ = 1 SHALL return sign(s)·sMax.
5. IF λ is not finite or lies outside [−1, 1], or sMax is not in (0, 1), THEN THE
   Effect_Mapper SHALL throw a RangeError whose message names the argument.

### R2 — Detail negative mapping (src/core)

**User story:** As a user, I want a negative of the photo's fine detail with the
overall tones kept, so that I can see the picture's structure inverted.

#### Acceptance Criteria

1. THE Effect_Mapper SHALL provide `negativeScale(s, t)` returning s·(1 − 2t) for t in
   [0, 1].
2. **[P]** FOR ANY finite s and any t in [0, 1], THE Effect_Mapper SHALL return s′ with
   |s′| ≤ |s|; t = 0 SHALL return s, t = 0.5 SHALL return 0, and t = 1 SHALL return −s.
3. IF t is not finite or lies outside [0, 1], THEN THE Effect_Mapper SHALL throw a
   RangeError whose message names the argument.

### R3 — Mean-preserving offsets and composed s/o (src/core)

**User story:** As a user, I want the effects to change contrast without shifting each
block's brightness, so that the picture stays recognisable.

#### Acceptance Criteria

1. THE Effect_Mapper SHALL provide `domainMeans(transforms, source)` returning, per
   transform and in order, the mean of the source plane over the rectangle
   (dx, dy, 2·size, 2·size), accumulated in f64.
2. IF a domain rectangle leaves the source plane, THEN `domainMeans` SHALL throw a
   RangeError naming the transform index.
3. THE Effect_Mapper SHALL provide `retargetOffset(o, s, s2, mu)` returning
   o + (s − s2)·mu.
4. **[P]** FOR ANY finite s, s2, o and mu in [0, 255], `retargetOffset` SHALL satisfy
   s2·mu + retargetOffset(o, s, s2, mu) = s·mu + o within 1e-9 relative tolerance
   (Mean_Preservation).
5. THE Effect_Mapper SHALL provide `composeSO(transforms, means, settings, timeSec,
   sMax, enabled)` returning a Float32Array of 2·n values (s, o per transform, the
   layout of `packSO`), computed in the order dream or abstraction, then negative,
   then shimmer, each step followed by `retargetOffset` with the step's own result.
6. **[P]** FOR ANY transforms with |s| ≤ sMax, means in [0, 255] and valid settings,
   `composeSO` SHALL return finite values with |s″| ≤ sMax and with
   s″·μ + o″ equal to s·μ + o within 1e-3 (after f32 rounding).
7. **[P]** FOR ANY transforms and means, neutral settings (λ = 0, t = 0, shimmer off)
   SHALL return the input s and o unchanged in f32, and two calls with equal arguments
   SHALL return equal arrays.
8. **[P]** FOR ANY transforms with |s| ≤ sMax and valid settings, one iteration of
   `decodeRealFrom` on the composed transforms SHALL satisfy the contraction bound
   ‖W(f) − W(g)‖∞ ≤ sMax·‖f − g‖∞ + 1e-3 (the bound of `gpu-decoder` R1.7).
9. IF `means` has a length different from `transforms`, or a setting is outside its
   range, THEN `composeSO` SHALL throw a RangeError naming the problem.

### R4 — Effects can be disabled cheaply (KIV)

**User story:** As the author, I want to remove abstraction or detail negative from
the final UI with one flag, so that the KIV decision costs nothing.

#### Acceptance Criteria

1. THE Effect_Mapper SHALL export `EFFECT_IDS` (dream, abstraction, negative,
   kaleidoscope, shimmer) and `EFFECTS_ENABLED`, a record with one boolean per id, all
   true by default.
2. **[P]** FOR ANY settings and any subset of disabled effects, `composeSO` and
   `composeIsos` SHALL return exactly what they return when each disabled effect's
   setting is neutral.
3. WHERE abstraction is disabled, THE Effect_Mapper SHALL clamp the dream slider's
   lower bound to 0 (`dreamRange(enabled)` returns [0, 1] instead of [−1, 1]).
4. THE Effect_Mapper SHALL provide `controlsFor(enabled)` returning the list of
   controls (id, label, range, default) the viewer shows, omitting each disabled
   effect.
5. WHEN a flag in `EFFECTS_ENABLED` is set to false, THE Dev_Viewer SHALL omit that
   effect's control and the Live_Viewer SHALL ignore its setting, with no other source
   change.

### R5 — Kaleidoscope (isometry composition)

**User story:** As a user, I want a kaleidoscope effect, so that I can see the photo
rebuilt from rotated and mirrored copies of itself.

#### Acceptance Criteria

1. THE Iso_Algebra SHALL provide `compose(a, b)` such that `applyIsometry(compose(a, b),
   x, n)` equals `applyIsometry(a, applyIsometry(b, x, n), n)` for every n × n block,
   and `inverse(a)` such that `compose(a, inverse(a))` is the identity (0).
2. **[P]** FOR ANY a and b in 0 to 7 and any n from 1 to 16, `compose(a, b)` SHALL be
   in 0 to 7 and its index map SHALL equal the composition of the index maps of a and
   b; `compose` SHALL be associative; `compose(compose(a, e), inverse(e))` SHALL equal
   a.
3. THE Effect_Mapper SHALL provide `composeIsos(transforms, settings, enabled)`
   returning, for extra isometry e, iso′ = compose(e, iso) per transform; e = 0 SHALL
   return the original isos. The default extra isometry SHALL be 4 (flip horizontal).
4. **[P]** FOR ANY encoding and any e in 0 to 7, transforms with composed isos SHALL
   pass `validateTransforms` and SHALL keep every other field unchanged.
5. THE GPU_Decoder SHALL provide `updateTransforms(transforms)` that writes only the
   transform buffer (one `writeBuffer`), keeps the image (warm start), and throws a
   RangeError if any field other than `iso` differs from the current geometry.
6. WHEN the kaleidoscope setting changes, THE Live_Viewer SHALL call
   `updateTransforms` and SHALL NOT rebuild the range map or reallocate buffers.
7. THE GPU decode of transforms with composed isos SHALL match the CPU `decodeReal`
   of the same transforms within DECODE_TOL on `/selftest`, using the unchanged
   Decode_Shader.

### R6 — Shimmer

**User story:** As a user, I want an optional gentle shimmer of contrast, so that the
photo feels alive without a jarring flicker.

#### Acceptance Criteria

1. THE Shimmer_Module SHALL provide `blockPhase(index, seed)`, a deterministic phase in
   [0, 2π) per transform index, and `shimmerScale(index, timeSec, amplitude, hz, seed)`
   returning 1 + a·sin(φ + 2π·hz′·t), where a is the amplitude clamped to [0, 1] and
   hz′ is hz clamped to [0, SHIMMER_MAX_HZ] with SHIMMER_MAX_HZ = 1.
2. **[P]** FOR ANY index, time, seed, amplitude and hz, `shimmerScale` SHALL lie in
   [1 − a, 1 + a], SHALL be periodic in time with period 1/hz′ (within 1e-9) when
   hz′ > 0, and SHALL equal 1 when a = 0.
3. **[P]** FOR ANY requested hz, THE effective frequency SHALL be at most
   SHIMMER_MAX_HZ, so a block's contrast reverses at most twice per second (fewer than
   three flashes per second).
4. THE Effect_Mapper SHALL apply shimmer as s′ = clamp(s·scale, −sMax, sMax) followed
   by `retargetOffset`.
5. **[P]** WHILE the shimmer setting is off, `composeSO` SHALL return the same values
   for every timeSec.
6. THE default settings SHALL have shimmer off, amplitude 0.5 and frequency 0.5 Hz
   (design Q4).

### R7 — Effect clock and reduced motion

**User story:** As a user who prefers reduced motion, I want nothing to animate unless
I ask, so that the viewer is comfortable.

#### Acceptance Criteria

1. THE Shimmer_Module SHALL provide `advanceClock(state, dtMs, input)` returning the
   next state, where input has `reducedMotion` and an optional `userStepSec`.
2. **[P]** FOR ANY clock state, any sequence of dtMs values and `reducedMotion` true
   with no `userStepSec`, THE clock time SHALL stay unchanged.
3. WHEN `reducedMotion` is true and `userStepSec` is given, THE clock SHALL advance by
   exactly `userStepSec`.
4. **[P]** FOR ANY clock state and dtMs, WHILE `reducedMotion` is false, THE clock
   SHALL advance by min(dtMs, 100)/1000 seconds, so a hidden tab does not make a jump.
5. **[P]** FOR ANY settings, `needsAnimation(settings, reducedMotion)` SHALL be false
   when shimmer is off or `reducedMotion` is true.
6. THE Live_Viewer SHALL read `prefers-reduced-motion` with `matchMedia`, SHALL update
   when the preference changes, and SHALL request animation frames for time only
   while `needsAnimation` is true.
7. WHERE `reducedMotion` is true and shimmer is on, THE Dev_Viewer SHALL offer a "step"
   button that advances the clock by one fixed step per press.

### R8 — View maths: zoom, pan and scale level (src/core)

**User story:** As a user, I want smooth zoom and pan that stay inside the photo, so
that I never get lost.

#### Acceptance Criteria

1. THE View_Module SHALL define `View` as (zoom z, centre cx, cy in photo pixel
   units), constants `BASE_ZOOM = 1` (Zb), `LEVEL_MAX = 10` and
   `ZOOM_MAX = BASE_ZOOM·2^LEVEL_MAX`, and `clampView(view, width, height)` that
   clamps z to [1, ZOOM_MAX] and the centre so the visible rectangle lies inside the
   photo.
2. **[P]** FOR ANY z in [1, ZOOM_MAX], `scaleLevelFor(z)` SHALL return the smallest L ≥
   0 with BASE_ZOOM·2^L ≥ z, so K = BASE_ZOOM·2^L satisfies K ≥ z and (L = 0 or K/2 <
   z).
3. **[P]** FOR ANY clamped view, photo size, output size and anchor pixel, `zoomAt`
   SHALL keep the photo point under the anchor fixed within 1e-6 pixels unless the
   result was clamped, and SHALL return a clamped view.
4. **[P]** FOR ANY view and any `panBy` offset, THE result SHALL be clamped, and
   panning by (dx, dy) then (−dx, −dy) SHALL return the original centre when neither
   step was clamped.
5. THE View_Module SHALL provide `toZ64(z)` and `viewSampleOffset(i, K, z64)` =
   floor((2i + 1)·K·32 / z64), integer arithmetic only, and `viewOrigin(view, K,
   outW, outH)` returning the K-scale pixel origin of the visible rectangle.
6. **[P]** FOR ANY K in {1, 2, 4, …, 4096}, z64 in [64, 64·ZOOM_MAX] and out size up to
   4096, `viewSampleOffset(i, K, z64)` SHALL be non-decreasing in i, SHALL not exceed
   (2·outW·K·32)/z64, and every intermediate product SHALL be below 2^32.
7. IF an output dimension is not an integer in [1, 4096], or a photo dimension is not
   a positive integer, THEN THE View_Module SHALL throw a RangeError naming the
   argument.

### R9 — Scale ladder CPU reference (src/core)

**User story:** As the author, I want a CPU specification of the zoom beyond the
memory limit, so that the GPU is tested against something readable.

#### Acceptance Criteria

1. THE Ladder_Reference SHALL provide `ladderStep(coarse, transforms, width, height)`
   taking a Plane at scale k and returning the Plane at scale 2k in which each pixel
   is clamp(s·coarse(dx·k + sx, dy·k + sy) + o, 0, 255) rounded to f32, with (sx, sy)
   the isometry source coordinate of the pixel's local position in n = size·2k.
2. **[P]** FOR ANY synthetic encoding with mixed block sizes, any real s and o with
   |s| ≤ sMax, any coarse Plane at scale k from 1 to 4, `ladderStep` SHALL equal
   `decodeRealFrom(enlarge(coarse, 2), transforms, 2k, 1)` with a maximum absolute
   difference of 0.
3. THE Ladder_Reference SHALL provide `ladderPixel(base, transforms, cellMap, L, x, y)`
   returning the value of the pixel at scale BASE_ZOOM·2^L by walking down the levels,
   and `ladderView(base, transforms, L, view parameters)` returning the sampled
   output Plane.
4. **[P]** FOR ANY synthetic encoding, base Plane, L from 0 to 3 and any pixel,
   `ladderPixel` SHALL equal the same pixel of the canvas produced by L repeated
   `ladderStep` calls, with difference 0; and `ladderView` SHALL equal the canvas
   sampled at `viewOrigin + viewSampleOffset`.
5. **[P]** FOR ANY inputs, every output value SHALL lie in [0, 255]; L = 0 SHALL return
   the base pixel.
6. **[P]** FOR ANY transforms with |s| ≤ sMax < 1 and two base Planes f and g, the
   ladder outputs SHALL satisfy |ladder(f) − ladder(g)| ≤ sMax^L·‖f − g‖∞ + 1e-3 at every
   pixel.
7. THE Ladder_Reference SHALL provide `rangeCellMap(width, height, transforms)`
   returning the transform index of every 4 × 4 photo-pixel cell.
8. IF a transform's origin or size is not a multiple of 4, or L is outside [0,
   LEVEL_MAX], or the base size differs from the encoding size times BASE_ZOOM, or the
   transforms do not tile the image, THEN THE Ladder_Reference SHALL throw a RangeError
   naming the problem.

### R10 — GPU scale ladder

**User story:** As a user, I want to zoom far into the live picture and still see it
update with the sliders, so that deep zoom and dream work together.

#### Acceptance Criteria

1. THE Ladder_Layout SHALL provide `buildCellMap(width, height, transforms)` (the
   Uint32Array form of `rangeCellMap`), `packLadderParams`, `unpackLadderParams`,
   `requiredLadderLimits` and `ladderDispatch`.
2. **[P]** FOR ANY valid ladder params, `unpackLadderParams(packLadderParams(p))` SHALL
   equal p; FOR ANY output sizes with w₁ ≤ w₂ and h₁ ≤ h₂, every required limit SHALL be
   non-decreasing; FOR ANY synthetic encoding, every cell of `buildCellMap` SHALL name a
   transform whose range rectangle contains the cell.
3. THE Ladder_Shader SHALL compute one output pixel per invocation: it SHALL walk the
   levels from L down to 1, reading the transform from the cell map, the s and o from
   the decoder's s/o buffer and the isometry from the decoder's transform buffer, and
   SHALL then read one Base_Image value and fold the levels back up with a clamp to
   [0, 255] at each level.
4. THE Ladder_View SHALL bind the GPU_Decoder's transform buffer, s/o buffer and
   current image buffer without copying them, and SHALL use the bind group matching the
   buffer that holds the current image after every `step`.
5. WHEN the s/o buffer or the transform buffer is rewritten, THE next ladder pass SHALL
   use the new values with no ladder-specific update.
6. THE `/selftest` page SHALL include ladder cases comparing the Ladder_View with the
   Ladder_Reference within DECODE_TOL for L = 0 to 4, several view origins and sizes,
   real-valued dream s/o (λ = 0.8) and composed isos (e = 4 and one rotation); cases
   needing limits the device lacks SHALL be listed as skipped with the limit.
7. IF the output size or level exceeds the device limits, THEN THE Ladder_View SHALL
   return a `limit-insufficient` failure naming the limits; IF the device is lost,
   THEN it SHALL return the matching failure code of `device.ts`.
8. THE Ladder_Shader and the Present shader SHALL pass `pnpm shaders:check` and SHALL
   carry comments for workgroup size, why no workgroup memory or barrier is used, the
   level loop and the coordinate maths, in the style of `search.wgsl`.
9. THE implementation SHALL leave `decode.wgsl` and `src/core/decoder.ts` unmodified.

### R11 — Live viewer and development page

**User story:** As the author, I want a minimal page that exercises every effect end to
end, so that I can see the pipeline work before the product UI exists.

#### Acceptance Criteria

1. THE Present module SHALL draw an f32 image buffer to a canvas context 1:1 with a
   render pipeline and SHALL not read the image back to the CPU.
2. THE Live_Viewer SHALL, for each frame with a pending change, compute s/o with
   `composeSO`, write them with `updateSO`, write isos with `updateTransforms` only
   when the kaleidoscope setting changed, run `step(m)`, run the ladder pass for the
   current view and present, in one command submission per phase.
3. THE Dev_Viewer SHALL provide at `/viewer`: a sample picker and file input, the
   dream slider (−1 to 1), a detail-negative slider (0 to 1), a kaleidoscope select
   (none and the seven isometries), a shimmer checkbox with a step button, a zoom
   control, panning by drag and by arrow keys, and a readout of level, zoom and the
   last frame times.
4. THE Dev_Viewer controls SHALL be operable by keyboard alone with a visible focus
   ring, and SHALL show one line stating that the zoom invents detail and is less
   accurate than bicubic.
5. THE Dev_Viewer SHALL publish `window.__viewer` (status, adapter, level, zoom, last
   frame ms, a checksum of the displayed buffer on request) for the smoke test.
6. IF WebGPU is unavailable or fails, THEN THE Dev_Viewer SHALL show the failure
   message of `GpuFailure` and SHALL render with the CPU references for images of at
   most 128 × 128 pixels.
7. THE Playwright smoke test SHALL load a sample, move the dream slider, set a zoom
   at level 3 or higher, and assert that the displayed checksum changes after each
   change, is stable when nothing changes, and that no GPU error was reported.
8. THE polished layout, drawer, empty and loading states and the CPU-fallback notice
   SHALL be left to `product-ui`.

### R12 — Real-time update and pacing

**User story:** As a user, I want the picture to follow the slider with no visible lag,
so that it feels like playing an instrument.

#### Acceptance Criteria

1. **[P]** FOR ANY sequence of input events and frame ticks, THE `FrameScheduler` SHALL
   request at most one update per frame, SHALL use the latest input value, and SHALL
   request no work in a frame with no input and no settle frames left.
2. **[P]** FOR ANY last step time, last iteration count, budget and bounds, THE
   `chooseIterations` function SHALL return an integer m in [mMin, mMax], SHALL be
   non-increasing in the measured time per iteration, and SHALL return mMax when
   mMax iterations fit in half the budget.
3. **[P]** FOR ANY input sequence, THE `FrameScheduler` SHALL schedule exactly
   SETTLE_FRAMES (8) extra frames after the last input and then go idle, so a warm start
   settles after the slider stops.
4. **[M]** THE measurement SHALL follow the method of `gpu-decoder` task 9 (100-update
   λ sweep 0 → 1 → 0, three sweeps, m = 8, 512 × 512 greyscale photo, zoom 1) using the
   real `composeSO`, and SHALL record median and worst times for the GPU step, and for
   input-to-present (event handler start to `onSubmittedWorkDone` after the present
   pass), with the adapter, browser, OS and image type. The target SHALL be a median of
   at most Frame_Budget (16.7 ms); a miss SHALL be reported with the remedy applied
   (fewer iterations by the Pacer, a smaller canvas) and not hidden.
5. **[M]** THE measurement SHALL also record the ladder pass time for a 1024 × 1024
   output at L = 0, 5 and 10, and the warm-versus-cold difference (maximum grey levels
   between the warm image after the sweep and a cold 200-round decode at λ = 1 and at
   the end of the sweep).
6. **[M]** THE measurement SHALL state what was not measured (other GPUs, colour, flat
   or repeating images, higher image sizes) and SHALL not generalise beyond the tested
   GPU, browser and images.

### R13 — Filter-check rerun on the M5 encoder

**User story:** As the author, I want honest numbers on which effects a pixel filter
can reproduce, so that the README and video claim only what is true.

#### Acceptance Criteria

1. THE Filter_Study SHALL be a script in `studies/` (`pnpm study:filters`) that uses
   `src/core` only, writes `studies/results/filters.csv`, and prints a summary.
2. THE Filter_Study SHALL, for each of `tetons-snake-river`, `dresden-zwinger` and
   `hine-scout-troop` (256 × 256 greyscale centre crops), encode with `encodeQuadtree`
   at the default parameters, decode 12 iterations from mid-grey (128) into a baseline
   image, and produce effect outputs from the same encoding with `composeSO` and
   `composeIsos`: dream λ = 1, abstraction λ = −0.75, negative t = 0.85 and
   kaleidoscope e = 4.
3. THE Filter_Study SHALL compare each effect output with three competitors fitted to
   it from the baseline image: a global tone curve (32-bin piecewise-linear lookup)
   followed by a 7 × 7 linear kernel; a per-leaf fit y = a·P + b over each leaf of the
   encoding (aligned); and the same per-leaf fit on a fixed 8 × 8 grid shifted by (4,
   4). WHERE the option `--overlap` is given, THE Filter_Study SHALL also run the
   aligned and shifted checks on the overlapped decode of the same effect.
4. THE Filter_Study SHALL record, per photo and effect, the PSNR between the effect
   output and (a) the untouched baseline and (b) each competitor, and the gain of the
   best competitor over the baseline in dB.
5. **[P]** FOR ANY image, THE per-leaf fit SHALL give PSNR above 100 dB (error below 1e-6)
   when the target is exactly a·P + b per leaf, and the tone-curve-plus-kernel fit SHALL
   recover a known kernel and curve from data generated with them (studies/ tests).
6. THE claim rule SHALL be: an effect may be described as "only the fractal code does
   this" only if, on every tested photo, the best competitor gains less than 3 dB over
   the baseline and stays below 30 dB PSNR (design Q7); the outcome SHALL be recorded
   in a decision file and in `docs/current-state.md` with the sample limits.
7. THE Filter_Study SHALL state its limits in the output and in the decision: three
   photos, one crop each, greyscale, one encoder setting.

### R14 — Block inspector [OPTIONAL]

**User story:** As a curious user, I want to ask where a pixel came from, so that I can
see the rule that made it.

#### Acceptance Criteria

1. WHERE the inspector is built, THE `inspectPixel(transforms, cellMap, x, y, scale)`
   function in `src/core/inspect.ts` SHALL return the transform index, range
   rectangle, domain rectangle, isometry, s and o of the block covering the pixel.
2. **[P]** WHERE the inspector is built, FOR ANY encoding and any pixel at any level,
   the returned range rectangle SHALL contain the pixel and the domain rectangle SHALL
   lie inside the photo.
3. WHERE the inspector is built, THE Dev_Viewer SHALL show the result on pointer hover
   and on keyboard focus of the canvas with arrow keys.

### R15 — Ownership, honesty and records

**User story:** As the author, I want the author-owned files untouched, honest claims
and up-to-date records, so that the project stays handoff-ready.

#### Acceptance Criteria

1. THE implementation SHALL not modify `src/core/decoder.ts` or `src/gpu/shaders/decode.wgsl`;
   the existing `decode-contract.test.ts` and all decode cases SHALL still pass.
2. THE `src/core` modules of this spec SHALL import only from `src/core`.
3. THE Dev_Viewer and the records SHALL state: the zoom invents detail and is less
   accurate than bicubic; benchmarks name the GPU, browser and image type; flat and
   repeating images are slow on the GPU encode path (decision 0004).
4. THE spec SHALL be closed with an update of `docs/current-state.md`,
   `docs/architecture.md`, `docs/kiro/spec-seeds.md` §6 and `docs/kiro/usage-journal.md`,
   and decision records for the ladder zoom and the filter-check outcome.
5. THE `shader-reviewer` agent SHALL review `ladder.wgsl`, `present.wgsl` and the new
   host code before the spec is closed, and every high and medium finding in agent-owned
   code SHALL be fixed.
6. THE checks `pnpm test`, `pnpm typecheck`, `pnpm shaders:check`, `pnpm build` and
   `pnpm test:gpu` SHALL pass at close-out, and the close-out record SHALL list any check
   that could not run.
