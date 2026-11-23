# Design brief: Collage, zoom that shows its work

> Kiroween 2026, **Resurrection** category. Version 2 (single focus).
> Decisions: [0001](../decisions/0001-choose-fractal-webgpu.md),
> [0002](../decisions/0002-single-focus-transparent-zoom.md).
> Companion brief (parked): [setun-bitnet.md](setun-bitnet.md).
>
> **Superseded in part by [decision 0005](../decisions/0005-living-photo-pivot.md)
> (2026-11-23):** the product is now a real-time "living photo" (dream slider,
> infinite zoom), not a provenance checker. §1–§3 (pitch, audience, scope), §5.4–§5.5
> and §6.5 (provenance and confidence features), §7 (product flow) and §10
> (milestones) are replaced by 0005 and `.kiro/steering/product.md`. The maths
> (§4, §5.1–§5.3), the architecture (§6.1–§6.4), testing (§9) and risks (§12)
> still apply.

## 1. The one idea

> **Collage lets you zoom into any photo and see where every new pixel came from.**

AI upscalers invent detail and hide where it came from. Collage revives a dead
1990s technology, **fractal image coding** (Barnsley; Jacquin 1992), whose zoom
also invents detail, but every invented pixel is a shrunk copy of a *specific*
region of the same photo, so it can be traced, and the encoder measures how
well that copy actually fits, so it can be trusted or doubted region by region.
The 1990s killer was encoding time (minutes to hours); WebGPU makes it seconds.

**Test every feature against the sentence above. If it doesn't serve it, cut it.**

## 2. Who it's for and why it matters (Potential Impact)

- **Problem:** AI upscalers produce sharp, plausible detail with no record of
  what is real. Known failure: the 2020 PULSE "depixelizer" turned a pixelated
  photo of Barack Obama into a white man's face.
- **Audience:** people who enlarge small or old images and need to know what
  they're looking at: archivists and genealogists restoring old photos,
  journalists and fact-checkers handling enlarged images, and anyone curious
  what "enhance" really does.
- **What Collage offers them:** an enlargement whose every detail has a
  visible source (provenance) and a per-region trust estimate (confidence),
  next to an AI upscale of the same photo that offers neither.
- **Honest limits (say them in the UI, README and video):** Collage's zoom is
  less pretty than an AI upscaler's; its detail is still invented, just
  traceable; no method can recover detail the camera didn't capture.

## 3. Scope

**In (MVP):** GPU encoder, GPU decoder at integer zoom (1, 2, 4, 8), provenance
on hover, confidence heat-map, an iteration "how it works" view (decode from
any start image), colour, adaptive (quadtree) blocks, a side-by-side panel with
an AI upscale of the same photo, a polished single-page product, public deploy.

**Out:** comparisons against JPEG/WebP, clone detection, AI-image detection,
video, server-side processing.

**Stretch (only after the cut line holds):** saving/loading a compact `.frk`
file (shows it's still a codec); running an AI upscaler in-browser (for example
ONNX Runtime Web on WebGPU) instead of precomputed images; optimising s and o by
gradient descent against the true decoded error instead of the collage error.

## 4. Background in five minutes

- **Partition** the image into small non-overlapping **range blocks** R (e.g. 8×8).
- The **domain pool** is every larger block D (16×16) at some stride, anywhere
  in the same image.
- For each R, find the D and the transform that best reproduces R:
  1. shrink D 2× (average 2×2 pixels) so it is 8×8,
  2. apply one of the **8 isometries** of a square (4 rotations × optional flip),
  3. scale brightness by **s** (contrast) and add **o** (offset).
- The encoding stores, per range block: which domain, which isometry, s, o.
- **Decoding** starts from any image and applies all block maps at once,
  repeatedly; it converges to (an approximation of) the original.
- **Zooming** k×: scale every block position and size by k and decode on a k×
  canvas. The maps keep applying at finer scales, generating detail.

## 5. The maths

### 5.1 Why decoding converges from anything

Let W be "apply every block map once". If every |s| ≤ s_max < 1, then for any
two images f, g: ‖W(f) − W(g)‖∞ ≤ s_max · ‖f − g‖∞ (averaging and permuting
pixels can't increase the largest difference; s scales it; o cancels). So W is
a **contraction** and, by the Banach fixed-point theorem, has exactly one fixed
point, reached from *any* start image.

### 5.2 The per-block least-squares fit (author derives this; see docs/learning)

For range pixels bᵢ and shrunk, transformed domain pixels aᵢ (n each), minimise
E = Σ(s·aᵢ + o − bᵢ)². The closed-form s, o and an expression for E using only
n, Σa, Σb, Σa², Σb², Σab are the author's first exercise. Implementation notes:
compute E with the **quantised, clamped** s and o; Σa, Σa² don't depend on the
isometry and Σb, Σb² don't depend on the domain, so only Σab is in the inner loop.

### 5.3 Collage Theorem (why the encoder works, and what confidence means)

The encoder only makes W(x) close to x block by block (the **collage error**).
The bound d(x, x_W) ≤ d(x, W(x)) / (1 − s_max) links it to the real error. A
block with low collage error genuinely resembles a shrunk copy of somewhere
else in the photo; a block with high error doesn't, so its zoomed detail is a
poor guess. That is the basis of the confidence map.

### 5.4 Provenance (what "where it came from" means precisely)

At the fixed point, an output pixel p in range block R with transform
(D, iso, s, o) satisfies:

```
x[p] = s · mean(x[q₁..q₄]) + o
where q₁..q₄ = the 2×2 source pixels in D at offset 2 · iso⁻¹(p − R.origin)
```

At zoom k, the same holds on the k× canvas. In original-image units, a detail
of size 1/k pixel is a shrunk copy of a detail of size 2/k pixel at a known
place, rotated/flipped by iso, with contrast s and brightness o. Following
q's own transform gives a **provenance chain**: a trail of hops across the photo.

**Consistency property:** recomputing x[p] from the reported source pixels,
s and o must equal the decoded value (to float tolerance). This is tested.

### 5.5 Confidence (definition and the test that decides whether we ship it)

- Per range block: RMS collage error (grey levels) with quantised s and o.
  Displayed with a perceptually uniform, colour-blind-safe scale (e.g. cividis)
  and a labelled colour bar.
- **The riskiest assumption** is that this predicts where the zoom is wrong.
  The **confidence study** (milestone M2) tests it: take high-resolution
  photos, shrink them k×, encode, zoom k× back, and measure each block's true
  error against the real original.
- It must beat a trivial baseline: **local variance** (textured blocks are
  harder for any method). Report Spearman rank correlation for collage error
  vs true error, and for variance vs true error.
- **If it beats the baseline:** ship the heat-map and put the chart in the video.
  **If not:** drop the heat-map claim (or relabel it honestly); provenance
  stays, since it is true by construction. No pivot either way.

### 5.6 Self-check questions

1. Why can you permute the **range** block by the inverse isometry instead of
   permuting every domain, and get the same result?
2. Why does the decoder converge from a pumpkin? What does the contraction
   bound say about iterations needed for s_max = 0.9, and why is practice faster?
3. Why does zooming produce *fractal-looking* detail?
4. Why may the GPU pick a different domain than the CPU and still be correct?
5. Why must confidence beat local variance before we can claim anything?

## 6. Architecture

### 6.1 Components

```
src/core/          pure TypeScript, no DOM/WebGPU; runs in Node; the specification
  image.ts         planes, RGB<->YCbCr (BT.601), 2x box downsample, 4:2:0 chroma
  isometry.ts      the 8 square symmetries, forward and inverse index maps
  fit.ts           least-squares s/o, quantisation, error
  encoder.ts       CPU reference encoder
  decoder.ts       CPU reference decoder, any start image, integer zoom  (AUTHOR-OWNED body)
  quadtree.ts      adaptive block splitting
  provenance.ts    pixel -> (transform, source pixels, s, o); chains
  confidence.ts    per-block RMS collage error, normalisation
  metrics.ts       MSE, PSNR, Spearman correlation, local variance
src/gpu/
  device.ts        adapter/device, limits check, errors, CPU fallback signal
  shaders/
    downsample.wgsl, stats.wgsl, search.wgsl
    decode.wgsl    one decode iteration (AUTHOR-OWNED)
  encoder.ts, decoder.ts
src/app/           the product UI, /selftest page
studies/           confidence study script and results (CSV + chart data)
test-images/       licence-checked images (see §8)
```

`src/core` is the specification; GPU results are tested against it.

### 6.2 Data model

```ts
type Isometry = 0|1|2|3|4|5|6|7;   // id, rot90, rot180, rot270, flipH, flipV, transpose, antiTranspose
interface Transform {
  rx: number; ry: number; size: number;   // range block (pixels, original scale)
  dx: number; dy: number;                 // domain origin (pixels, original scale; size = 2*size)
  iso: Isometry;
  sQ: number; oQ: number;                 // quantised codes
  collageRms: number;                     // for confidence
}
interface Encoding { width: number; height: number; channels: 1|3; params: EncodeParams; transforms: Transform[][] /* per channel */ }
interface EncodeParams { minRange: 4|8; maxRange: 8|16; domainStride: number; sMax: number; sBits: number; oBits: number; splitThreshold: number }
```

### 6.3 GPU encoder passes

1. **Downsample** full → half image.
2. **Domain stats** Σa, Σa² per domain; **range stats** Σb, Σb² per range.
3. **Search**, one **workgroup per range block**, 256 invocations:
   - load the range block into workgroup memory 8 times, once per inverse
     isometry (8×8×8 floats = 2 KB; 16×16 → 8 KB; under the 16 KB default limit);
   - each invocation walks a strided share of the domains, reads each domain
     once and accumulates 8 dot products together, then s, o (quantised), E;
   - tree reduction in workgroup memory; ties → lower (domain index, iso).
4. **Read back** one record per range; quadtree splits decided on the CPU between levels.

Scale check (512×512, 8×8 ranges, stride 1 in the half image): 4,096 × 62,001 ×
8 × 64 ≈ 1.3 × 10¹¹ multiply-adds. Seconds on a laptop GPU; far longer on one CPU thread.

### 6.4 GPU decoder (decode.wgsl is author-owned)

- A range-map texture: output pixel → transform index.
- One invocation per output pixel per iteration: inverse isometry into the
  domain, average 2×2 from the previous iterate, s·v + o, clamp.
- Ping-pong two textures; capture chosen iterates for the "how it works" view.
- Zoom k ∈ {1, 2, 4, 8}: coordinates and sizes × k.

### 6.5 Provenance and confidence in the UI

- Hover (or keyboard-focus) a zoomed pixel → highlight its range block, draw an
  arrow to the source region, show iso, s, o; "follow" extends the chain.
- Confidence toggle → heat-map overlay with colour bar and a one-line legend:
  "how well this region matches a shrunk copy of elsewhere in the photo".

## 7. The product experience (Design)

One page, one flow:

1. **Drop a photo** (or pick a sample). Encoding progress, GPU time shown.
2. **Zoom viewer**: pan and zoom (1×–8×). Hover/focus shows provenance.
3. **Confidence** toggle.
4. **Compare** toggle: the AI upscale of the same photo, same viewport, with
   the caption "Where did this come from? It can't say."
5. **How it works** drawer: decode from a pumpkin with an iteration scrubber,
   and a 3-step explanation.

Requirements: works with keyboard alone; visible focus; colour-blind-safe
palettes; respects `prefers-reduced-motion`; clear message and CPU fallback if
WebGPU is unavailable; loads fast (no heavy frameworks).

## 8. Data and public resources (Innovation)

- **Hero photos:** public-domain historical photographs (for example from the
  Library of Congress or Wikimedia Commons public-domain collections). Record
  source and licence per image in `test-images/SOURCES.md`.
- **Confidence study:** a public high-resolution dataset such as DIV2K (a
  standard super-resolution benchmark). Check its licence terms before use and
  note them in `SOURCES.md`.
- **AI comparison:** an open-source upscaler (for example Real-ESRGAN) run once
  over the hero photos; record model, version and licence.

## 9. Testing

- **Property-based tests (fast-check) in `src/core`**: see
  `docs/kiro/spec-seeds.md` for the property list (isometry round-trip, fit
  optimality, contraction bound, determinism, provenance consistency, …).
- **Unit tests** for the rest; a pinned PSNR on sample images as a regression guard.
- **GPU oracle** on the `/selftest` page: per range block, GPU error ≤ CPU best
  × (1 + 1e-4); GPU vs CPU decode differ by ≤ 1 grey level. Driven via
  Playwright (and the Playwright MCP from Kiro).
- **Static shader validation** with `naga` on every `.wgsl` change (hook).

## 10. Milestones (relative order only)

| | Milestone | Done when |
|---|---|---|
| M0 | Scaffold, image utils, metrics, fast-check harness | `pnpm test` runs; first properties pass |
| M1 | CPU reference codec, 8×8, greyscale (author writes decoder body) | Decode from mid-grey reaches the pinned PSNR |
| M2 | **Confidence study** (CPU, small images) | Correlation table vs variance baseline; go/no-go recorded in a decision |
| M3 | GPU encoder | Oracle passes; CPU vs GPU timings recorded |
| M4 | GPU decoder (author writes decode.wgsl), zoom, iterate capture | Zoom and scrubber work |
| M5 | Provenance + confidence overlays | Consistency property passes; hover works |
| M6 | Colour + quadtree | Visibly better zoom on hero photos |
| M7 | Product UI, compare panel, accessibility, deploy | Public URL; §7 flow complete |
| M8 | Video and Kiro write-up | Submitted before 4 Dec 2026, 2:00 PM PT |

**Cut line:** M0–M5 greyscale with a plain UI is a valid submission.

## 11. Ownership (learning track)

Author writes: the §5.2 derivation (paper), `src/core/decoder.ts` body,
`src/gpu/shaders/decode.wgsl`. Author must be able to explain `search.wgsl`
line by line. Details and exercises: `docs/learning/track.md`. Agents build
everything else. Enforcement: steering (`collaboration.md`) plus a
`PreToolUse` hook that blocks agent edits to author-owned files.

## 12. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Confidence doesn't beat variance | Medium | Tested at M2; provenance survives either way |
| Shader debugging eats days | Medium | CPU reference first; 64×64 test images; naga hook |
| Headless WebGPU on Windows flaky | Medium | Playwright with installed Chrome, headed |
| Zoom looks worse than AI | High (true) | It's the point: trust vs prettiness; say so |
| Deadline | Medium | Hold the M5 cut line |

## 13. Reading list (verify citations before quoting)

- Jacquin, "Image coding based on a fractal theory of iterated contractive
  image transformations", IEEE Trans. Image Processing, 1992.
- Fisher (ed.), *Fractal Image Compression: Theory and Application*, Springer, 1995.
- Barnsley, *Fractals Everywhere* (IFS, Collage Theorem).
- Glasner, Bagon, Irani, "Super-Resolution from a Single Image", ICCV 2009
  (the self-similarity descendant).
- Shocher, Cohen, Irani, "Zero-Shot Super-Resolution using Deep Internal
  Learning", CVPR 2018.
- Menon et al., "PULSE", CVPR 2020, and the public discussion of its failure.
- W3C WebGPU and WGSL specifications.
