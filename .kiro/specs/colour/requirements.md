# Requirements Document

Spec: colour.

Seed: [decision 0007](../../../docs/decisions/0007-colour-milestone.md) (Accepted). Milestone
M6b. Product direction: `.kiro/steering/product.md`. Depends on `core-codec`,
`gpu-encoder`, `gpu-decoder`, `adaptive-blocks` and `effects` (all complete). Feeds
`product-ui` (M7). Design: `design.md` (cited as D*n*). GPU rules: `.kiro/steering/gpu.md`.
Requirement IDs are `R<n>.<m>`.

## Introduction

Today the whole pipeline is greyscale. Every one of the 24 files in `test-images/` is an
8-bit greyscale PNG, the viewer keeps only Y of a dropped photo (`planeFromBitmap`), and
`present.wgsl` writes one grey value to all three canvas channels. The product sentence is
"drop in any photo", and most photos are colour. This spec makes colour work end to end:

1. **Colour planes.** An RGB photo becomes Y at full size and Cb, Cr at half size (4:2:0,
   BT.601 full range), using the conversions already in `src/core/image.ts` plus new
   whole-image helpers.
2. **Colour encoding.** Each plane is encoded by the existing encoders (GPU with CPU
   fallback), as three single-channel `Encoding`s tied together by one `ColourEncoding`.
3. **Colour live decode.** One `GpuDecoder` and one ladder pass per plane, then one present
   pass that converts YCbCr to RGB on the GPU. `decode.wgsl` is used unchanged.
4. **Effects in colour.** Each effect is applied to Y, and by a per-effect switch also to
   Cb and Cr. Defaults come from looking at the result (R9), not from guessing.
5. **Colour test material** with recorded sources and licences, and a CPU path that also
   shows colour at the smaller fallback size.
6. **Measurements** of encode time, frame time and quality, stated with GPU, browser and
   image type.

Greyscale input keeps its current one-plane path, so every existing test and measurement
stays valid (R7).

**Ownership.** `src/core/decoder.ts` and `src/gpu/shaders/decode.wgsl` are author-owned and
are **not edited**. Colour needs no shader change in the decoder because the decoder
already works on one plane at a time. The shaders this spec changes (`ladder.wgsl`,
`present.wgsl`) are agent-owned. This spec has no author task.

**Honesty.** The colour zoom invents detail like the grey zoom and is less accurate than
bicubic; the product text must not say otherwise. Chroma is stored at quarter resolution,
so colour edges are softer than luminance edges (as in JPEG). No timing is quoted before
R10 records it with its setup.

Requirements marked **[P]** are required fast-check properties that run in Node
(`pnpm test`). Requirements verified on `/selftest` or `/viewer` run under Playwright
(`pnpm test:gpu`). Requirements marked **[M]** are measurements: they record findings with
the GPU, browser and image type, and a miss is reported, not hidden. Requirements marked
**[J]** are judgements by eye that the author confirms; the agent records what it saw and
marks the decision Proposed.

## Glossary

- **Plane**: `{ width, height, data: Float32Array }`, values in [0, 255] (`src/core/image.ts`).
- **Colour_Planes**: `{ y: Plane; cb: Plane; cr: Plane }` with `cb` and `cr` at half the
  width and height of `y` (4:2:0).
- **Colour_Module**: new `src/core/colour.ts` (`rgbaToPlanes`, `planesToRgba`,
  `isGreyscale`, `colourWindow`, `checkColourSize`).
- **Colour_Encoding**: `{ width, height, y: Encoding; cb: Encoding; cr: Encoding }`, each
  member a one-channel `Encoding` at its own plane size.
- **Colour_Encoder**: new `src/gpu/colourencoder.ts` (`encodeColour`), three `encodeAuto`
  calls on one device, with aggregated timings and fallback.
- **Plane_Rig**: the decoder, ladder, transforms, domain means and output buffer of one
  plane inside `LiveViewer`.
- **Chroma_Shift**: a ladder parameter (0 or 1). With 1 the sampled level-canvas coordinate
  is `(ox + offset) >> 1` instead of `ox + offset`, so a chroma plane at half size is read
  at the luma window position (D3).
- **Colour_Present**: the colour mode of `present.wgsl` / `present.ts`: three f32 window
  buffers in, BT.601 inverse conversion, RGB out.
- **Chroma_Switches**: per-effect booleans saying whether an effect also applies to Cb and Cr.
- **Effect_Mapper**, **Ladder_Reference**, **Ladder_View**, **Live_Viewer**, **Dev_Viewer**,
  **Present**, **GPU_Decoder**, **Decode_Shader**, **Real_Decoder**, **Selftest_Page**,
  **Pacer**: as in the `effects` spec glossary. **sMax**: the contraction limit.
- **Neutral settings**: `DEFAULT_SETTINGS` with all effects off; `composeSO` returns the
  encoding's own s and o (clamped to sMax) for them.

## Requirements

### Requirement 1: Colour planes

**User Story:** As a user dropping in a colour photo, I want it split into luminance and
two half-size chroma planes, so that the existing grey codec can encode each plane.

#### Acceptance Criteria

1. THE Colour_Module SHALL convert an RGBA image of even size to Colour_Planes: Y from the
   BT.601 full-range formula at full size; Cb and Cr from the same formula, then reduced by
   `downsample2x` (2 × 2 box average) to half size. Alpha SHALL be ignored.
2. THE Colour_Module SHALL convert Colour_Planes back to RGBA by upsampling each chroma
   plane by pixel repetition, applying the BT.601 inverse, clamping to [0, 255] and rounding
   to the nearest integer, with alpha 255.
3. WHEN the width or height is not a multiple of 32 THEN `checkColourSize` SHALL throw a
   RangeError naming the size and the rule (chroma must be a multiple of the largest range
   block, 16, so luma must be a multiple of 32). Sizes below 64 SHALL also throw: the
   quadtree needs each plane to be at least 2 × maxRange = 32, and chroma is half size.
   (The first version said 32; the colour study's tests found that 32 × 32 gives a 16 × 16
   chroma plane the quadtree rejects.)
4. `isGreyscale(rgba, tolerance)` SHALL return true when every pixel has
   |R−G| ≤ tolerance and |G−B| ≤ tolerance (default tolerance 0), so that grey photos stay
   on the one-plane path.
5. **[P]** FOR ANY RGB image with chroma kept at full size, converting to YCbCr and back
   SHALL recover every channel within 0.1 grey levels before rounding (the task records the
   observed maximum over the RGB cube; the bound is revised, with the number shown, if the
   observed maximum is larger).
6. **[P]** FOR ANY image with R = G = B at every pixel, Cb and Cr SHALL equal 128 within
   float tolerance and the round trip SHALL return the original image exactly.
7. **[P]** FOR ANY RGBA image, each chroma plane value SHALL equal the mean of the
   corresponding 2 × 2 block of full-size chroma, clamped to [0, 255], within float tolerance
   (pure red and pure blue give 255.5 before the clamp, so the clamp is applied once, after
   the average), and every plane SHALL stay inside [0, 255].

### Requirement 2: Colour encoding

**User Story:** As the app, I want one call that encodes a colour photo, with the GPU when
it works and the CPU when it does not, so that colour does not add a second failure mode.

#### Acceptance Criteria

1. THE Colour_Encoder SHALL encode Y at full size and Cb, Cr at half size with `encodeAuto`
   on the same device, passing the same `EncodeParams` to all three, and return a
   Colour_Encoding whose three members are one-channel Encodings of the right sizes.
2. EACH plane SHALL satisfy the codec invariants of the project: every |s| ≤ sMax < 1, and
   the reported error uses the quantised s and o.
3. THE result SHALL report per-plane backends and timings and an aggregate: total device
   milliseconds, total host milliseconds, and the first fallback (code and message) if any
   plane fell back.
4. WHEN the GPU path fails for one plane THEN the Colour_Encoder SHALL encode that plane on
   the CPU and still return a complete Colour_Encoding (the planes may use different
   backends); it SHALL NOT retry the planes already done.
5. WHEN `forceFallback` is set THEN all three planes SHALL use the CPU path.
6. **[P]** FOR ANY Colour_Planes from a synthetic image, the CPU colour encode of the three
   planes SHALL give three Encodings whose transforms tile their plane exactly (no gaps, no
   overlap) and whose sizes are (W, H), (W/2, H/2), (W/2, H/2).
7. **[M]** Flat and nearly flat planes are slow on the GPU path (decision 0004), and smooth
   chroma planes of real photos are close to flat. THE encode time of Y, Cb and Cr and the
   unresolved fraction of Cb and Cr SHALL be measured on the colour test images (R10).

### Requirement 3: Effects on planes

**User Story:** As a user moving the dream slider on a colour photo, I want the colour to
stay sensible, so that the picture does not turn into noise or a colour cast.

#### Acceptance Criteria

1. THE effect functions of `src/core/effects.ts` SHALL be reused unchanged for every plane,
   each with its own transforms and its own domain means (`domainMeans(ts, plane)`).
2. THE settings handed to chroma planes SHALL be derived from the user's settings and the
   Chroma_Switches by `chromaSettings(settings, switches)`: an effect whose switch is off
   SHALL be replaced by its neutral value (λ = 0, negative = 0, shimmer off); kaleidoscope
   SHALL follow its switch.
3. WHEN all switches are off THEN a chroma plane's composed s and o SHALL equal the neutral
   result (the encoding's own values), and the chroma decoder SHALL not be updated when only
   luma-only settings change.
4. **[P]** FOR ANY settings and switches, `chromaSettings` SHALL return valid settings
   (accepted by `composeSO`), SHALL leave an enabled effect's value unchanged, and SHALL
   return neutral values for a disabled one.
5. **[P]** FOR ANY planes' transforms, settings, switches and time, every composed |s| SHALL
   be at most sMax and the contraction bound of the `effects` spec SHALL hold per plane,
   so the colour decode converges from any start.
6. THE default Chroma_Switches SHALL be set from R9 and recorded in decision 0011. Until R9
   is done the code default is: kaleidoscope on, dream, abstraction, negative and shimmer off.
7. WHEN shimmer applies to chroma THEN each plane SHALL use the same seed, and the block
   index within that plane's transform list gives the phase (D5); no cross-plane phase
   alignment is promised.

### Requirement 4: Colour display reference

**User Story:** As a tester, I want a CPU specification of the colour image on screen, so
that the GPU colour path has something exact to be checked against.

#### Acceptance Criteria

1. `colourWindow` in the Colour_Module SHALL return the RGBA window for a view: the luma
   window from `ladderView(Y)` with parameters (L, ox, oy, outW, outH, z64), and each chroma
   window from `ladderView(Cb|Cr)` with the same parameters and `shift = 1`, then convert
   to RGB with clamping and rounding.
2. `ladderView` and `ladderPixel` SHALL accept `shift` 0 or 1 (default 0). With shift 1 the
   sampled coordinate is `floor((ox + off(i)) / 2)` clamped to the plane's own canvas; the
   rest of the ladder is unchanged. A shift outside {0, 1} SHALL throw a RangeError.
3. **[P]** FOR ANY synthetic plane encoding, view and `shift = 0`, results SHALL equal the
   current `ladderView` exactly (no regression of the `effects` properties).
4. **[P]** FOR ANY photo with Cb = Cr = 128, `colourWindow` SHALL return R = G = B = round(Y
   window) at every pixel, so grey content looks grey.
5. **[P]** AT level 0 and zoom 1, `colourWindow` SHALL equal `planesToRgba` of the same
   region (chroma by pixel repetition), so the colour display agrees with the offline
   conversion.
6. **[P]** FOR ANY view, the chroma sample coordinate of output pixel i SHALL equal
   `floor(c / 2)` where c is the luma sample coordinate of the same pixel (before clamping),
   in each axis. In particular, at level 0 and zoom 1 the luma pixels (2m, 2m + 1) SHALL read
   the same chroma pixel when ox is even, so pixel repetition has no odd/even jitter.
7. THE colour window SHALL clamp samples that fall past the canvas edge exactly like the
   luma window (the contract of the `effects` spec, R9).

### Requirement 5: Colour on the GPU

**User Story:** As a user on a GPU browser, I want colour at the same smooth frame rate as
grey, so that the dream slider still feels live.

#### Acceptance Criteria

1. THE ladder shader SHALL read the shift from the uniform (`pad0` becomes `shift`) and
   SHALL apply it as in R4.2. `packLadderParams` and `unpackLadderParams` SHALL carry it and
   reject values other than 0 and 1.
2. THE Present class SHALL gain a colour draw taking three f32 window buffers (Y, Cb, Cr) of
   equal size. THE fragment shader SHALL convert with the BT.601 inverse, clamp to [0, 255]
   and write RGB. The existing grey draw SHALL keep its signature and its output.
3. THE shader SHALL need no workgroup memory and no barrier; it SHALL pass `pnpm shaders:check`
   (naga) and be added to `scripts/hooks/check-wgsl.mjs` if a new file is created.
4. ON the Selftest_Page, a colour case SHALL render a synthetic colour window with the colour
   present pass to an offscreen canvas, read it back, and compare with `colourWindow`
   (R4.1): every channel SHALL agree within 1 grey level (8-bit rounding of the float result).
5. ON the Selftest_Page, colour ladder cases SHALL compare the GPU chroma window with the
   Ladder_Reference at shift 1 for L = 0 to 4 and several origins, within the existing decode
   tolerance (1 grey level).
6. WHEN the device lacks a limit the colour path needs THEN creation SHALL return a
   `limit-insufficient` failure naming the limit, and the viewer SHALL fall back as in the
   `effects` spec (R11.6 there).

### Requirement 6: Colour Live_Viewer

**User Story:** As the app, I want the live loop to run three planes through one frame, so
that an effect change updates the colour picture once, not three times.

#### Acceptance Criteria

1. Live_Viewer SHALL accept an optional colour initialisation (the Colour_Encoding and the
   Colour_Planes) and then hold three Plane_Rigs. WITHOUT it, behaviour and every existing
   `liveviewer.test.ts` expectation SHALL be unchanged.
2. A working frame SHALL: compose s and o for each plane that needs it (R3.3), call
   `updateSO` once per changed plane, call `updateTransforms` on a plane only when its
   effective kaleidoscope isometry changed, run `step(m)` on each plane, run one ladder pass
   per plane at the same level, and issue one colour present draw.
3. THE iteration count m SHALL come from the Pacer using the SUM of the three step times, so
   the frame budget is shared. A frame SHALL NOT allocate buffers, pipelines or modules (the
   present pass's per-draw bind group is the one per-frame object, as in the grey path).
4. WHEN any plane's step or the view submission fails THEN the frame SHALL report the failure,
   leave the scheduler dirty (retry on the next tick) and destroy nothing itself.
5. `readDisplayed` SHALL keep returning the luma window; a new `readDisplayedColour` SHALL
   return the three window planes, from which the dev page computes RGB with the core
   conversion for checksums.
6. `destroy` SHALL release all three rigs.
7. THE re-entrancy guard of the `effects` spec SHALL cover the colour frame as well.

### Requirement 7: Dev viewer

**User Story:** As the author, I want to drop a colour photo on `/viewer` and see it in
colour on the GPU and on the CPU path, so that I can judge the effects.

#### Acceptance Criteria

1. THE page SHALL read dropped or sample images as RGBA, call `isGreyscale`, and take the
   colour path only for colour images; grey images SHALL keep the one-plane path with
   identical output to today.
2. THE image size parameter SHALL be validated with `checkColourSize` for colour images; a
   bad size SHALL show the message of R1.3 and not start.
3. THE page SHALL provide one checkbox per effect for the Chroma_Switches (built from the
   effect list, visible only when a colour image is loaded), keyboard-operable, with a
   visible focus ring, and `window.__viewer` SHALL publish `colour: boolean` and the
   current switches.
4. THE CPU path (forced fallback or no WebGPU) SHALL decode three planes with `decodeReal`,
   build the window with `colourWindow`, and draw RGBA to the 2D canvas. THE limit of 128 × 128
   SHALL stay, and the page SHALL say so when a colour image is larger.
5. `window.__viewer.checksum()` SHALL hash the RGB result in colour mode (hash of the three
   window planes), so the Playwright tests can detect any change of the picture.
6. THE block inspector SHALL keep reading the luma encoding and SHALL say so in its text
   ("luma block") when colour is on.
7. A Playwright test SHALL assert, on a colour sample, that the canvas is not grey (some
   pixel has R, G and B differing by more than 8), that the dream slider changes the picture,
   that a switch changes the picture only when the effect is active, and that the forced
   CPU fallback also shows colour. "Changes nothing" is asserted on the CPU path: the GPU
   path warm-starts, so every input runs more decode iterations and moves the float result
   slightly even when no setting that matters changed (found when the test first ran).

### Requirement 8: Colour test material

**User Story:** As the author, I want colour samples with known licences, so that I can
test and demo colour without legal doubt.

#### Acceptance Criteria

1. `test-images/` SHALL gain colour crops for at least four of the images already listed in
   `SOURCES.md` whose originals are colour, taken with the same crop rule (short side
   resized to 1024 with Lanczos, centre crop 512 × 512) and saved as 8-bit RGB PNG as
   `test-images/colour/<name>.png` (a subdirectory, so studies that list `test-images/*.png`
   do not read them as greyscale photos). The existing greyscale files SHALL NOT change.
2. EACH new file SHALL have a `SOURCES.md` row giving the Commons page, the licence tag
   re-checked at fetch time, and a note that it is the colour original of the grey file.
   An image whose licence cannot be confirmed SHALL NOT be added.
3. A script SHALL record how the colour crops were made (URL list and command), so they can
   be rebuilt; it SHALL live in `scripts/` and print the licence tag it saw.
4. SYNTHETIC colour fixtures (seeded, deterministic) SHALL cover unit and property tests,
   so Node tests do not depend on the PNG files.
5. WHEN a candidate image turns out to be greyscale or near-greyscale (`isGreyscale` with
   tolerance 8 true) THEN the task SHALL say so and pick another.

### Requirement 9: Effects in colour [J]

**User Story:** As the author, I want to see each effect in colour and decide whether it
also applies to the chroma planes.

#### Acceptance Criteria

1. FOR each of dream (λ = 1), abstraction (λ = −0.75), detail negative (t = 0.85),
   kaleidoscope (e = 4) and shimmer (amplitude 0.5), on at least two colour crops, the agent
   SHALL capture stills with the switch off and on (screenshots via the Playwright MCP, kept
   outside the repository unless the author asks) and describe what changed, factually.
2. THE agent SHALL propose the default switch per effect with a one-line reason, and write
   decision 0011 (Proposed). It SHALL NOT claim an aesthetic outcome the author has not
   confirmed; the author accepts or amends the defaults.
3. THE note SHALL say plainly where chroma processing causes a visible colour cast, hue flip
   or loss of saturation.

### Requirement 10: Measurements [M]

**User Story:** As the author, I want numbers for colour, so that nothing in the product copy
is a guess.

#### Acceptance Criteria

1. Encode time per plane and in total (GPU, with the CPU fallback time for one 128 × 128 colour
   image), the unresolved fraction of Cb and Cr, and the same for the grey Y alone, on the colour
   test images at 512 × 512.
2. Frame time per update for the live sweep of the `effects` task 15.2 method (100 updates,
   three sweeps, m = 8, 512 × 512), grey versus colour, with the step share, and whether the
   16.7 ms target holds.
3. Quality: RGB PSNR of the colour zoom at 2 against the colour original, next to bicubic of the
   RGB, and Y-only PSNR, on at least three colour crops (the method of decision 0008, D14).
4. EACH result SHALL be recorded in `docs/current-state.md` with GPU, browser, OS, image type,
   what was not measured, and a plain statement when a target is missed. Decision 0007 estimated
   about 1.5 × the grey slider cost; the measurement SHALL state whether that estimate held.

### Requirement 11: Quality bar and ownership

#### Acceptance Criteria

1. `src/core/decoder.ts` and `src/gpu/shaders/decode.wgsl` SHALL NOT be edited. A write blocked
   by `guard-author-owned` SHALL be reported, not worked around.
2. EVERY new `src/core` function SHALL ship with tests in the same task; universal rules SHALL
   be fast-check properties.
3. EVERY shader change SHALL pass `pnpm shaders:check` and the `/selftest` oracle; shader
   comments SHALL explain the why (shift, conversion, no barrier), as `gpu.md` requires.
4. `src/core` SHALL NOT import from `src/gpu` or `src/app`.
5. THE `shader-reviewer` agent SHALL review the changed shaders and host code before close-out;
   high and medium findings in agent-owned code SHALL be fixed.
6. No commit is made unless the author asks.

### Requirement 12: Records

#### Acceptance Criteria

1. Decision 0011 (Proposed) SHALL record the plane layout, the chroma shift choice, the Chroma_
   Switch defaults with the evidence of R9, and the measured cost of R10.
2. `docs/current-state.md`, `docs/architecture.md`, `docs/kiro/spec-seeds.md`,
   `docs/kiro/usage-journal.md` and `docs/kiro/handoff.md` SHALL be updated; paths SHALL be
   repository-relative, and checks that could not run SHALL be listed.
3. `test-images/SOURCES.md` SHALL list the new files (R8.2).
