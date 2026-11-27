# 0011: Colour as three planes, a chroma ladder shift, and chroma switches

**Status:** Accepted (author, 2026-11-27), including the chroma switch defaults (kaleidoscope
on chroma, the other effects off). The defaults rest on two photos looked at by the agent.

## Context

Decision 0007 added milestone M6b (spec `colour`). Before it, the whole pipeline was greyscale:
all 24 `test-images/*.png` were greyscale, the viewer kept only luma, and `present.wgsl` wrote
one value to three channels.

## Decision

1. **Three one-channel encodings.** A colour photo is Y at full size and Cb, Cr at half size
   (BT.601 full range, 4:2:0, `src/core/colour.ts`). Each plane is encoded on its own with the
   existing encoders (`src/gpu/colourencoder.ts`, three `encodeAuto` calls on one device) and
   decoded by its own `GpuDecoder`. `decode.wgsl` is unchanged. `Encoding.channels: 3` is not
   used, because one `Encoding` has one width and height (spec design D1).
2. **Size rule.** Colour sides must be multiples of 32 and at least 64. The quadtree needs each
   plane to be a multiple of 16 and at least 32. The first draft said "at least 32". The colour
   study's plumbing test found the 16×16 chroma case.
3. **Chroma ladder shift.** All three planes are drawn through the luma window. A `shift` word
   in the ladder uniform (previously padding) makes a chroma plane sample `(ox + offset) >> 1`.
   That is exactly `floor(c / 2)` of the luma coordinate. Splitting the halving would misalign
   chroma by one pixel on odd origins. The colour oracle tests odd origins.
4. **Colour present.** A second fragment entry point `fs_colour` applies the BT.601 inverse. The
   grey pipeline and its layout are unchanged. The colour pipeline is built only on request.
5. **Chroma switches.** Each effect always acts on Y. A per-effect switch also applies it to Cb
   and Cr. A switched-off effect is neutral on chroma (`chromaSettings`), and chroma s/o are
   rewritten only when their effective inputs change.
6. **Greyscale photos keep the one-plane path** (`isGreyscale`, tolerance 2 in the viewer).

## Evidence for the switch defaults (task 14, judged by the agent, not yet the author)

Stills at 256×256, GPU path, on `colour/dresden-zwinger` and `colour/documerica-rowan`:
no effect, effect on luma only, and effect on luma plus chroma. The stills were kept outside the
repository. "Chroma magnitude" is the mean of |Cb−128| + |Cr−128|. "Diff" is the mean
absolute RGB difference between the luma-only and the with-chroma image.

| Effect (setting) | Chroma magnitude: none → luma only → with chroma (dresden; rowan) | Diff (dresden; rowan) | What changed |
|---|---|---|---|
| Dream (λ = 1) | 27.6 → 26.1 → 28.8; 50.1 → 47.6 → 48.9 | 7.3; 8.2 | Luma only: the etched look, colours slightly paler. With chroma: blue-violet and yellow fringes on edges (dresden) and pink, purple and green speckle in the rock (rowan). False colour that is not in the photo. |
| Abstraction (λ = −0.75) | about unchanged | 2.8; 4.7 | Blocky in both; chroma adds little. |
| Detail negative (t = 0.85) | about unchanged | 4.7; 8.0 | With chroma: purple and blue speckle in the rock (rowan); small on dresden. |
| Kaleidoscope (e = 4) | about unchanged | 3.5; 8.1 | Luma only: structure flipped, colour stays smooth; no obvious colour mismatch at this size. With chroma: extra dark-red and purple patches on rowan. |
| Shimmer (a = 0.5, one frame) | unchanged | 1.2; 2.0 | Hardly visible either way in a still. |

Proposed defaults:

- **Off:** dream, abstraction, negative and shimmer.
  - Dream and negative on chroma add false colour.
  - Abstraction and shimmer on chroma change little.
- **Kaleidoscope: left on in code** (the design default), but the stills do not support the
  design's reason: with luma only, no colour mismatch was visible. With chroma on it added
  coloured patches on one photo. **The author should decide by eye.** Turning it off is a
  one-line change to `DEFAULT_CHROMA_SWITCHES` and its test.

## Measured cost (task 13)

- **Setup:** AMD RDNA 2, Chrome 157.0.8103.80, Windows 11, 512×512, fixed 8×8 encoding,
  m = 8, 100 updates × 3 sweeps (`/selftest?live=<photo>&colour=1`).
- **Frame time:** median per update 14.6 to 15.8 ms in colour against 7.4 to 8.8 ms grey (the
  Y plane alone). That is a ratio of 1.8 to 2.0×, **above the 1.5× estimate** in decision 0007.
- **Where the extra time goes:** the step share rises from 3 to 5 ms to 9.5 to 12 ms. There are
  three decode submissions, each awaited, so fixed per-submit cost dominates the quarter-size
  chroma planes.
- **Budget:** the 16.7 ms target holds on the median of the sweep medians. One sweep median was
  18.0 ms, and worst single updates were 36 to 38 ms.
- **First remedy if needed:** record the three decode steps in one command encoder (spec design
  Q6).
- **Quality (`pnpm study:colour`, 4 photos, zoom 2):** RGB PSNR of the colour zoom 20.4 to
  28.3 dB, against bicubic 23.8 to 32.3 dB. **Bicubic is 3.4 to 6.3 dB better.** The honesty
  rule stands.

## Consequences

- `product-ui` gets colour through `encodeColour` and `LiveViewer`'s `colour` init.
- Colour roughly doubles decode cost per frame on this GPU. Slower GPUs may miss 60 Hz in colour
  before they do in grey. The Pacer lowers m automatically.
- Not covered: other GPUs, overlap in colour, bilinear chroma, colour-managed display.
