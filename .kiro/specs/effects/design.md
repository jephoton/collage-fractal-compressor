# Design: effects (M6)

Seed: `docs/kiro/spec-seeds.md` §6. Requirements: `requirements.md` (cited as R*n.m*).
Brief: `docs/briefs/fractal-webgpu.md` (§5.1 contraction, §6.4 decoder). Product
direction: `docs/decisions/0005-living-photo-pivot.md`, `.kiro/steering/product.md`.
GPU rules: `.kiro/steering/gpu.md`. Builds on `gpu-decoder` (`GpuDecoder`,
`updateSO`, warm start) and `adaptive-blocks` (quadtree encodings). The language is
TypeScript (strict, ES modules), as in the repository.

## Overview

Five effects and a deep zoom, all driven by data the existing decoder already reads:

| Effect | What changes | Where it is applied |
|---|---|---|
| Dream, abstraction | s and o per block | `updateSO` (one `writeBuffer`) |
| Detail negative | s and o per block | `updateSO` |
| Shimmer | s and o per block, over time | `updateSO` each frame |
| Kaleidoscope | iso word per block | `updateTransforms` (one `writeBuffer` of the transform buffer) |
| Infinite zoom | nothing in the codec; a new read-only pass | `ladder.wgsl` |

None of this needs a change to `decode.wgsl` or `decoder.ts` (author-owned). The
shader reads the isometry from the transform buffer and s and o from the s/o buffer,
so the host can change both without touching the shader.

Two ideas carry the design:

1. **Mean-preserving contrast maps (D4).** Every effect except kaleidoscope is a
   function s → s′ plus an offset correction o′ = o + (s − s′)·μ that keeps the
   block's mean brightness. One helper, `retargetOffset`, serves all of them and one
   property proves the preservation.
2. **The scale ladder (D1).** A memory-bounded, window-only decode for any zoom. The
   Base_Image at zoom 1 is decoded with the author's shader as today. The image at
   scale 2k is then defined as one application of the block maps to the pixel-repeated
   image at scale k. Because the 2 × 2 average of a pixel-repeated image is the coarse
   pixel itself, one fine pixel needs exactly one coarse pixel. A pixel at scale 2^L is
   therefore a chain of L affine steps ending in one Base_Image read, with cost
   proportional to L, not to the canvas. This is the same chain the old provenance
   idea drew as arrows.

## Architecture

```mermaid
flowchart LR
  subgraph core["src/core (pure, tested in Node)"]
    EF[effects.ts<br/>contrastScale negativeScale<br/>retargetOffset domainMeans<br/>composeSO composeIsos flags]
    SH[shimmer.ts<br/>phase scale clock]
    IS[isometry.ts<br/>+ compose inverse]
    VW[viewport.ts<br/>View zoomAt panBy<br/>scaleLevelFor viewSampleOffset]
    LD[ladder.ts<br/>ladderStep ladderPixel<br/>ladderView rangeCellMap]
    PC[pacer.ts<br/>chooseIterations FrameScheduler]
    IN[inspect.ts optional]
  end
  subgraph gpu["src/gpu (browser)"]
    LL[ladderlayout.ts<br/>cell map params limits]
    LV[ladder.ts LadderView]
    PR[present.ts Present]
    LI[liveviewer.ts LiveViewer]
    GD[decoder.ts GpuDecoder<br/>+ updateTransforms<br/>+ buffer accessors]
    SD[(decode.wgsl<br/>author-owned, unchanged)]
    SL[(ladder.wgsl, present.wgsl<br/>agent-owned)]
  end
  subgraph app["src/app"]
    V[viewer.html / viewer.ts<br/>dev page]
  end
  EF --> LI
  SH --> EF
  IS --> EF
  VW --> LI
  PC --> LI
  LD -. oracle .-> LV
  LL --> LV
  GD --> LV
  GD --> SD
  LV --> SL
  PR --> SL
  LI --> GD
  LI --> LV
  LI --> PR
  V --> LI
  studies[studies/filtercheck.ts] --> EF
  studies --> LD
```

### Data flow of one frame

```mermaid
sequenceDiagram
  participant UI as Dev_Viewer
  participant S as FrameScheduler
  participant L as LiveViewer
  participant E as Effect_Mapper (core)
  participant D as GpuDecoder (decode.wgsl)
  participant V as LadderView (ladder.wgsl)
  participant P as Present (present.wgsl)
  UI->>S: input(settings, view)
  S->>L: frame tick (at most one update)
  L->>E: composeSO(ts, means, settings, t)
  L->>D: updateSO(so) [updateTransforms(isos) if kaleidoscope changed]
  L->>D: step(m)  (warm start; m from Pacer)
  L->>V: ladder pass (view, level L) reads D.currentImage
  V->>P: output buffer
  P->>UI: canvas
  Note over L: onSubmittedWorkDone gives frame ms to the Pacer
```

## Design decisions

### D1. Zoom beyond memory is a scale ladder, not a viewport decode of the fixed point

Problem. The seed asks for "decode only the visible region at the needed scale". The
fixed point at scale K is not local: a range block reads a domain anywhere in the
photo, so the dependency set of a visible region reaches the whole canvas after
about log₄(canvas/visible) iterations. The full canvas at 16× does not fit default
limits (`gpu-decoder` D11). Any exact viewport decode therefore needs the full
canvas, or a recursion with four reads per level (cost 4^J).

Options.

| Option | Exact fixed point | Memory | Per-pixel cost | Shader change |
|---|---|---|---|---|
| A. Full canvas at zoom k, crop | yes | 4·W·H·k² bytes ×3 buffers; 8× is the limit | n/a | none |
| B. Recursive gather from a coarse seed, J levels | approximate | none | 4^J | new shader |
| **C. Scale ladder from the Base_Image** | no (defined, measured) | one output buffer | L reads | new shader |
| D. Viewport offset inside `decode.wgsl` | approximate | window | iterations × window | **author-owned change** |

Choice: **C**. Definition: let M_k be the image at scale k. Define M_2k := W_2k(enlarge₂(M_k)),
one application of every block map at scale 2k to the pixel-repeated M_k. Because
the 2 × 2 box average of a pixel-repeated image returns the coarse pixel, the fine
pixel p in range block R with transform (D, iso, s, o) is

```
M_2k(p) = clamp( s · M_k( dx·k + sx , dy·k + sy ) + o )
(sx, sy) = isoSourceCoord(iso, lx, ly, n),  n = size·2k,  (lx, ly) = p − (rx·2k, ry·2k)
```

so one fine pixel reads one coarse pixel. Chaining L steps from the Base_Image gives
a pixel at scale Zb·2^L from one Base_Image read. Each octave of zoom adds one octave
of detail built from the photo's own rules, which is the "infinite zoom" the product
describes, bounded by ZOOM_MAX = 1024 (L ≤ 10) so coordinates stay far inside u32.

Why it is acceptable. The ladder is a **definition**, not the converged fixed point
at scale K. It differs from the iterated decode of `decode()` at zoom k. The
difference is measured in task 15 against the full decode where that fits (K = 2, 4,
8) and against the original photo, and reported beside bicubic (R12 is about time;
the quality finding is recorded in `docs/current-state.md` and decision 0009). If the
author prefers the iterated decode at low zoom, the viewer can show it for K ≤ 8
without any new code, because GPU_Decoder already supports it; the ladder is used
above that. Default: ladder for every zoom above 1 (Q1), so the picture does not jump
between two definitions as the user zooms.

The author's `decode.wgsl` stays the engine of the Base_Image and of the "how it
works" scrubber.

Consequences. The ladder reads the same transform, s/o and image buffers as the
decoder, so every effect (s/o and isometry rewrites) reaches the zoomed view with no
ladder-specific code (R10.5). The ladder requires block origins and sizes that are
multiples of 4 so a 4 × 4 cell map locates the block (true for fixed 8 × 8 and for the
quadtree 16, 8, 4).

### D2. Kaleidoscope is an isometry-word rewrite, not a shader change

`decode.wgsl` applies the isometry per transform from word 5 of the 24-byte transform
record (`switch (tr.iso)`). Composing an extra isometry e onto every block is
therefore `iso′ = compose(e, iso)` computed on the host and written into the transform
buffer with one `writeBuffer`. The range map, s/o buffer and images are untouched. A
new `GpuDecoder.updateTransforms(ts)` writes only the transform buffer after checking
that every field other than `iso` is unchanged (so the range map stays valid). At
about 15 000 transforms the write is 360 KB. The change is in `decoder.ts` (agent-owned
host file), not in the shader.

Composition order. `compose(a, b)` means "apply b, then a" (R5.1). The default is
iso′ = compose(e, iso): the block is produced as before, then flipped in place by e.
The alternative compose(iso, e) changes which part of the domain is read. Q3 asks the
author to choose by eye; both are one-line changes and the property test covers
either.

### D3. Why `sign(0) = 0` and where μ comes from

Blocks with s = 0 are flat in the original encoding (flat domains). The seed formula
uses sign(s), so a flat block stays flat under dream. That keeps sky and walls calm
and avoids amplifying quantisation noise. μ (the domain mean used by
`retargetOffset`) is the mean of the **source photo** over the block's domain,
computed once per encoding (`domainMeans`). The decoded image has the same domain
mean up to the encoding error; using the photo avoids a dependency on the decode
state and matches the throwaway in `selftest-live.ts` that the gpu-decoder smoke
check used. Q5 records the alternative (mean of the decoded Base_Image).

### D4. One mean-preserving pattern for every contrast effect

For any new contrast s′ the block's mean stays the same if o′ = o + (s − s′)·μ, since
s′μ + o′ = sμ + o. `retargetOffset` is that formula; dream, abstraction, negative and
shimmer each define only s′:

| Effect | s′ | Range |
|---|---|---|
| Dream (λ ≥ 0) | sign(s)(\|s\| + λ(sMax − \|s\|)) | λ ∈ [0, 1] |
| Abstraction (λ < 0) | s(1 + λ) | λ ∈ [−1, 0) |
| Negative | s(1 − 2t) | t ∈ [0, 1] |
| Shimmer | clamp(s(1 + a sin(φ + 2π hz t)), ±sMax) | a ∈ [0, 1] |

Composition order is dream/abstraction, negative, shimmer. Each step preserves the
mean, each keeps \|s\| ≤ sMax (dream by construction, the others multiply by a factor
of magnitude at most 1 or clamp), so the composition stays a contraction. Abstraction
and negative are the KIV effects: disabling one is setting its flag false (D9).

### D5. Shimmer: amplitude, frequency cap and phases

The seed notes that ±10 % was invisible. Default amplitude is 0.5 (Q4), judged on the
GPU in task 15. Frequency is capped at 1 Hz (R6.3) so a block's contrast reverses at
most twice per second, below the three-flashes-per-second threshold of WCAG 2.3.1.
Phases come from an integer hash of the transform index and a seed, so the pattern is
the same on every device and every run. The clock is explicit state advanced by
`advanceClock`, so tests and the reduced-motion rule do not depend on wall time.

### D6. Reduced motion is enforced in the clock, not in the page

`advanceClock` returns the same state when `reducedMotion` is true and no user step
is given (R7.2). `needsAnimation` tells the viewer whether to request animation frames
at all. A page that forgets the rule still cannot animate, because time does not move.

### D7. Real-time budget: coalesce, adapt iterations, settle

`gpu-decoder` task 9 measured `step(8)` at 6.2 to 6.6 ms and input-to-draw at 15.0
to 15.5 ms with a full readback and `putImageData`. The viewer draws from the GPU
buffer, so the readback goes away. Three small pure pieces keep the frame in budget:

- `FrameScheduler`: input events set a dirty flag; a frame tick performs at most one
  update with the latest values, then SETTLE_FRAMES (8) more steps so the warm start
  converges after the slider stops.
- `chooseIterations`: m = clamp(⌊half-budget / measured ms per iteration⌋, mMin, mMax)
  with mMax = 8, mMin = 1. Half the frame goes to decode; the rest is the ladder,
  present and the browser.
- The target is a median at most 16.7 ms (R12.4). It is a measurement with a stated
  remedy, as R13.3 of `gpu-decoder` was; the spec does not claim a number it has not
  measured.

### D8. Present draws from the buffer with a render pipeline

Storage textures on the canvas texture are not portable (`bgra8unorm` is the preferred
canvas format and is not always storage-capable). A fullscreen-triangle render
pipeline whose fragment shader reads a read-only storage buffer works on default
limits and needs no format feature. Grey is written to all three channels (colour is
M6b). The ladder writes its output to one `f32` buffer of out_w × out_h that Present
reads 1:1, so Present never rescales; all zoom handling is in the ladder pass.

### D9. Effects are cheap to disable

`EFFECTS_ENABLED` is a plain record. `composeSO` and `composeIsos` read it through an
`enabled` argument defaulting to that record, treating a disabled effect as neutral
(R4.2). `controlsFor(enabled)` is the only source the Dev_Viewer uses to build
controls, so product-ui consumes the same function. Disabling is one edit and one
test run.

### D10. Integer-only view sampling

The ladder pass maps a screen pixel i to a K-scale pixel with integers:
`x_K = ox + floor((2i + 1)·K·32 / z64)` where z64 = round(z·64). This is the centre of
screen pixel i expressed at scale K (K/z photo-scale pixels per screen pixel, centre
at half a step). Integer arithmetic gives bit-identical CPU and GPU sampling (no
f32 rounding in an index), which keeps the oracle comparison about values and not
about which pixel was sampled. The largest intermediate is (2·4095 + 1)·4096·32 =
1.07·10⁹ < 2³². The origin (ox, oy) is computed on the host.

### D11. Ladder shader shape

One invocation per output pixel, workgroup 8 × 8 (as `decode.wgsl`, `downsample.wgsl`).
No workgroup memory and no barrier: each invocation reads buffers and writes one
element. Levels are handled with a private fixed array of `LEVEL_MAX` = 10 (s, o)
pairs: walk down from level L to 1, store the pair of the block found at each level
and the coordinates of the coarse pixel, read the base value, then fold up with
`v = clamp(s·v + o, 0, 255)` per level (the clamp is non-linear, so levels cannot be
pre-composed). The isometry `switch` is written again in this agent-owned shader and
checked against `isoSourceCoord` by the oracle (all 8 isometries appear in the test
encodings, as in `synthetic.test.ts`).

### D12. Cell map: 4 × 4 cells, one u32 each

Blocks are 4, 8 or 16 aligned to their size, so the index of the block covering pixel
(x, y) at scale K is `cellMap[(y/(4K))·cellsPerRow + x/(4K)]`. At 512 × 512 the map is
128 × 128 u32 = 64 KB. It is built once per encoding (`rangeCellMap`, tested to name a
transform whose range rectangle contains the cell) and never changes with effects,
since effects do not change geometry.

### D13. Overlap and colour are out of scope for the ladder

The four overlapped grids each have their own fixed point and shift; blending a
ladder per grid needs per-level weights and a shifted lookup. Overlap gave +0.06 to
0.28 dB for 3 to 7 s of encode (decision 0008), so the live viewer uses the
single-grid adaptive encoding (Q8). `OverlapDecoder.updateSO` still works with
`composeSO` per grid if the product wants overlap at zoom 1. Colour is M6b; Present
and the ladder are greyscale.

### D14. Filter study design

The throwaway of decision 0005 is rebuilt as `studies/filtercheck.ts`, with pure fit
helpers in `studies/filters.ts` (tested). Competitors fitted to the effect output
(target T) from the untouched baseline P:

- **Tone curve plus kernel.** Bin P into 32 grey ranges; the curve value per bin is the
  mean of T over the bin (linear interpolation between bin centres); then the 7 × 7
  kernel k that minimises ‖k ⊛ curve(P) − T‖² by least squares (49 unknowns, normal
  equations, edge-replicated borders).
- **Per-leaf affine fit.** For each leaf (or each cell of a fixed 8 × 8 grid shifted
  by (4, 4)) least squares a, b minimising Σ(a·P + b − T)².

Reported: PSNR(T, P) as the baseline, PSNR(T, competitor) and the gain. The claim rule
(R13.6) turns the numbers into a decision; the thresholds (3 dB, 30 dB) are the
default of Q7. With adaptive blocks the "aligned" fit follows the leaves; the shifted
fit is a fixed grid so it is comparable across photos. The optional `--overlap` flag
runs both checks on the overlapped decode (minutes on the CPU, so it is off by
default).

## Components and Interfaces

### `src/core/effects.ts`

```ts
export type EffectId = "dream" | "abstraction" | "negative" | "kaleidoscope" | "shimmer";
export const EFFECT_IDS: readonly EffectId[];
export type EffectFlags = Readonly<Record<EffectId, boolean>>;
export const EFFECTS_ENABLED: EffectFlags;            // all true

export interface ShimmerSettings { readonly on: boolean; readonly amplitude: number; readonly hz: number; readonly seed: number }
export interface EffectSettings {
  readonly lambda: number;        // [-1, 1]: > 0 dream, < 0 abstraction
  readonly negative: number;      // t in [0, 1]
  readonly kaleidoscope: Isometry; // extra isometry, 0 = off
  readonly shimmer: ShimmerSettings;
}
export const DEFAULT_SETTINGS: EffectSettings;         // 0, 0, 0, off (0.5, 0.5 Hz, seed 1)

export function contrastScale(s: number, lambda: number, sMax: number): number;
export function negativeScale(s: number, t: number): number;
export function retargetOffset(o: number, s: number, s2: number, mu: number): number;
export function domainMeans(ts: readonly RealTransform[], source: Plane): Float32Array;
export function composeSO(ts: readonly RealTransform[], means: Float32Array, settings: EffectSettings,
                          timeSec: number, sMax: number, enabled?: EffectFlags): Float32Array;
export function composeIsos(ts: readonly RealTransform[], settings: EffectSettings, enabled?: EffectFlags): Uint8Array;
export function dreamRange(enabled?: EffectFlags): readonly [number, number];
export interface ControlSpec { readonly id: EffectId; readonly label: string; readonly min: number; readonly max: number; readonly step: number; readonly default: number }
export function controlsFor(enabled?: EffectFlags): readonly ControlSpec[];
```

`composeIsos` returns the iso words only; the host writes them into the transform
buffer through `packTransforms` of the geometry with the new isos.

### `src/core/isometry.ts` (additions)

```ts
export function compose(a: Isometry, b: Isometry): Isometry;   // apply b, then a
export function inverse(a: Isometry): Isometry;                // rot90 <-> rot270, others self-inverse
```

Implemented by composing `forwardMap` for n = 2 and matching against the 8 maps
(the group is determined by its action on a 2 × 2 block with distinct entries; a
lookup table is built once and verified against the index maps for n up to 16 in the
property test).

### `src/core/shimmer.ts`

```ts
export const SHIMMER_MAX_HZ = 1;
export function blockPhase(index: number, seed: number): number;               // [0, 2π)
export function shimmerScale(index: number, timeSec: number, amplitude: number, hz: number, seed: number): number;
export interface ClockState { readonly timeSec: number }
export interface ClockInput { readonly reducedMotion: boolean; readonly userStepSec?: number }
export function advanceClock(state: ClockState, dtMs: number, input: ClockInput): ClockState;
export function needsAnimation(settings: EffectSettings, reducedMotion: boolean): boolean;
```

### `src/core/viewport.ts`

```ts
export const BASE_ZOOM = 1, LEVEL_MAX = 10, ZOOM_MAX = BASE_ZOOM * 2 ** LEVEL_MAX, MAX_VIEW = 4096;
export interface View { readonly zoom: number; readonly cx: number; readonly cy: number }
export function clampView(view: View, width: number, height: number, outW: number, outH: number): View;
export function zoomAt(view: View, factor: number, anchor: {x: number; y: number},
                       width: number, height: number, outW: number, outH: number): View;
export function panBy(view: View, dxScreen: number, dyScreen: number,
                      width: number, height: number, outW: number, outH: number): View;
export function scaleLevelFor(z: number): number;                // L
export function toZ64(z: number): number;                        // round(z * 64)
export function viewSampleOffset(i: number, K: number, z64: number): number;
export function viewOrigin(view: View, K: number, outW: number, outH: number): { ox: number; oy: number };
```

The visible rectangle is outW/z by outH/z photo pixels centred on (cx, cy). The
centre is clamped so the rectangle lies inside the photo.

### `src/core/ladder.ts`

```ts
export function rangeCellMap(width: number, height: number, ts: readonly RealTransform[]): Uint32Array;
export function ladderStep(coarse: Plane, ts: readonly RealTransform[], width: number, height: number): Plane; // scale k -> 2k
export function ladderPixel(base: Plane, ts: readonly RealTransform[], cellMap: Uint32Array,
                            width: number, height: number, L: number, x: number, y: number): number;
export interface LadderViewParams { readonly L: number; readonly ox: number; readonly oy: number; readonly outW: number; readonly outH: number; readonly z64: number }
export function ladderView(base: Plane, ts: readonly RealTransform[], width: number, height: number, p: LadderViewParams): Plane;
```

`ladderPixel` is the pointwise spec (walk down, fold up, `Math.fround` and clamp per
level). `ladderStep` is the full-canvas spec used only in tests at small sizes.

### `src/core/pacer.ts`

```ts
export const FRAME_BUDGET_MS = 1000 / 60, SETTLE_FRAMES = 8, M_MAX = 8, M_MIN = 1;
export function chooseIterations(o: { lastStepMs: number; lastIterations: number; budgetMs: number; mMin: number; mMax: number }): number;
export interface SchedulerState { readonly dirty: boolean; readonly settleLeft: number }
export function schedulerNext(state: SchedulerState, event: "input" | "tick"): { state: SchedulerState; doWork: boolean };
```

`schedulerNext` is a pure transition function; `LiveViewer` owns the state and the
`requestAnimationFrame` loop.

### `src/gpu` additions

```ts
// ladderlayout.ts (pure)
export const LADDER_WG = 8, LADDER_PARAMS_BYTES = 48;
export interface LadderParams { width: number; height: number; level: number; ox: number; oy: number; outW: number; outH: number; z64: number; cellsPerRow: number; baseW: number }
export function buildCellMap(width: number, height: number, ts: readonly RealTransform[]): Uint32Array;
export function packLadderParams(p: LadderParams): Uint32Array;
export function unpackLadderParams(w: Uint32Array): LadderParams;
export function requiredLadderLimits(width: number, height: number, count: number, outW: number, outH: number): Record<string, number>;
export function ladderDispatch(outW: number, outH: number): { x: number; y: number };

// ladder.ts
export class LadderView {
  static create(gpu: GpuSuccess, decoder: GpuDecoder, ts: readonly RealTransform[]): Promise<CreateLadderResult>;
  run(pass: GPUCommandEncoder, p: LadderViewParams): void;     // records one dispatch reading decoder.currentImage
  get output(): GPUBuffer;                                      // f32, outW*outH
  resize(outW: number, outH: number): Promise<ScopedResult<void>>;
  readback(): Promise<ScopedResult<Plane>>;                     // tests and the checksum only
  destroy(): void;
}

// present.ts
export class Present { static create(gpu, canvasContext, format): ...; draw(enc, buffer, outW, outH): void; }

// liveviewer.ts
export class LiveViewer {
  static create(gpu, init: { encoding: Encoding; photo: Plane; canvas: HTMLCanvasElement; effects?: EffectFlags }): Promise<...>;
  setSettings(s: EffectSettings): void; setView(v: View): void; setReducedMotion(r: boolean): void; stepClock(sec: number): void;
  frame(nowMs: number): Promise<FrameReport>;      // composes, writes, steps, ladders, presents
  destroy(): void;
}
```

`decoder.ts` gains `updateTransforms(ts)`, and read-only accessors
`transformBuffer` and `soBuffer` (like `currentImage`). `decode.wgsl` is unchanged.

### Shaders (agent-owned)

`ladder.wgsl` bindings (group 0): 0 uniform `LadderParams`; 1 `cellMap` read-only
storage `array<u32>`; 2 `transforms` read-only storage (same 24-byte record as
`decode.wgsl`); 3 `so` read-only storage `array<vec2<f32>>`; 4 `base` read-only storage
`array<f32>` (the decoder's current image, canvas Zb × size); 5 `out` storage
`array<f32>`. Two bind groups (one per decoder ping-pong buffer).
`present.wgsl`: vertex fullscreen triangle; fragment reads a read-only storage
`array<f32>` and a uniform (outW, outH) and writes `vec4(g, g, g, 1)` with
g = clamp(value, 0, 255)/255.

## Data Models

```ts
// core
EffectSettings, ShimmerSettings, ClockState, View, LadderViewParams, SchedulerState  (above)

// gpu: ladder params, 10 u32 words padded to 48 bytes:
// [width, height, level, ox, oy, outW, outH, z64, cellsPerRow, baseW, pad, pad]

// studies/filters.ts
interface FilterRow { photo: string; effect: string; param: number; baselinePsnr: number;
  toneKernelPsnr: number; leafPsnr: number; shiftedPsnr: number; bestGainDb: number;
  overlapLeafPsnr?: number; overlapShiftedPsnr?: number }   // CSV columns
```

## Algorithms

### `composeSO`

```
for each transform i:
  s0 = clamp(t.s, -sMax, sMax)
  s1 = dream/abstraction ? contrastScale(s0, lambda, sMax) : s0     (if flags allow)
  s2 = negative ? s1 * (1 - 2 negative) : s1
  s3 = shimmer on ? clamp(s2 * shimmerScale(i, time, a, hz, seed), -sMax, sMax) : s2
  o3 = o + (s0 - s3) * mu[i]          // one retarget from the original; equal to the chained retargets
out[2i] = s3, out[2i+1] = o3
```

Chaining `retargetOffset` three times and retargeting once from (s, o) to s3 give the
same o′ because each step adds (s_before − s_after)·μ and the sum telescopes. The
implementation uses the single retarget; a unit test checks both agree. Where the
input s exceeds sMax (should not occur), s0 is the clamped value and the mean is kept
relative to the clamped contrast; the property uses \|s\| ≤ sMax.

### `ladderPixel` (and the WGSL loop)

```
levels = L; coords (x, y) at scale K = Zb·2^L
for l = L down to 1:
  Kl = Zb·2^l
  t  = cellMap[(y / (4·Kl)) · cellsPerRow + (x / (4·Kl))]
  n  = size_t · Kl ;  (lx, ly) = (x − rx_t·Kl, y − ry_t·Kl)
  (sx, sy) = isoSourceCoord(iso_t, lx, ly, n)
  stack[l] = (s_t, o_t)
  (x, y) = (dx_t·(Kl/2) + sx, dy_t·(Kl/2) + sy)        // coarse pixel at scale Kl/2
v = base[y·baseW + x]          // l = 0 scale is Zb
for l = 1..L: v = clamp(stack[l].s · v + stack[l].o, 0, 255)   // f32 in WGSL, fround in core
```

For Zb = 1 the coarse coordinate is dx·(Kl/2) + sx with Kl/2 = 2^(l−1). `LEVEL_MAX`
= 10 bounds the private array.

## Error handling

| Scenario | Condition | Response |
|---|---|---|
| Invalid mapping argument | λ, t, amplitude, sMax out of range or not finite | RangeError naming the argument (R1.5, R2.3) |
| Mean array length mismatch | `means.length !== ts.length` | RangeError (R3.9) |
| Domain leaves source | `domainMeans` | RangeError with the transform index (R3.2) |
| Geometry not multiple of 4 | ladder cell map | RangeError (R9.8) |
| Level out of range | L < 0 or L > LEVEL_MAX | RangeError (R9.8) |
| `updateTransforms` geometry change | any field other than iso differs | RangeError (R5.5) |
| Output size or level beyond limits | `requiredLadderLimits` vs `device.limits` | `GpuFailure` `limit-insufficient` (R10.7) |
| Device lost, validation error | error scopes in `withErrorScopes` | `GpuFailure` with code; viewer shows the message (R11.6) |
| WebGPU unavailable | adapter null | Dev_Viewer shows the message; CPU path ≤ 128 × 128 (R11.6) |
| Frame over budget | measured step time | Pacer lowers m, minimum 1 (R12.2); finding recorded, no error |
| Reduced motion | `matchMedia` | Clock frozen; step button only (R7) |
| Hidden tab | large dt | clock advances at most 100 ms per tick (R7.4) |
| Filter study input missing | photo not found | script exits non-zero naming the file |

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Fast-check tests apply here: the mappings, the view maths, the ladder reference and
the scheduling logic are pure functions with large input spaces. Generators: transforms
from `syntheticEncoding` (mixed sizes 4, 8, 16, sides 16 to 48 px), real s in
[−sMax, sMax] with sMax = `DEFAULT_QUANT.sMax`, μ in [0, 255], settings drawn from the
valid ranges. Prework reflection merged duplicates: the formula criteria (R1.1, R2.1,
R3.3, R6.1, R7.1, R8.5, R9.1, R9.3) are covered by the behavioural properties below.
GPU behaviour, UI and measurements are not properties (see the testing strategy).

### Property 1: Dream and abstraction keep contrast bounded and ordered

*For any* finite s, λ in [−1, 1] and sMax in (0, 1), `contrastScale(s, λ, sMax)` has
\|s′\| ≤ sMax and s′·s ≥ 0; *for any* s with \|s\| ≤ sMax, \|s′\| ≤ \|s\| when λ ≤ 0 and
\|s′\| ≥ \|s\| when λ ≥ 0, \|s′\| is non-decreasing in λ, λ = 0 returns s, λ = −1 returns 0
and λ = 1 returns sign(s)·sMax.

**Validates: Requirements 1.2, 1.3, 1.4**

### Property 2: Detail negative never increases contrast

*For any* finite s and t in [0, 1], `negativeScale(s, t)` has \|s′\| ≤ \|s\|; t = 0 returns
s, t = 0.5 returns 0 and t = 1 returns −s.

**Validates: Requirements 2.2**

### Property 3: Retargeting the offset preserves the block mean

*For any* finite s, s2, o and μ in [0, 255], s2·μ + `retargetOffset`(o, s, s2, μ) equals
s·μ + o within 1e-9 relative tolerance.

**Validates: Requirements 3.4**

### Property 4: Composed s/o are bounded, mean-preserving, neutral at rest and deterministic

*For any* transforms with \|s\| ≤ sMax, means in [0, 255], valid settings and time,
`composeSO` returns 2n finite values with \|s″\| ≤ sMax and s″·μ + o″ equal to s·μ + o
within 1e-3; with neutral settings it returns the input s and o in f32; two calls with
equal arguments return equal arrays.

**Validates: Requirements 3.5, 3.6, 3.7, 6.4**

### Property 5: Composed transforms are still a contraction

*For any* transforms with \|s\| ≤ sMax < 1, valid settings and any two canvases f and g
in [0, 255], one `decodeRealFrom` iteration on the composed transforms satisfies
‖W(f) − W(g)‖∞ ≤ sMax·‖f − g‖∞ + 1e-3.

**Validates: Requirements 3.8**

### Property 6: A disabled effect behaves as its neutral setting

*For any* settings and any subset of disabled effects, `composeSO` and `composeIsos`
return exactly the arrays they return with each disabled effect's setting replaced by
its neutral value.

**Validates: Requirements 4.2**

### Property 7: Isometry composition is a group action that matches the index maps

*For any* a and b in 0 to 7 and n from 1 to 16, `compose(a, b)` is in 0 to 7 and its
`forwardMap` equals the composition of the maps of a and b; `compose` is associative;
`compose(a, inverse(a))` is 0; and `compose(compose(a, e), inverse(e))` equals a.

**Validates: Requirements 5.1, 5.2**

### Property 8: Kaleidoscope isos are valid and e = 0 is the identity

*For any* encoding and e in 0 to 7, `composeIsos` returns isos in 0 to 7 equal to
`compose(e, iso)` per transform; transforms rebuilt with them pass `validateTransforms`
with every field other than `iso` unchanged; e = 0 returns the original isos.

**Validates: Requirements 5.3, 5.4**

### Property 9: Shimmer is bounded, periodic and frequency-capped

*For any* index, time, seed, amplitude and requested hz, `shimmerScale` lies in
[1 − a, 1 + a] with a the amplitude clamped to [0, 1]; equals 1 when a = 0; is periodic
in time with period 1/hz′ (within 1e-9) when hz′ > 0; and the effective frequency hz′ is
at most SHIMMER_MAX_HZ.

**Validates: Requirements 6.1, 6.2, 6.3**

### Property 10: Shimmer off means time does not matter

*For any* transforms, means, settings with shimmer off and any two times, `composeSO`
returns the same array.

**Validates: Requirements 6.5**

### Property 11: The clock honours reduced motion and bounds its step

*For any* clock state and any sequence of dtMs values: with `reducedMotion` true and no
user step the time never changes; with a user step it advances by exactly that step; with
`reducedMotion` false each tick advances by min(dtMs, 100)/1000 seconds.

**Validates: Requirements 7.1, 7.2, 7.3, 7.4**

### Property 12: No animation is requested when none is needed

*For any* settings and any `reducedMotion` flag, `needsAnimation` is false when shimmer
is off or `reducedMotion` is true.

**Validates: Requirements 7.5**

### Property 13: The scale level is the smallest level covering the zoom

*For any* z in [1, ZOOM_MAX], `scaleLevelFor(z)` = L is the smallest L ≥ 0 with
BASE_ZOOM·2^L ≥ z, so K = BASE_ZOOM·2^L satisfies K ≥ z and (L = 0 or K/2 < z).

**Validates: Requirements 8.2**

### Property 14: Zoom keeps the anchor fixed and pan stays inside the photo

*For any* clamped view, photo size, output size, factor and anchor pixel, `zoomAt` returns
a clamped view and, unless it was clamped, keeps the photo point under the anchor fixed
within 1e-6 pixels; *for any* view and offset, `panBy` returns a clamped view, and panning
by (dx, dy) then (−dx, −dy) returns the original centre when neither step was clamped.

**Validates: Requirements 8.1, 8.3, 8.4**

### Property 15: View sample offsets are monotone, bounded and fit in 32 bits

*For any* K in {1, 2, 4, …, 4096}, z64 in [64, 64·ZOOM_MAX] and output size up to 4096,
`viewSampleOffset(i, K, z64)` is non-decreasing in i, at most (2·outW·K·32)/z64, and its
intermediate product is below 2^32.

**Validates: Requirements 8.5, 8.6**

### Property 16: One ladder step equals one real decode iteration on the enlarged image

*For any* synthetic encoding with mixed block sizes, real s and o with \|s\| ≤ sMax and any
coarse Plane at scale k from 1 to 4, `ladderStep` equals
`decodeRealFrom(enlarge(coarse, 2), transforms, 2k, 1)` with maximum absolute difference 0.

**Validates: Requirements 9.1, 9.2**

### Property 17: The pointwise ladder equals the canvas ladder and the view samples it

*For any* synthetic encoding, base Plane, L from 0 to 3 and pixel, `ladderPixel` equals
the same pixel of the canvas from L repeated `ladderStep` calls (difference 0), and
`ladderView` equals that canvas sampled at `viewOrigin + viewSampleOffset`.

**Validates: Requirements 9.3, 9.4**

### Property 18: The ladder stays in range, is the identity at level 0 and contracts in the base

*For any* inputs, every ladder value is in [0, 255] and L = 0 returns the base pixel;
*for any* transforms with \|s\| ≤ sMax < 1 and two base Planes f and g,
\|ladder(f) − ladder(g)\| ≤ sMax^L·‖f − g‖∞ + 1e-3 at every pixel.

**Validates: Requirements 9.5, 9.6**

### Property 19: Cell maps locate blocks and ladder params round-trip

*For any* synthetic encoding, every cell of `buildCellMap` (equal to `rangeCellMap`)
names a transform whose range rectangle contains the cell; *for any* valid ladder params,
`unpackLadderParams(packLadderParams(p))` equals p; *for any* output sizes with w₁ ≤ w₂ and
h₁ ≤ h₂ and counts c₁ ≤ c₂, every entry of `requiredLadderLimits` is non-decreasing.

**Validates: Requirements 9.7, 10.1, 10.2**

### Property 20: The scheduler coalesces input and settles

*For any* sequence of "input" and "tick" events, a tick performs work only if an input
arrived since the previous work tick or settle frames remain; each tick performs at most
one update; after the last input exactly SETTLE_FRAMES further ticks perform work and
later ticks do not.

**Validates: Requirements 12.1, 12.3**

### Property 21: The iteration count adapts to the measured cost

*For any* lastStepMs > 0, lastIterations ≥ 1, budgetMs > 0 and 1 ≤ mMin ≤ mMax,
`chooseIterations` returns an integer in [mMin, mMax], is non-increasing in the measured
time per iteration, and returns mMax when mMax iterations fit in half the budget.

**Validates: Requirements 12.2**

### Property 22: The study's filter fits are correct

*For any* generated image P and per-leaf coefficients (a, b), the per-leaf least-squares
fit of a target built as a·P + b per leaf has error below 1e-6 (PSNR above 100 dB);
*for any* generated kernel and curve, the tone-curve-plus-kernel fit applied to data
generated by them recovers them within 1e-6.

**Validates: Requirements 13.3, 13.5**

### Property 23: The claim rule is monotone in the competitor's strength

*For any* set of per-photo results, raising a competitor's PSNR (and so its gain) never
turns a "filter-reproducible" verdict into "fractal-only", and a verdict of "fractal-only"
requires gain below 3 dB and PSNR below 30 dB on every photo.

**Validates: Requirements 13.6**

### Property 24: Inspection returns the covering block (optional)

*For any* encoding, level L from 0 to 3 and pixel at that scale, `inspectPixel` returns a
range rectangle containing the pixel and a domain rectangle inside the photo.

**Validates: Requirements 14.1, 14.2**

## Testing Strategy

**Dual approach.** Fast-check properties for the pure modules (Properties 1 to 24); unit
tests for error cases, defaults and exact examples; GPU oracle cases and a Playwright
smoke for behaviour that needs a real device; measurements recorded as findings.

**Property test configuration.** Each property is one fast-check test with at least 100
runs (`numRuns: 100`; the ladder and decode-based properties use 25 to 50 runs with images
of 16 to 48 px, as the existing `realdecode` properties do). Each carries a comment
`Feature: effects, Property <n>: <text>`. fast-check is already a dependency; nothing is
reimplemented.

**TDD order.** Every group of tasks writes the failing tests first (derived from the
acceptance criteria above), confirms they fail for the expected reason, then implements.
Where a requirement is a formula, the test is a property, not a few examples.

**Black-box coverage.** Equivalence partitions: λ in dream half, abstraction half and at 0;
t at 0, 0.5, 1; shimmer on and off; reduced motion on and off; view at zoom 1, at a level
boundary (z = 2, 2.0001, 1024), at the photo corner. Boundary values: λ = ±1, 0 and
just inside and outside the range (RangeError); `viewSampleOffset` at i = 0 and i =
outW − 1; L = 0, 1, LEVEL_MAX and LEVEL_MAX + 1 (error). Decision table for
`composeSO` and `composeIsos`: 5 flags × neutral or active setting is covered by
Property 6 over generated subsets, plus one exhaustive test of `controlsFor` over the 32
subsets.

**Mocks and fixtures.** `src/gpu` host classes are tested with the existing fake-device
style (`decoder.test.ts`): they count `writeBuffer` and `submit` calls and check bind
group choice. Fake-device tests show orchestration, not GPU correctness.

**GPU oracle (`pnpm test:gpu`).** `/selftest` gains ladder cases (R10.6): GPU `LadderView`
against `ladderView` for L = 0 to 4, several origins and sizes, dream s/o and composed isos,
within DECODE_TOL (1 grey level). Test images are 64 × 64 crops (L = 4 gives a 1024 px
canvas conceptually but only the sampled view is computed). A decode case with composed
isos compares GPU against `decodeReal` (R5.7). The existing 85 cases stay green.

**Playwright smoke (`viewer.spec.ts`).** Load a sample, move the dream slider, set zoom at
level 3 or higher, assert the displayed-buffer checksum changes after each input, is stable
without input, and no GPU error appears; one test with `prefers-reduced-motion: reduce`
checks that shimmer time does not advance on its own.

**Static checks.** `pnpm shaders:check` includes `ladder.wgsl` and `present.wgsl`; a comment
lint test (like `search-comments.test.ts`) pins the required explanations; a boundary test
scans `src/core` imports.

**Measurements (R12, R13).** Recorded in `docs/current-state.md` with GPU, browser, OS and
image type. They are not pass or fail gates except where a requirement says so, and they
are not generalised beyond what was run.

## Performance considerations

- **Warm decode** at 512 × 512, zoom 1, m = 8: 6.2 to 6.6 ms measured (`gpu-decoder` task 9,
  RDNA 2). With present replacing readback and draw, the input-to-present time is expected
  near the step time plus a few ms; task 15 measures it.
- **Ladder pass:** per output pixel, L iterations of (cell lookup, transform read, s/o read,
  switch) and one image read. For a 1024 × 1024 output at L = 10: about 10 million
  transform/s-o reads, expected well under a millisecond of arithmetic and dominated by
  memory reads; measured in task 15 at L = 0, 5, 10.
- **Memory:** cell map 64 KB, transforms about 360 KB (15 000 leaves), s/o 120 KB, output
  buffer 4 MB for 1024², present uniform. No buffer grows with zoom.
- **Kaleidoscope update:** one 360 KB `writeBuffer`; the warm start then needs a few
  iterations to settle (the fixed point moved), covered by SETTLE_FRAMES.
- **Quality cost of the ladder** is accuracy against the iterated decode, not time; it is a
  finding of task 15, reported beside bicubic.

## Security considerations

Inputs are user photos decoded in the browser. Sizes are validated before any GPU
allocation (`requiredLadderLimits` against `device.limits`); no network, no server, no
eval. The viewer reads files with the browser's file API only. No credentials or personal
data are stored in the documents; paths in documents are repository-relative.

## Dependencies

Existing: `src/core/{encoder,fit,image,isometry,realdecode,quadtree,overlap,synthetic,metrics}`,
`src/gpu/{decoder,decodelayout,device,auto,buffers}`, `src/app/selftest*`. New runtime
dependencies: none. New dev tooling: none (Playwright, fast-check, naga already present).

## Assumptions

- A1. Greyscale only; colour planes reuse the same mappings in M6b (the mean μ is per plane).
- A2. Encodings come from `encodeQuadtree` or `encodeGrey` with sides multiples of 16 and
  block origins and sizes multiples of 4.
- A3. The Base_Image is decoded from the unmodified shader at zoom 1 with m warm iterations
  per frame; its convergence after a parameter jump is the finding of `gpu-decoder` task 9
  (warm vs cold differences at most 0.096 grey levels).
- A4. The reference GPU is the one in `docs/current-state.md`; other GPUs are untested.

## Open questions (defaults chosen; the author may overrule)

- **Q1. Ladder for every zoom above 1.** Default: yes, so the picture is one definition at
  all zooms. Alternative: show the iterated decode for K ≤ 8 and the ladder above. The
  difference between them is measured in task 15; the choice is recorded in decision 0009.
- **Q2. ZOOM_MAX = 1024** (LEVEL_MAX 10). "Infinite" in the product sentence is deep zoom
  with a stated limit; the UI says the maximum.
- **Q3. Kaleidoscope order and default.** iso′ = compose(e, iso), e = 4 (flip H). The other
  order, compose(iso, e), is one line; the author judges by eye on the dev viewer.
- **Q4. Shimmer defaults.** Amplitude 0.5, 0.5 Hz, cap 1 Hz, off by default; judged on the
  GPU in task 15.
- **Q5. Source of μ.** Photo plane, not the decoded Base_Image.
- **Q6. sign(0) = 0.** Flat blocks stay flat under dream.
- **Q7. Claim thresholds.** "Fractal-only" needs best-competitor gain below 3 dB and PSNR
  below 30 dB on every tested photo. These are judgement values from the earlier throwaway
  results (0.3 to 3 dB gains); the author may set others before the numbers are quoted.
- **Q8. Overlap and effects.** The live viewer uses the single-grid adaptive encoding; the
  ladder does not blend four grids (D13). Overlap stays available at zoom 1 through
  `OverlapDecoder.updateSO`, not wired into the dev viewer.
- **Q9. Frame budget** 16.7 ms (60 Hz), m between 1 and 8, half the budget for decode.
- **Q10. Author-owned files.** Nothing in this spec needs `decode.wgsl` or `decoder.ts`
  (core) changed. If the author later wants viewport decode inside `decode.wgsl` (option D
  of D1) the author would add an origin offset and a canvas-size parameter to
  `DecodeParams` and subtract the origin when indexing `rangeMap`, `prev` and `next`; this
  spec does not require it and does not do it.
- **Q11. Dev viewer location.** `/viewer`, a Vite page registered like `selftest.html`.
- **Q12. Present format.** Render pipeline on the canvas's preferred format; grey written
  to three channels.
