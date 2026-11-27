# Requirements Document

Spec: product-ui.

Seed: `docs/kiro/spec-seeds.md` §7. Milestone M7a in [docs/roadmap.md](../../../docs/roadmap.md).
Product direction and quality bar: `.kiro/steering/product.md` (decision 0005). Depends on
`effects` (M6) and `colour` (M6b), both complete. Feeds `deploy` (M7b). Design: `design.md`
(cited as D*n*). Requirement IDs are `R<n>.<m>`.

## Introduction

Turn the pieces that exist (GPU encoder with CPU fallback, `LiveViewer` in grey and colour,
the dev page `/viewer`, the explainer animation) into the one-page product at `/`:

1. **Drop or pick a photo.** Encode it, showing what is happening and how long it took.
2. **Live viewer.** The dream slider (dream one way, abstraction the other), infinite zoom and
   pan, and the rule-edit effects (detail negative, kaleidoscope, shimmer), all live.
3. **How it works.** A drawer that decodes the photo's own rules from a pumpkin, with an
   iteration scrubber, and a three-step explanation.
4. **The quality bar of product.md:** consistent visual design; empty, loading and error states
   that say what to do next; keyboard-only use; visible focus; colour-blind-safe palette;
   `prefers-reduced-motion` respected; text alternatives; a CPU path with a clear notice when
   WebGPU is missing.

The dev pages (`/viewer`, `/selftest`, `/explainer`) stay as they are and are linked from a
small footer. This spec builds no new codec, shader or effect.

**Ownership.** `src/core/decoder.ts` and `src/gpu/shaders/decode.wgsl` are author-owned and are
not edited. The spec has no author task. The choice of which effects ship (KIV, decision 0010)
and the chroma switch defaults (decision 0011) are author decisions; the spec builds them so each
is one flag (R4.6, Q1, Q2).

**Honesty (product.md).** The UI says the zoom invents detail and is less accurate than plain
bicubic. Claims are limited to what is true: real time on ordinary GPUs, no model download,
stable frame to frame, identical on every device. Timings shown in the UI name the backend and
the GPU.

Requirements marked **[P]** are fast-check properties in Node (`pnpm test`). Requirements tested
in the browser run under Playwright (`pnpm test:gpu`). Requirements marked **[M]** are
measurements recorded with GPU, browser and image type. Requirements marked **[J]** are checked
by inspection and recorded.

## Glossary

- **Product_Page**: `src/app/index.html` and `src/app/product/*.ts`, served at `/`.
- **App_State**: the pure state machine of the page (`src/app/product/state.ts`): states
  `empty`, `loading`, `live`, `error`, with events and allowed transitions (design D2).
- **Photo_Prep**: `src/core/photoprep.ts`, pure sizing of a dropped image (fit, crop to the
  colour size rule) and the CPU-path size cap.
- **Encode_Job**: one encode of one photo, GPU first with the CPU fallback, in grey or colour;
  the CPU path runs in a Web Worker (D4).
- **Live_View**: the `LiveViewer` (GPU) or the CPU renderer behind one interface (D5).
- **How_Drawer**: the "How it works" panel with the pumpkin decode and the iteration scrubber.
- **Product_Effects**: the effect flags the product ships with (`EffectFlags`), one place to turn
  an effect off (D7).
- **Sample_Photos**: a short list of licence-checked images from `test-images/` offered as one-click
  starts.
- **Dev_Viewer**, **Selftest_Page**, **LiveViewer**, **encodeColour**, **encodeAuto**,
  **chromaSettings**: as in the `effects` and `colour` specs.

## Requirements

### Requirement 1: Empty state and photo input

**User Story:** As a visitor, I want to start with my own photo or a sample in one action, so that
I see the effect within seconds.

#### Acceptance Criteria

1. WHEN the Product_Page loads with no photo THEN it SHALL show the product sentence, a drop zone
   that also opens a file picker on click and on Enter or Space, and three or four Sample_Photos
   as buttons with text labels and image thumbnails.
2. THE drop zone SHALL accept a file dropped anywhere on the page, a file chosen in the picker,
   and an image pasted from the clipboard. Only image types the browser can decode SHALL be
   accepted; anything else SHALL show an error that names the file type and says which types work.
3. WHEN a photo is chosen THEN Photo_Prep SHALL fit its long side to the size limit of the
   backend (512 on the GPU path, 128 on the CPU path) without upscaling, and crop the short and
   long side down to the nearest multiple of 32 (centre crop), with both sides at least 64. A
   photo whose result would be smaller than 64 on a side SHALL be rejected with a message giving
   the minimum size.
4. **[P]** FOR ANY image size w × h ≥ 1 and limit L in {128, 512}, Photo_Prep's output size SHALL
   satisfy: both sides are multiples of 32 and at most L; neither side exceeds the scaled source;
   the aspect ratio differs from the source by at most what the 32-pixel crop removes; or the
   result is a rejection exactly when a side would be below 64.
5. A greyscale photo (`isGreyscale` with tolerance 2) SHALL take the one-plane path, a colour photo
   the colour path (colour spec R7.1).
6. THE Sample_Photos SHALL be listed with source and licence in `test-images/SOURCES.md` (already
   true for the candidates); the page SHALL link to an about section that credits them.

### Requirement 2: Loading state

**User Story:** As a visitor, I want to see what is happening while my photo encodes, so that I do
not think the page has frozen.

#### Acceptance Criteria

1. WHEN encoding starts THEN the page SHALL show the chosen photo (the prepared pixels, not yet
   decoded), the stage ("Encoding on your GPU" or "Encoding on the CPU"), an elapsed-time counter
   updated at least four times a second, and a Cancel button.
2. THE page SHALL stay responsive while encoding: the CPU path SHALL run in a Web Worker, and on
   the GPU path the main thread SHALL not block for more than 50 ms at a time outside GPU waits
   (measured, R9.3).
3. WHEN Cancel is pressed, or another photo is chosen during an encode, THEN the running Encode_Job
   SHALL be abandoned (the worker terminated, or the GPU result ignored), and the page SHALL go to
   the empty state or start the new photo.
4. WHEN the encode finishes THEN the page SHALL show the encode time with the backend and the GPU
   name (for example "Encoded in 0.31 s on your GPU (AMD RDNA 2)"), and switch to the live state.
5. **[P]** App_State SHALL ignore a result whose job id is not the current job (a late result of a
   cancelled encode never replaces a newer photo).

### Requirement 3: Live viewer

**User Story:** As a visitor, I want to play with my photo, so that I see it dream and zoom in real
time.

#### Acceptance Criteria

1. THE live state SHALL show the decoded photo on a canvas with a text alternative naming the photo
   and the current zoom and effects, the dream slider (λ from 0, the photo as encoded, to 1, full dream;
   abstraction is cut, design Q1), a zoom control, and the effect controls of
   R4.
2. THE canvas SHALL support pan by pointer drag and by arrow keys while focused, zoom by the wheel
   (anchored at the pointer), by + and − keys while focused, and by the zoom control. Zoom SHALL go
   from 1× to the ladder limit (1024×), and the current zoom SHALL be shown as text.
3. Every control SHALL update the picture through the Live_View in the same frame scheduling as the
   Dev_Viewer (the `effects` pacer), with no full re-encode.
4. A "Reset" button SHALL return all effects to neutral and the view to 1×.
5. A "Download PNG" button SHALL save the currently displayed view at canvas resolution.
6. THE page SHALL show the honesty line (R8.1) next to the zoom control at all times in the live
   state.
7. THE CPU path SHALL offer the same controls; on it the notice of R6.2 is shown.

### Requirement 4: Effects in the product

**User Story:** As a visitor, I want the effects to be easy to find and to understand, so that I try
them.

#### Acceptance Criteria

1. THE dream slider SHALL be the primary control (largest, first). The other effects SHALL be in a
   group "More effects": detail negative (slider), kaleidoscope (a choice of the 7 non-identity
   symmetries plus "off", with plain names such as "Mirror left-right"), shimmer (an on/off switch
   plus amplitude).
2. EACH effect control SHALL have a one-line plain-language description (for example "Pushes every
   block's contrast towards the limit, so detail etches in.").
3. Shimmer SHALL be off by default. Under `prefers-reduced-motion: reduce` it SHALL never animate by
   itself; the control SHALL say so and offer a "Step" button instead (effects R7).
4. FOR a colour photo the chroma switches SHALL NOT be shown as such. The product SHALL use the
   `DEFAULT_CHROMA_SWITCHES` of decision 0011 (author decision Q2).
5. THE controls SHALL be built from `controlsFor(PRODUCT_EFFECTS)`, so turning an effect off removes
   its control and its effect everywhere.
6. `PRODUCT_EFFECTS` SHALL be one exported constant: dream, detail negative, kaleidoscope and
   shimmer on, abstraction off (author decision Q1, 2026-11-26), recorded in
   [decision 0012](../../../docs/decisions/0012-product-effects-and-animation.md).
7. **[P]** FOR ANY subset of Product_Effects switched off, the built control list SHALL contain
   exactly the enabled effects, and resetting SHALL give `DEFAULT_SETTINGS`.

### Requirement 4b: Kaleidoscope amount and animated effects (author decision Q6)

**User Story:** As a visitor, I want every effect to be able to move on its own, so that the photo
keeps changing without me touching it.

#### Acceptance Criteria

1. Kaleidoscope SHALL have an **amount** α in [0, 1] beside its symmetry choice: block i uses the
   chosen symmetry exactly when its rank in a fixed, seeded random order of the blocks is below
   α · N (N blocks); otherwise it keeps its encoded isometry (option A, no shader change).
2. **[P]** FOR ANY encoding, symmetry e and amounts α₁ ≤ α₂: α = 0 gives the encoded isometries;
   α = 1 gives `compose(e, iso)` for every block; the blocks switched at α₁ are a subset of those
   switched at α₂; the number switched is floor(α · N); the result is deterministic.
3. Dream (λ), detail negative (t) and kaleidoscope amount (α) SHALL each have an **Animate** switch.
   When on, the value moves smoothly between 0 and the value the user set with its slider:
   v(t) = v_set · (1 − cos(2π f t + φ)) / 2, rising from 0 to v_set and back.
   Shimmer is already time-based and keeps its own on/off and amplitude.
4. ONE **speed** control SHALL set f for the animated effects, from 0.02 Hz to 0.5 Hz (one cycle
   every 50 s to every 2 s), default 0.1 Hz. Each animated effect SHALL use its own fixed phase
   offset so they do not all peak together.
5. Animation SHALL be off by default, and under `prefers-reduced-motion: reduce` it SHALL never
   advance by itself; the existing **Step** button advances the shared clock for all animated
   effects and shimmer (effects R7).
6. **[P]** FOR ANY settings, animation spec and time t, the animated settings SHALL be valid for
   `composeSO`/`composeIsos` (so the decode stays a contraction); every animated value SHALL lie in
   [0, the user's value] and equal v_set · (1 − cos(2π f t + φ)) / 2 with the effect's fixed phase φ;
   the result SHALL be periodic in t with period 1 / f; values that are not animated, and every value
   when nothing is animated, SHALL equal the user's settings for every t.
7. **[P]** `needsAnimation` SHALL be true exactly when shimmer is on or at least one effect is
   animated, and reduced motion is off.
8. THE live viewer SHALL rewrite only what changes per frame: s/o when dream, negative or shimmer
   move; the isometry words when the kaleidoscope amount moves (one `updateTransforms` per frame at
   most), with no buffer, pipeline or module allocation.

### Requirement 5: How it works

**User Story:** As a curious visitor, I want to see why the code turns into the photo, so that I
understand what is different about this method.

#### Acceptance Criteria

1. A "How it works" button SHALL open a drawer (a dialog with a heading, focus moved into it, Escape
   and a Close button close it, focus returns to the button).
2. THE drawer SHALL decode the current photo's encoding, with the current effects, starting from a
   pumpkin image, and SHALL let the user scrub through iterations 0 to at least 12 with a slider;
   each position SHALL show the decoded image after that many iterations.
3. THE iterates SHALL be computed once when the drawer opens (GPU `capture` on the GPU path,
   `decodeReal` per iteration on the CPU path) and then shown without recomputing.
4. THE drawer SHALL have a three-step text explanation: the photo is cut into blocks and each block
   is described as a shrunk, turned, contrast-adjusted copy of another part of the photo; applying
   all those rules to any image moves it closer to the photo; repeating converges, whatever the
   start. It SHALL say that the effects edit these rules, which is why they update live.
5. Under `prefers-reduced-motion` the drawer SHALL not autoplay; otherwise a Play button MAY step
   through the iterations, never faster than 4 steps per second, and stop at the end.
6. **[P]** FOR ANY photo encoding and number of iterations n ≤ 16, the CPU iterates shown by the
   drawer SHALL equal `decodeReal` from the pumpkin after n iterations (the drawer's helper adds no
   other processing besides the colour conversion).

### Requirement 6: Errors and the CPU path

**User Story:** As a visitor without WebGPU or with a failing GPU, I want the page to still work and
to tell me what to do.

#### Acceptance Criteria

1. Every error SHALL be shown in the page (not only the console), in plain language, with what to do
   next (another photo, a smaller photo, another browser, reload), and with a details toggle showing
   the technical code (`GpuFailure.code` and message).
2. WHEN WebGPU is unavailable or the GPU path fails before the first frame THEN the page SHALL
   switch to the CPU path and show a notice: what happened in one sentence, that the CPU version is
   smaller (128 pixels) and slower, and which browsers support WebGPU.
3. WHEN the GPU fails during the live state (device lost or a frame failure) THEN the page SHALL
   keep the last frame visible, show the notice, and restart the photo on the CPU path without the
   user re-choosing it.
4. `?forceFallback=<code>` SHALL force the CPU path as on the dev pages (for tests).
5. **[P]** App_State SHALL have no transition that leaves the page without a visible state: every
   event in every state either moves to a defined state or is ignored, and `error` always carries a
   message and a next step.

### Requirement 7: Accessibility and design

**User Story:** As a visitor who uses a keyboard, a screen reader or reduced motion, I want the whole
product to work for me.

#### Acceptance Criteria

1. EVERY control SHALL be reachable and operable with the keyboard alone, in a logical tab order,
   with a visible focus ring of at least 2 px and a contrast of at least 3:1 against its background.
2. Text SHALL meet WCAG 2.2 AA contrast (4.5:1 for body text, 3:1 for large text and UI components);
   the colour tokens SHALL be chosen so, and a test SHALL check the token pairs used for text.
3. Status changes (loading, ready, errors, fallback) SHALL be announced through an `aria-live`
   region; sliders SHALL have labels and value text (`aria-valuetext`, for example "Dream 0.8").
4. THE palette SHALL not rely on red/green distinctions; the accent SHALL be distinguishable for
   common colour-vision deficiencies (checked by simulation, [J]).
5. `prefers-reduced-motion: reduce` SHALL disable all automatic animation (shimmer, drawer play,
   transitions).
6. THE layout SHALL work from 360 px to wide screens without horizontal scrolling; controls SHALL
   be at least 24 × 24 CSS pixels.
7. An automated accessibility check (axe-core through Playwright) SHALL report no serious or
   critical violations in the empty, live and drawer-open states.

### Requirement 8: Content and honesty

#### Acceptance Criteria

1. THE live state SHALL show: "The zoom invents detail. It is less accurate than plain bicubic
   enlargement, and no method recovers detail the camera did not capture."
2. AN about section SHALL say in a few sentences what fractal image coding is (Barnsley; Jacquin
   1992), why it fell out of use (encoding took minutes to hours) and what WebGPU changes, and SHALL
   claim only: real time on ordinary GPUs, no model download, stable frame to frame, identical on
   every device. It SHALL credit the sample photos and link `SOURCES.md` and the source code.
3. Benchmarks shown in the page (encode time) SHALL name the backend and GPU; no other performance
   claim SHALL be made in the UI.
4. **[J]** The text SHALL be checked against the honesty rules of product.md before close-out.

### Requirement 9: Verification

#### Acceptance Criteria

1. A Playwright test SHALL run the full flow on a sample photo on the GPU: empty state → pick sample
   → loading → live; move the dream slider (picture changes); zoom in (level changes); open the
   drawer and scrub (picture changes); close the drawer (focus returns); no GPU error.
2. Playwright tests SHALL cover: dropping a file, a rejected file type, Cancel during loading, the
   forced CPU path with its notice, reduced motion (shimmer and drawer do not animate), keyboard-only
   operation of every control, and the axe check of R7.7.
3. **[M]** Encode time and frame time of the product on the reference GPU, a colour and a grey sample
   at 512, and the longest main-thread task during a GPU encode, recorded in
   `docs/current-state.md` with the setup.
4. `pnpm test`, `pnpm typecheck`, `pnpm shaders:check`, `pnpm build` and `pnpm test:gpu` SHALL pass;
   the existing dev-page tests SHALL keep passing.

### Requirement 10: Quality bar and records

#### Acceptance Criteria

1. Plain TypeScript and DOM, hand-written CSS with custom properties, no UI framework (tech.md).
2. `src/core` SHALL stay free of DOM and GPU imports; new pure logic (Photo_Prep, App_State, the
   drawer's CPU helper) SHALL ship with tests, universal rules as fast-check properties.
3. The author-owned files SHALL NOT be edited.
4. `docs/current-state.md`, `docs/architecture.md`, `docs/roadmap.md` (M7a), `docs/kiro/handoff.md`
   and the usage journal SHALL be updated; author decisions taken during the spec SHALL get a
   decision record.
5. No commit is made unless the author asks.
