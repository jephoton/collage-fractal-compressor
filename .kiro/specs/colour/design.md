# Design: colour (M6b)

Seed: [decision 0007](../../../docs/decisions/0007-colour-milestone.md). Requirements:
`requirements.md` (cited as R*n.m*). Builds on the `effects` design (D*n* there are cited as
"effects D*n*"). Brief sections §4 to §6 still apply; this document does not restate them.

TypeScript (strict, ES modules), raw WebGPU and WGSL, as in the repository.

## Overview

The grey pipeline already does everything colour needs, one plane at a time:

```
photo (RGBA) --rgbaToPlanes--> Y (W x H), Cb (W/2 x H/2), Cr (W/2 x H/2)
each plane --encodeAuto--> one-channel Encoding   (ColourEncoding = three of them)
each plane --GpuDecoder (decode.wgsl, unchanged)--> base image at zoom 1
each plane --LadderView--> f32 window of the view (chroma with shift = 1)
three windows --Present (colour mode)--> canvas RGB
```

What is new: whole-image colour helpers and the size rule (core); a three-plane encode wrapper;
a `shift` word for the ladder so a half-size chroma plane is read at the luma window position;
a colour fragment entry point in `present.wgsl`; `LiveViewer` holding three rigs; per-effect
chroma switches; the viewer's colour loading and CPU colour path; colour test images.

What is deliberately NOT new: the decoder shader, the decoder host class, the encoder, the
effect mappings, the pacer and the scheduler. They are reused per plane.

Findings from reading the code (not assumptions):

- `Encoding` has `channels: 1 | 3` but one `width` and `height`, and every encoder hardcodes
  `channels: 1`. `core/decoder.ts` (author-owned) reads only channel 0. A 4:2:0 encoding cannot
  be described by one `Encoding` without changing that type (D1).
- `toRealTransforms(encoding, channel)` and `soFromCodes(encoding, channel)` are channel-aware
  but every caller passes 0.
- `src/core/image.ts` has `downsample2x`, `rgbToYCbCr` and `yCbCrToRgb` per pixel. There is no
  whole-image conversion, no chroma upsample and no colour image type.
- `quadtree.ts` requires width and height to be multiples of `maxRange` (16). A half-size
  chroma plane therefore needs luma sizes that are multiples of 32 (R1.3).
- All 24 `test-images/*.png` are greyscale (PNG colour type 0); `SOURCES.md` shows several
  originals are colour (photochrom prints, NASA images, Documerica).
- `ladderlayout.ts` reserves two padding words in the 48-byte uniform; `present.wgsl` has two
  padding words as well. Neither needs a layout size change.
- `present.ts` creates one bind group per draw; a colour draw does the same.

## Architecture

```mermaid
graph TD
  subgraph core [src/core, pure]
    colour[colour.ts: planes, size rule, isGreyscale, chromaSettings, colourWindow]
    image[image.ts: downsample2x, rgb<->ycbcr]
    ladder[ladder.ts: shift 0|1]
    effects[effects.ts: unchanged, per plane]
  end
  subgraph gpu [src/gpu]
    cenc[colourencoder.ts: encodeColour = 3x encodeAuto]
    live[liveviewer.ts: 1 or 3 PlaneRigs]
    lview[ladder.ts + ladder.wgsl: shift word]
    pres[present.ts + present.wgsl: fs_colour]
    dec[decoder.ts + decode.wgsl: unchanged]
  end
  subgraph app [src/app]
    viewer[viewer.ts: RGBA load, colour CPU path, chroma switches]
    selftest[selftest-colour.ts]
  end
  colour --> image
  colour --> ladder
  cenc --> colour
  live --> colour
  live --> dec
  live --> lview
  live --> pres
  viewer --> live
  viewer --> cenc
  selftest --> live
```

### Data flow of one colour frame

```mermaid
sequenceDiagram
  participant V as Viewer page
  participant L as LiveViewer
  participant E as effects (core)
  participant D as GpuDecoder x3
  participant R as LadderView x3
  participant P as Present
  V->>L: setSettings / setView / setChromaSwitches
  V->>L: frame(now)
  L->>E: composeSO per plane that needs it (chromaSettings)
  L->>D: updateSO (changed planes), updateTransforms (kaleidoscope change)
  L->>D: step(m) on Y, Cb, Cr (sum of ms goes to the Pacer)
  L->>R: run ladder pass per plane, same level, shift 0 / 1 / 1
  L->>P: drawColour(Y, Cb, Cr windows)
  P-->>V: canvas RGB
```

## Design decisions

### D1. A Colour_Encoding is three one-channel Encodings

Options.

| Option | Change to existing types | Reuse | Risk |
|---|---|---|---|
| A. `Encoding` with `channels: 3` and per-plane sizes | `Encoding` gains `planeSizes`; encoders, oracle, `toRealTransforms`, selftests touched | low | touches author-adjacent `core/decoder.ts` readers |
| **B. `ColourEncoding { y, cb, cr }`, each a one-channel `Encoding`** | none | all of `encodeAuto`, `createGpuDecoder`, `toRealTransforms(enc, 0)`, oracles | the unused `channels: 3` variant stays unused |
| C. Interleave planes into one big image | none | none | wrong: chroma blocks would search luma domains |

Choice: **B**. Each plane's domain pool is its own plane, which is what 4:2:0 coding means (a
chroma block is a shrunk copy of somewhere else in the chroma plane). `Encoding.channels: 3`
stays in the type and is not produced.

### D2. Plane sizes and the multiple-of-32 rule

Chroma is `downsample2x` of the full-size conversion, so luma sizes must be even; the
quadtree needs plane sizes that are multiples of 16 (`maxRange`) and at least 32 (a 16 block
needs a 32 domain). Both hold when W and H are multiples of 32 and at least 64 (the first
draft said "at least 32"; the colour study's plumbing test found the 16 × 16 chroma case). `checkColourSize` states this once; the viewer's `size`
parameter for colour images is validated with it (grey images keep the multiple-of-8 rule).
The test sizes used here (64, 128, 256, 512) all pass.

### D3. Chroma is read at the luma window position by a ladder shift

The luma window of an output pixel i samples the level-L canvas at `c = ox + floor((2i+1)·K·32 / z64)`
(effects D10). The chroma canvas at the same level is half as wide, and the chroma pixel that
covers luma pixel c is `floor(c / 2)`. Options.

| Option | Chroma coordinate | Problem |
|---|---|---|
| A. Chroma window with `ox/2`, `z64·2` | `floor(ox/2) + floor(off/2)` | differs from `floor((ox+off)/2)` by 1 when both are odd: at level 0, zoom 1 the chroma pairs misalign on alternate pixels |
| **B. A `shift` word: coordinate `(ox + off) >> shift`** | exactly `floor(c/2)` | one new uniform word and one extra shift in the shader and the core reference |
| C. Upsample chroma to full size on the GPU first | n/a | one more pass and buffer per plane |

Choice: **B**. `shift` reuses `pad0` of the ladder uniform, so the uniform stays 48 bytes.
Core `ladderView` and `ladderPixel` get the same optional field (default 0). Pixel repetition
is what the decoder does for chroma at level 0 anyway; bilinear chroma upsampling is possible
later in `present.wgsl` and is out of scope (Q2).

### D4. One present module, two fragment entry points

`present.wgsl` keeps `fs` (grey, bindings 0 and 1) and gains `fs_colour` (bindings 0 to 3:
params, Y, Cb, Cr; mode is implied by the entry point). `present.ts` creates a second render
pipeline and bind group layout for colour. The grey pipeline layout is unchanged, so the existing
`present.test.ts` stays valid, and a layout only lists the bindings its entry point uses.

Conversion in the shader (BT.601 full range, the inverse of `image.ts`):

```
r = y + 1.402 * (cr - 128)
g = y - 0.344136 * (cb - 128) - 0.714136 * (cr - 128)
b = y + 1.772 * (cb - 128)
out = clamp(vec3(r, g, b), 0, 255) / 255
```

The canvas stores 8-bit unorm, so the GPU result is rounded by the hardware. The oracle compares
within 1 grey level (R5.4).

### D5. LiveViewer holds Plane_Rigs

`LiveViewer` today owns one decoder, ladder, transform list and means. The change introduces a
private `PlaneRig` (decoder, ladder, ts, means, shift, last kaleidoscope iso) and keeps `rigs:
[Y]` or `rigs: [Y, Cb, Cr]`. Rules:

- WITHOUT a colour init the class behaves as now; the `liveviewer.test.ts` file is not edited
  except to add colour tests (R6.1).
- Per frame, each rig's `composeSO` runs only when its inputs changed (R3.3). For chroma rigs
  the settings are `chromaSettings(settings, switches)`; if that equals neutral and was already
  written, no write happens.
- `step(m)` is called per rig in sequence (three submissions and waits). The Pacer receives the
  summed ms. This is the simplest correct order; a single command encoder for the three decoders
  would save two waits but needs a `GpuDecoder` method to record without submitting (a change to
  the decoder host file only). It is a possible follow-up if the measurement of R10.2 misses the
  16.7 ms target; it is not built speculatively (YAGNI).
- All three ladders run at the same level L from the luma view (`scaleLevelFor(view.zoom)`);
  the chroma ladder runs with `shift = 1` and the luma origin and `z64` (D3).
- Output buffers are three f32 windows of output size. Memory is small (3 × outW × outH × 4).

### D6. Chroma switches and the neutral rule

`ChromaSwitches` is a record of five booleans (one per effect). `chromaSettings(settings,
switches)` returns settings where an effect with switch off is replaced by its neutral value.
`composeSO` with neutral settings returns the encoding's own `s` and `o` (clamped to sMax),
(effects Property 4, "neutral identity"), so a chroma plane with all switches off is the
untouched chroma decode. Defaults before R9: kaleidoscope on, others off. Reasoning for the
default (to be checked by eye in R9): a block flip on Y alone leaves chroma unflipped, so a
kaleidoscope on luma only would show chroma that no longer matches the structure; dream,
abstraction and negative act on contrast around each block's mean and are expected to be
acceptable on Y alone. The R9 task confirms or reverses this.

One caveat, found by reading `composeSO`: chroma values are centred on 128 but `negativeScale`
and `contrastScale` act around each block's domain mean, not around 128. Negative applied to
chroma therefore flips colour relative to the local mean, which can produce hue changes. That
is a visual question for R9, not something to fix in the mapping.

A second caveat on kaleidoscope: chroma blocks are 16, 8 or 4 chroma pixels, that is 32, 16 or
8 luma pixels, so a chroma flip happens inside larger blocks than a luma flip. The colour then
follows the structure only approximately. Recorded as Q3.

### D7. Greyscale input keeps the one-plane path

A grey photo has Cb = Cr = 128 everywhere, which is a flat plane. Flat planes resolve almost no
blocks on the GPU search (decision 0004), so encoding two flat planes would waste time and add
nothing. The viewer therefore calls `isGreyscale` and takes the existing path (R7.1). Real colour
photos have smooth but not flat chroma; whether those are slow is measured (R2.7, R10.1), not
assumed.

### D8. CPU colour path

`startCpu` decodes the three planes with `decodeReal` (16 iterations, as now), builds the window
with `colourWindow` and writes RGBA. Cost is about 1.5 × the grey CPU frame; the 128 × 128 limit
stays. The CPU path is the specification for the GPU path (colour present oracle compares with
`colourWindow`).

### D9. Colour test images are re-fetches, not new sources

The colour originals of several existing greyscale files (photochrom prints and NASA images) are
already licence-checked rows in `SOURCES.md`. The colour crops come from the same Commons pages
with the same crop rule, saved as `test-images/colour/<name>.png` (a subdirectory because the
confidence study lists `test-images/*.png`), so no new licence judgement is needed.
Each must be re-checked at fetch time (the licence tag via the Commons API) and the greyscale
check of R8.5 guards against a source that turns out to be monochrome (some "photochrom" items
are hand-tinted, not neutral).

### D10. What stays out

Overlap in colour (twelve decoders), bilinear chroma, 4:4:4, colour-managed display (ICC or
gamma-correct blending; the values are treated as display-referred as JPEG does), HDR and alpha.

## Components and Interfaces

### `src/core/colour.ts`

```ts
export interface ColourPlanes { readonly y: Plane; readonly cb: Plane; readonly cr: Plane }
export interface ColourEncoding {
  readonly width: number; readonly height: number;      // luma size
  readonly y: Encoding; readonly cb: Encoding; readonly cr: Encoding;   // one channel each
}
export type ChromaSwitches = Readonly<Record<EffectId, boolean>>;
export const DEFAULT_CHROMA_SWITCHES: ChromaSwitches;   // kaleidoscope true, rest false (before R9)

export function checkColourSize(width: number, height: number): void;      // RangeError, R1.3
export function isGreyscale(rgba: ArrayLike<number>, tolerance?: number): boolean;
export function rgbaToPlanes(rgba: ArrayLike<number>, width: number, height: number): ColourPlanes;
export function planesToRgba(p: ColourPlanes): Uint8ClampedArray;
export function yccToRgb8(y: number, cb: number, cr: number): readonly [number, number, number];
export function chromaSettings(s: EffectSettings, sw: ChromaSwitches): EffectSettings;

export interface ColourWindowInput {
  readonly bases: ColourPlanes;                       // decoded base images, zoom 1
  readonly ts: { y: readonly RealTransform[]; cb: readonly RealTransform[]; cr: readonly RealTransform[] };
  readonly view: LadderViewParams;                    // luma parameters; shift is ignored here
}
export function colourWindow(input: ColourWindowInput): Uint8ClampedArray;   // RGBA, outW x outH
```

`src/core` imports only from `src/core`. `colourWindow` calls `ladderView` three times (luma with
shift 0, chroma with shift 1) and `yccToRgb8` per pixel.

### `src/core/ladder.ts` (additions)

`LadderViewParams` gains `readonly shift?: 0 | 1` (default 0). `ladderView` computes
`floor((ox + off(i)) / 2^shift)` before clamping to the plane's canvas. `ladderPixel` is unchanged
(it takes canvas coordinates). A shift other than 0 or 1 throws a RangeError.

### `src/gpu` additions

```ts
// colourencoder.ts
export interface ColourEncodeResult {
  readonly encoding: ColourEncoding;
  readonly planes: readonly [AutoEncodeResult, AutoEncodeResult, AutoEncodeResult];
  readonly totalDeviceMs: number; readonly totalHostMs: number;
  readonly firstFallback?: { code: FallbackCode; message: string };
}
export function encodeColour(planes: ColourPlanes, params?: EncodeParams, options?: AutoEncodeOptions): Promise<ColourEncodeResult>;

// ladderlayout.ts: LadderParams gains `shift` (word 10, was pad0); pack/unpack validate 0 or 1.
// ladder.ts: LadderRun gains optional `shift`; LadderView.run writes it.
// present.ts
class Present {
  static create(gpu, context, format, options?: { colour?: boolean }): Promise<CreatePresentResult>;  // colour pipeline only when asked
  drawColour(enc: GPUCommandEncoder, y: GPUBuffer, cb: GPUBuffer, cr: GPUBuffer, outW: number, outH: number): void;
}
// liveviewer.ts: `encoding` and `photo` stay the luma ones; colour adds the two chroma planes.
interface LiveViewerInit { ...existing;
  readonly colour?: { cb: { encoding: Encoding; plane: Plane }; cr: { encoding: Encoding; plane: Plane }; switches?: ChromaSwitches } }
class LiveViewer { setChromaSwitches(s: ChromaSwitches): void; readDisplayedColour(): Promise<ScopedResult<ColourPlanes>> }
```

`encodeColour` calls `encodeAuto` three times with the same options (so the device is acquired
once when `options.gpu` is given). If no device is given it acquires one first and passes it on.
A plane that falls back gets its own `fallback`; later planes still try the GPU unless the
failure was device loss (then they use the CPU with the same code).

### Shaders (agent-owned)

`ladder.wgsl`: `pad0` becomes `shift`. One added line:
`cx = min((params.ox + off_x) >> params.shift, cw - 1u)` (and for y). Comment: why shift (D3),
why a shift and not a divide (power of two, one instruction), that `ox` and the offset are in luma
canvas units while `cw` is the plane's own canvas width.

`present.wgsl`: add bindings 2 and 3 (`imageCb`, `imageCr`) and `fs_colour`. Comment: BT.601 full
range, clamp before divide, no barrier, one fragment per pixel, why a second entry point rather than
a mode word (the grey pipeline layout is unchanged).

## Data Models

```ts
interface ColourEncoding { width; height; y: Encoding; cb: Encoding; cr: Encoding }   // above
// Encoding sizes: y (W, H), cb (W/2, H/2), cr (W/2, H/2); each channels = 1.
// PlaneRig (private to LiveViewer): { decoder, ladder, ts, means, shift: 0|1, iso: number, neutral: boolean }
```

## Algorithms

### `colourWindow`

```
check bases sizes: y (W,H), cb and cr (W/2, H/2); transforms tile their plane
Y  = ladderView(bases.y,  ts.y,  W,   H,   { ...view, shift: 0 })
Cb = ladderView(bases.cb, ts.cb, W/2, H/2, { ...view, shift: 1 })
Cr = ladderView(bases.cr, ts.cr, W/2, H/2, { ...view, shift: 1 })
for each pixel: [r, g, b] = yccToRgb8(Y[i], Cb[i], Cr[i]); rgba = [r, g, b, 255]
```

### Chroma coordinate check

For luma sample c (in canvas units at level L) the chroma plane canvas is half as wide, so chroma
index `floor(c / 2)` is in `[0, (W/2)·K)` whenever `c` is in `[0, W·K)`. After the clamp of D3 the
last luma pixel maps to the last chroma pixel.

## Error handling

| Scenario | Condition | Response |
|---|---|---|
| Size not a multiple of 32 (colour) | `checkColourSize` | RangeError with size and rule; viewer shows it, does not start |
| One plane's GPU encode fails | `encodeAuto` fallback | that plane on the CPU, `firstFallback` set, status text names the code |
| Device lost during a colour frame | step or view failure | frame reports `failure`, scheduler dirty, viewer falls back as in `effects` |
| `limit-insufficient` for a ladder or present layout | create | `GpuFailure` naming the limit |
| Shift not 0 or 1 | core or host | RangeError |
| Greyscale image | `isGreyscale` true | one-plane path, no message |
| Colour image larger than 128 on the CPU path | page | the existing size message, mentioning colour |
| Colour test image missing | script or test | exits non-zero naming the file |

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Properties run in Node with fast-check (`pnpm test`), generated from seeded synthetic images and
encodings (`src/core/synthetic.ts`). GPU behaviour, UI and measurements are not properties.

### Property 1: Full-size YCbCr round trip recovers RGB

*For any* RGB triple in [0, 255]³, `yCbCrToRgb(rgbToYCbCr(c))` returns each channel within 0.1
grey levels before rounding (the observed maximum over the cube corners and a random sample is
recorded; the bound is revised with the number shown if it is larger).

**Validates: Requirements 1.5**

### Property 2: Grey stays grey

*For any* RGBA image with R = G = B at every pixel, `rgbaToPlanes` gives Cb = Cr = 128 within float
tolerance, and `planesToRgba` returns the original pixels exactly; `isGreyscale` is true.

**Validates: Requirements 1.4, 1.6**

### Property 3: Chroma planes are 2 × 2 means of the full-size chroma

*For any* RGBA image with even size, each chroma plane value equals the mean of the corresponding
2 × 2 block of full-size chroma, clamped once to [0, 255] (pure red and blue give 255.5 before the
clamp), within float tolerance, planes stay in [0, 255], and the sizes are
(W, H), (W/2, H/2), (W/2, H/2).

**Validates: Requirements 1.1, 1.7**

### Property 4: Size rule

*For any* integers w and h, `checkColourSize(w, h)` throws exactly when w or h is below 64 or not a
multiple of 32.

**Validates: Requirements 1.3**

### Property 5: A colour encode tiles every plane

*For any* synthetic Colour_Planes, the CPU encode of Y, Cb and Cr gives transforms that tile their
plane exactly, with all |s| ≤ sMax, in plane sizes (W, H), (W/2, H/2), (W/2, H/2).

**Validates: Requirements 2.1, 2.2, 2.6**

### Property 6: Chroma settings are valid, faithful and neutral where switched off

*For any* valid settings and switches, `chromaSettings` is accepted by `composeSO`; an enabled
effect keeps the user's value; a disabled effect has its neutral value (λ = 0, negative = 0,
shimmer off); the kaleidoscope value follows its switch.

**Validates: Requirements 3.2, 3.4**

### Property 7: All switches off means the chroma plane is untouched

*For any* transforms, means and time, `composeSO` with `chromaSettings(settings, all-off)` equals
`composeSO` with neutral settings and equals the transforms' own s and o clamped to sMax.

**Validates: Requirements 3.3**

### Property 8: Colour keeps the contraction

*For any* plane transforms with |s| ≤ sMax < 1, valid settings and switches, every composed |s| is at
most sMax, and the real decode of the composed transforms converges to the same image from two
different starts (the `effects` contraction property, per plane).

**Validates: Requirements 3.5**

### Property 9: Shift 0 changes nothing

*For any* synthetic encoding and view, `ladderView` with `shift` 0 or omitted equals the existing
result exactly.

**Validates: Requirements 4.3**

### Property 10: Shift 1 samples the half-resolution coordinate

*For any* synthetic half-size encoding and view, `ladderView` with `shift = 1` equals the canvas of
the same plane sampled at `floor(c / 2)` per axis, where c is the luma sample coordinate before
clamping; `shift` outside {0, 1} throws RangeError.

**Validates: Requirements 4.2, 4.6**

### Property 11: Grey colour windows are grey

*For any* views and luma encodings with Cb = Cr = 128 bases, `colourWindow` returns R = G = B =
round(luma window) at every pixel.

**Validates: Requirements 4.4**

### Property 12: At level 0 the colour window equals the offline conversion

*For any* Colour_Planes (as bases) and level 0 at zoom 1 with ox, oy even, `colourWindow` of the
region equals `planesToRgba` of the same region, so display and offline conversion agree.

**Validates: Requirements 4.5, 4.6**

### Property 13: Colour windows clamp at the canvas edge like luma windows

*For any* window that overhangs the canvas, each chroma sample past the edge equals the last chroma
canvas pixel, and `colourWindow` never throws for an overhang.

**Validates: Requirements 4.7**

### Property 14: Ladder params round-trip with the shift

*For any* valid ladder params including `shift` in {0, 1}, `unpackLadderParams(packLadderParams(p))`
equals p; shifts other than 0 and 1 are rejected; the buffer stays 48 bytes.

**Validates: Requirements 5.1**

## Testing Strategy

- **Unit and property tests in Node** for everything in `src/core` and the pure host helpers
  (`ladderlayout`, `colourencoder` with an injected fake `encodeAuto`, `liveviewer` colour frames
  with the existing fake device, `present` colour draw with a fake device).
- **Decision-table test** for the Chroma_Switches against the five effects (32 subsets) checking
  which effects reach the chroma `composeSO` call and that no chroma write happens when only a
  switched-off effect changes (R3.3).
- **GPU oracle** on `/selftest` in new `selftest-colour.ts`: chroma ladder windows vs the Ladder_
  Reference at shift 1 (L = 0 to 4); the colour present pass vs `colourWindow` (within 1 grey level);
  one end-to-end colour live case comparing the three read-back windows with `colourWindow`.
- **Viewer smoke** (Playwright): colour sample not grey, dream slider changes the picture, a switch
  changes the picture only for an active effect, forced CPU fallback shows colour, keyboard access to
  the switches, and the existing grey tests unchanged.
- **Measurements** (R10) and **judgement** (R9) are recorded, not asserted.
- Colour fixtures for Node tests are synthetic; the PNG files are used only by the page, the
  measurements and the selftest.

## Open questions (defaults chosen; the author may overrule)

- **Q1. Chroma switch defaults.** Kaleidoscope on, the other four off (D6), until R9.
- **Q2. Chroma upsampling.** Pixel repetition (exact, D3). Bilinear in the present shader is a
  later option if colour edges look blocky at zoom 1.
- **Q3. Kaleidoscope on chroma.** Chroma flips happen in blocks twice as large in luma pixels;
  alternatives are Y only or all planes. Judged in R9.
- **Q4. Same `EncodeParams` for chroma.** The default quantisation of o (bits over [0, 255]) is
  reused for Cb and Cr; R2 and R10 check the encode error, and the decision is revisited only if a
  chroma plane's collage error is visibly worse than luma's.
- **Q5. Quadtree for the live path.** The viewer encodes with `encodeAuto` fixed 8 × 8 today
  (`DEFAULT_ENCODE_PARAMS`), and colour follows. Switching the viewer to the adaptive encoder is a
  `product-ui` decision.
- **Q6. One submission per plane or a shared encoder.** Three step submissions now (D5); revisit
  only on a measured miss.
- **Q7. Author-owned files.** Nothing here edits `decode.wgsl` or `core/decoder.ts`.
