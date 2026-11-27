# Design: product-ui (M7a)

Requirements: `requirements.md` (cited as R*n.m*). Builds on the `effects` and `colour` designs
(cited as "effects D*n*", "colour D*n*"). Product rules: `.kiro/steering/product.md`.

## Overview

The product is one page at `/` with four states. Almost everything it shows already exists and is
tested; this spec adds the page, its state machine, photo sizing, the encode job with
cancellation, the "How it works" drawer and the design system.

```
drop / pick / paste ──► Photo_Prep (fit, crop to 32s) ──► Encode_Job (GPU, else CPU in a worker)
                                                              │
                                ┌─────────────────────────────┘
                                ▼
                   Live_View: LiveViewer (GPU) or CpuView (core refs)  ◄── controls, zoom, pan
                                │
                                └──► How_Drawer: own decoder(s) from a pumpkin, capture 0..12
```

Findings from reading the code that shape the design:

- `encodeGpu` and the quadtree encoder do their host refit synchronously after the GPU readback.
  For a 512×512 colour photo the colour task measured 2.6 to 3.1 s of host time for Y. Run as is,
  the page would freeze for seconds (R2.2). See D4.
- `GpuDecoder.capture` resets the decoder to its start image. The drawer must not capture on the
  LiveViewer's decoders; it builds its own (D6).
- A WebGPU canvas cannot be read with `toBlob` after the frame is presented. Download goes through
  `readDisplayed` / `readDisplayedColour` and the core conversions (D8).
- The live path has only been exercised on square images. Non-square photos (R1.3) need a check
  in the oracle and the end-to-end test (D3).
- `explainer.ts` already draws a procedural pumpkin; it moves to a shared app module.

## Architecture

```mermaid
graph TD
  subgraph app [src/app/product]
    main[main.ts: wiring, DOM events]
    state[state.ts: App_State reducer, pure]
    views[views.ts: render state to DOM]
    input[input.ts: drop, paste, picker, decode to RGBA]
    job[encodejob.ts: GPU encode with yielding, CPU in worker, cancel]
    worker[encode.worker.ts]
    live[liveview.ts: LiveView interface; GpuLiveView, CpuLiveView]
    drawer[drawer.ts: How_Drawer]
    pumpkin[../pumpkin.ts: shared with explainer]
  end
  subgraph core [src/core, pure]
    prep[photoprep.ts]
    iter[iterate.ts: iterates from a start, grey and colour]
    colour[colour.ts]
    effects[effects.ts]
  end
  subgraph gpu [src/gpu]
    lv[liveviewer.ts]
    enc[auto.ts, colourencoder.ts, encoder.ts, qtencoder.ts]
    dec[decoder.ts]
  end
  main --> state
  main --> views
  main --> input
  main --> job
  main --> live
  main --> drawer
  job --> worker
  job --> enc
  worker --> enc
  input --> prep
  live --> lv
  live --> iter
  drawer --> dec
  drawer --> iter
  drawer --> pumpkin
```

`state.ts` is a pure reducer (`(state, event) => state`); `main.ts` performs the effects the
state asks for (start a job, create a viewer, destroy one). This is the Elm/MVU shape, chosen
because the page's hard cases are ordering cases (a late encode result, a GPU failure during a
frame, Cancel) and a pure reducer can be tested exhaustively in Node (R6.5).

### State machine (UML state machine)

```mermaid
stateDiagram-v2
  [*] --> empty
  empty --> loading: PhotoChosen(photo) [prep ok] / startJob(id)
  empty --> error: PhotoChosen [prep rejects] / message
  loading --> live: JobDone(id == current) / createView
  loading --> loading: JobDone(id != current) / ignore
  loading --> loading: PhotoChosen / cancel job, startJob(new id)
  loading --> empty: Cancel / cancel job
  loading --> loading: JobFellBack(id) / note "CPU path"
  loading --> error: JobFailed(id == current) / message
  live --> loading: PhotoChosen / destroy view, startJob
  live --> loading: GpuLost / keep last frame, notice, startJob(cpu)
  live --> live: Control / update view
  error --> loading: PhotoChosen / startJob
  error --> empty: Dismiss
```

Forbidden transitions: `live` never goes to `empty` (only a new photo replaces it); a result for
a job that is not current never changes the state (R2.5); `error` always carries a message and a
next step (R6.5). The drawer is a sub-state of `live` (open/closed), not a top-level state.

## Design decisions

### D1. One page, the dev pages untouched

`index.html` becomes the product. `/viewer`, `/selftest` and `/explainer` keep their own HTML and
tests; the product imports the same `src/core` and `src/gpu` modules. Duplication between
`viewer.ts` and the product (the CPU renderer, colour loading) is moved into shared modules
(`liveview.ts`, `input.ts`) only where the product needs it; `viewer.ts` is not refactored in this
spec (YAGNI; it is a dev page with passing tests).

### D2. Pure App_State reducer

States `empty | loading | live | error` with a `jobId` counter, the prepared photo, the backend,
the notice (fallback), and in `live` the settings, view and drawer flag. Events: `PhotoChosen`,
`PrepRejected`, `JobFellBack`, `JobDone`, `JobFailed`, `Cancel`, `GpuLost`, `Control`, `Reset`,
`DrawerOpen`, `DrawerClose`, `Dismiss`. The reducer returns the next state plus a list of
commands (`startJob`, `cancelJob`, `createView`, `destroyView`, `announce`) that `main.ts` runs.
Property tests (R2.5, R6.5) generate random event sequences.

### D3. Photo sizing

`prepSize(w, h, limit)`: scale = min(1, limit / max(w, h)); w′ = floor(w·scale / 32)·32, same for
h′; reject when w′ or h′ < 64. The image is drawn scaled to (w·scale, h·scale) and centre-cropped
to (w′, h′), so at most 31 pixels per side are lost. Limit 512 on the GPU path, 128 on the CPU
path. Non-square sizes go through the same encoders; task 8 adds a non-square case to the
colour oracle and the end-to-end test, because the live path has only been tested on squares.

### D4. Keeping the page responsive while encoding

| Option | Main thread during the 2 to 3 s host refit | Risk |
|---|---|---|
| A. Run as is | Blocked | Violates R2.2 |
| B. Whole encode in a worker (WebGPU in a worker) | Free | Needs WebGPU in workers in every target browser; a second device; transforms passed back |
| **C. Yield in the host loops; CPU fallback in a worker** | Free except chunks of ≤ ~16 ms | Small change to agent-owned host code |

Choice: **C**. `encodeGpu` and the quadtree driver get an optional `yieldEvery` (milliseconds,
default off, so tests and the dev pages behave exactly as now); when set, the host loop awaits a
macrotask whenever that much time has passed. The CPU fallback (`encodeGrey`, `encodeQuadtree`,
three planes in colour) runs in `encode.worker.ts`, which imports only `src/core` and posts the
encodings back; cancelling terminates the worker. The GPU job is "cancelled" by bumping the job id
and ignoring its result (GPU work cannot be aborted mid-submit).

**Revised in tasks 10 and 12 (measurement and review):**
- Yielding between blocks was not enough: `saaMaxOf`, the lazy pool build and one block's exact
  scan ran 57 to 92 ms each. The host functions in `refit.ts` are now step generators that pause
  every `HOST_CHUNK` (64) domains; `drainYielding` / `mapYieldingSteps` (`hostloop.ts`) check the
  clock at every pause, and the sync functions drain the same generators. After the fix the Long
  Tasks API showed 0 long tasks in six 512 encodes.
- The GPU job is now aborted, not only ignored: `EncodeGpuOptions.signal` is checked at every host
  turn and between levels, and the abort throws after the buffers are freed. The page keeps GPU
  encodes one at a time (a promise chain), so an abandoned encode never overlaps the next. A job
  acts only while the page is `loading` its id.
- Error scopes in `encodeGpuQuadtree` wrap only the upload and each level's search with its
  readback. The yielding host refit runs outside them, so a scope never stays open across browser
  turns while other GPU work (live view, drawer) runs.
- The live view pauses while the drawer is open (the drawer decodes on the same device).

### D5. One Live_View interface

```ts
interface LiveView {
  setSettings(s: EffectSettings): void; setView(v: View): void; setReducedMotion(r: boolean): void;
  stepClock(sec: number): void;
  frame(now: number): Promise<{ worked: boolean; failure?: GpuFailure }>;
  snapshotRgba(): Promise<Uint8ClampedArray>;   // for Download and tests
  destroy(): void;
}
```

`GpuLiveView` wraps `LiveViewer` (grey or colour). `CpuLiveView` is the Dev_Viewer's CPU renderer
moved into a class (decodeReal per plane, ladderView / colourWindow, 2D canvas). The page's
animation loop is the Dev_Viewer's (one frame in flight, idle when the scheduler is idle).

### D6. The drawer builds its own decoders

On open: compose s/o and isos for the current settings (luma and chroma as the LiveViewer does,
`chromaSettings` for chroma), build the pumpkin start at the photo size (RGBA → planes for colour,
luma for grey), create one `GpuDecoder` per plane with that start, `capture([0..12])`, convert each
iterate to RGBA (`planesToRgba` for colour), destroy the decoders. On the CPU path the same is done
with `iterateFrom` in `src/core/iterate.ts` (R5.6). Iterates are kept as small canvases (`ImageBitmap`)
for scrubbing. Memory at 512×512 colour: 13 × 1 MB RGBA, acceptable.

### D7. Product effects and defaults

`PRODUCT_EFFECTS: EffectFlags` in `src/app/product/config.ts`, default all on (Q1). Controls come
from `controlsFor(PRODUCT_EFFECTS)`; the dream control is shown as the primary slider labelled
"Abstract … Dream". Chroma switches use `DEFAULT_CHROMA_SWITCHES` (Q2) and are not shown. Encoder:
`adaptive: true` (quadtree, decision 0008) with `yieldEvery: 12` (Q3); measured in task 10.

### D8. Download

`snapshotRgba()` reads the displayed windows back (`readDisplayed`/`readDisplayedColour`), converts
with the core (`yccToRgb8` for colour, round and clamp for grey), puts them in an offscreen 2D canvas
and calls `toBlob("image/png")`. The file name is `<photo>-collage.png`.

### D9. Visual design

Hand-written CSS with tokens (`--bg`, `--surface`, `--text`, `--muted`, `--accent`, `--focus`,
`--danger`, spacing and radius scale). Dark theme with a warm orange accent (Kiroween), chosen so
text pairs meet 4.5:1 and the accent and focus colours are distinguishable under deuteranopia and
protanopia (orange vs blue; no red/green pair carries meaning). A token-contrast unit test checks the
text and UI pairs against WCAG formulas (R7.2). Layout: canvas left, controls right on wide screens;
stacked below 720 px. No transitions under reduced motion.

### D11. Kaleidoscope amount and animation (Q6, author decision)

**Amount (option A).** `EffectSettings` gains an optional `kaleidoscopeAmount` α (default 1, so every
existing caller behaves as before). `composeIsos` switches block i to `compose(e, iso)` when
`rank(i) < floor(α · N)`, where `rank` is a seeded permutation of 0..N−1 (Fisher–Yates with
`mulberry32`, built once per encoding and cached by length and seed). Raising α only adds blocks, so
the picture changes by spreading, never by flicker. No shader change: only the isometry words move,
through the existing `updateTransforms`. Each chroma plane uses its own block list, so with the
chroma switch on its blocks switch independently of luma's (they are different blocks anyway).

**Animation.** A pure `animateSettings(user, anim, timeSec)` in `src/core/animate.ts`:

```
anim = { dream: bool, negative: bool, kaleidoscope: bool, hz }       // hz clamped to [0.02, 0.5]
v(t) = v_user · (1 − cos(2π · hz · t + φ_effect)) / 2,  φ = 0, 2π/3, 4π/3 (fixed per effect)
```

Animated values stay in [0, v_user], so validity and the contraction bound are inherited from the
`effects` properties. The shared clock is the `effects` clock (`advanceClock`), so reduced motion and the Step button work unchanged.
`needsAnimation` is widened to "shimmer on or any effect animated". `LiveViewer` gets
`setAnimation(anim)`; per frame it computes `animateSettings` first, then the existing composition. It
already recomposes s/o every animated frame; for the isometries it compares the effective (e, α) pair
instead of e alone, so `updateTransforms` runs only when the switched set changes.

Phases: φ = 0 for all would make the effects peak together, which reads as one pulse. Offsets of a
third of a cycle (dream 0, negative 2π/3, kaleidoscope 4π/3) keep the photo changing.

### D10. Accessibility checks

`@axe-core/playwright` is added as a dev dependency (the one new package) for R7.7. Sliders are
native `<input type="range">` with `<label>` and `aria-valuetext`; the drawer is a native `<dialog>`
(`showModal`, focus trap and Escape for free); status uses one `aria-live="polite"` region and errors
use `role="alert"`.

## Components and interfaces

```ts
// src/core/photoprep.ts
export const GPU_LIMIT = 512, CPU_LIMIT = 128, MIN_SIDE = 64, STEP = 32;
export type PrepResult = { ok: true; width: number; height: number; scale: number; cropX: number; cropY: number }
                       | { ok: false; reason: "too-small"; minSide: number };
export function prepSize(width: number, height: number, limit: number): PrepResult;

// src/core/iterate.ts
export function iterateGrey(width: number, height: number, ts: readonly RealTransform[], start: Plane, n: number): Plane[];   // n + 1 planes
export function iterateColour(ts: {y; cb; cr}, start: ColourPlanes, n: number): Uint8ClampedArray[]; // RGBA per iterate

// src/app/product/state.ts
export type AppState = Empty | Loading | Live | ErrorState;
export function reduce(s: AppState, e: AppEvent): { state: AppState; commands: Command[] };

// src/gpu (additions)
interface EncodeGpuOptions { ...; yieldEvery?: number }   // encoder.ts, qtencoder.ts / qtdriver.ts
```

## Error handling

| Scenario | Response |
|---|---|
| Not an image / undecodable | error state: "That file isn't an image this browser can open. Try a JPEG, PNG or WebP." |
| Too small after prep | error: "This photo is too small; it needs at least 64 pixels on each side." |
| No WebGPU / no adapter / limits | CPU path, notice with the reason and browser advice (R6.2) |
| Encode fails on the GPU | encodeAuto falls back per plane; notice |
| Device lost or frame failure in live | keep last frame, notice, re-encode on the CPU (R6.3) |
| CPU worker error | error state with details and "try a smaller photo" |
| Download fails | toast-like message in the live region; the view keeps running |

## Correctness properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Photo sizing obeys the size rule
*For any* w, h ≥ 1 and limit in {128, 512}, `prepSize` either rejects exactly when a side would be
below 64, or returns sides that are multiples of 32, at most the limit and at most the scaled source,
with the crop offsets inside the scaled image.
**Validates: Requirements 1.3, 1.4**

### Property 2: Late results never win
*For any* sequence of events, a `JobDone` or `JobFailed` whose id is not the current job leaves the
state unchanged.
**Validates: Requirements 2.3, 2.5**

### Property 3: The page is never in an undefined state
*For any* sequence of events from `empty`, every reduction yields one of the four states; `error`
always has a message and a next step; `live` always has a photo and a backend.
**Validates: Requirements 6.5**

### Property 4: Product controls follow the flags
*For any* subset of disabled effects, `controlsFor(flags)` lists exactly the enabled ones, and
`Reset` gives `DEFAULT_SETTINGS`.
**Validates: Requirements 4.5, 4.7**

### Property 5: Drawer iterates are the reference decode
*For any* synthetic grey or colour encoding, start image and n ≤ 16, `iterateGrey`/`iterateColour`
return n + 1 iterates, iterate 0 is the start, and iterate k equals `decodeReal` (per plane, then
`planesToRgba`) after k iterations.
**Validates: Requirements 5.2, 5.6**

### Property 6: Yielding does not change the encoding
*For any* small synthetic image, the GPU host phase with `yieldEvery` set produces the same
transforms as without it (tested on the host functions with a fake device and on the GPU in
`/selftest`).
**Validates: Requirements 2.2**

### Property 7: Kaleidoscope amount spreads monotonically
*For any* encoding, symmetry e and α₁ ≤ α₂ in [0, 1], the set of blocks `composeIsos` switches at α₁ is
a subset of the set at α₂, its size is floor(α · N), α = 0 gives the encoded isos and α = 1 gives
`compose(e, iso)` for all; omitting α equals α = 1.
**Validates: Requirements 4b.1, 4b.2**

### Property 8: Animation stays inside the user's values and is periodic
*For any* user settings, animation spec and t, `animateSettings` is valid, each animated value equals
v · (1 − cos(2π f t + φ)) / 2 and lies in [0, v], non-animated values are unchanged, and the result at
t and t + 1/f is the same.
**Validates: Requirements 4b.3, 4b.4, 4b.6**

### Property 9: Animation needs frames only when something moves
*For any* settings, animation spec and reduced-motion flag, `needsAnimation` is true exactly when
reduced motion is off and shimmer is on or an effect is animated.
**Validates: Requirements 4b.5, 4b.7**

## Testing strategy

- Node: properties 1 to 6, the token-contrast test, reducer example tests (each arrow of the state
  diagram), the worker message protocol with a fake worker.
- Browser (Playwright, `src/app/product.spec.ts`): the flows of R9.1 and R9.2, axe in three states,
  a non-square photo, Download produces a PNG of the canvas size.
- Measurements (R9.3) through a small dev hook (`window.__product` timings) driven by a throwaway
  script.

## Open questions (defaults chosen; the author decides)

- **Q1. Which effects ship. Decided by the author (2026-11-26): abstraction is cut**;
  `PRODUCT_EFFECTS.abstraction = false`, so the dream slider runs from 0 (the photo) to 1 (full
  dream) via `dreamRange`. Detail negative, kaleidoscope and shimmer stay. Open: the author's
  request that every effect can be interpolated (see Q6).
- **Q6. Interpolating every effect. Decided by the author (2026-11-26):** animation over time for
  every effect (dream, negative, kaleidoscope; shimmer already is), and kaleidoscope moves between
  its states by switching blocks one by one (option A, no shader change). Design D11.
- Q2 to Q5: the author accepted the defaults (2026-11-26).
- **Q2. Chroma switches.** Default: decision 0011's (kaleidoscope on chroma, others off), not shown.
- **Q3. Encoder.** Default: adaptive quadtree with yielding. Alternative: fixed 8×8 (faster, blockier).
  Decided by the task 10 measurement if adaptive at 512 is too slow.
- **Q4. Samples.** Default: `colour/dresden-zwinger`, `colour/documerica-rowan`,
  `colour/apollo8-earthrise` and the grey `migrant-mother`.
- **Q5. Size limit.** 512 on the GPU path (measured frame times hold 60 Hz on the reference GPU in
  colour). Larger would need new measurements.
