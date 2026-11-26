# 0005: Pivot to a real-time "living photo"

**Status:** Accepted (2026-11-23). Supersedes the product focus of
[0002](0002-single-focus-transparent-zoom.md).

## Context

The author found the provenance-checker pitch weak once the whole pipeline was
visible: Collage's 4× zoom scores 24.0 dB against the real photo, below plain
pixel repeat (27.0 dB), so a "traceable zoom" asks users to accept a worse
picture for a forensic feature few of them need. The confidence study supports
its claim only at 2× (gap +0.037, 21 of 24 photos) and not at 4× (decision 0003,
still unwritten).

Throwaway CPU experiments on the real `src/core` codec (2026-11-23, images kept
outside the repository) tested what the method can do that others cannot:

| Idea | Result |
|---|---|
| Dream: push every \|s\| towards sMax (0.996), keep each block's mean | Distinctive etched/embossed look, strongest on faces and fabric, subtle on soft landscapes. Still a contraction: black and white starts converge to the same picture. |
| Adaptive blocks (16/8/4 quadtree prototype) | Zoom-1 accuracy 29.0 → 32.9 dB; zoom-2 vs the real photo 26.6 → 28.3 dB. The author's decoder handled mixed block sizes unchanged. |
| Overlapped grids (4 shifted encodings, tent-weighted average) | Block grid mostly gone; adaptive accuracy 34.9 dB (zoom 1) and 29.3 dB (zoom 2; bicubic 30.9). Post-decode edge smoothing made things worse (27.9 dB). |
| Rebuild photo A from photo B's blocks (free or locked contrast) | B's texture does not show; at 8×8 blocks any photo can describe any other about equally well. Dropped. |
| Iterate A's code from B; mix A's and B's rules | Native but looks like speckle and texture noise. Dropped. |
| Droste self-reference | Plain picture-in-picture works and loops exactly, but needs no fractal code; the fractal-code variant looked worse. The Escher spiral was dropped by the author. |
| Rule-edit effects (2026-11-25, 256×256 crops, 12 iterations): abstraction, detail negative, kaleidoscope, shimmer | Kept (added to `effects`). Abstraction is the cleanest; negative works at t ≥ 0.75; kaleidoscope is noisy except a flip; shimmer at ±10% is invisible and needs a larger amplitude. |
| Rule-edit effects: drift (domain pointers along a flow field), glitch (random block sources) | Cut by the author. Drift tears into a mosaic at 4 px; glitch falls apart at 50%. |
| Can a pixel filter reproduce the kept effects? (2026-11-26; 3 photos, 256×256 greyscale centre crops, fixed 8×8 grid) | **Dream: no.** The best tone curve plus 7×7 kernel gets only 0.3–0.6 dB closer to the dream output than the untouched photo; a separate a·P + b fit per block gains 0.7–1.7 dB at 8×8 and under 3 dB at 4×4. **Abstraction: yes**, as a block filter on the encoder's grid (aligned 8×8 fit 36–48 dB). **Detail negative: mostly** (aligned 8×8 23.8–36.1 dB). **Kaleidoscope: partly**, on smooth photos (aligned 8×8 19.4–32.4 dB). Only dream may be pitched as something only the fractal code does. Caveats: small sample; rerun on the M5 adaptive encoder before quoting the numbers. |

Against AI: any single still effect can be imitated by style transfer or
diffusion, and real-time diffusion exists on high-end GPUs (StreamDiffusion
reports up to 91 fps image-to-image on an RTX 4090). What the fractal code
offers that a model does not: no model download, a decode that is stable frame
to frame and identical on every device, resolution-free decoding, and
warm-started updates (a small parameter change moves the fixed point a little,
so a few decode rounds from the current frame are enough).

## Decision

The product becomes a **real-time "living photo"**: drop in a photo, encode it on
the GPU once, then explore it live with no AI model:

1. **Dream slider**: interpolate every block's contrast towards the contraction
   limit, re-decoding live (warm start).
2. **Infinite zoom**: decode at any zoom; detail keeps being generated from the
   photo's own structure.
3. **Quality**: adaptive blocks plus overlapped grids, so the block grid does not
   dominate the look.

Product sentence (in `product.md`): **"Drop in any photo and watch it dream,
live, with no AI model."**

Honesty rules carried over: the zoom invents detail and is less accurate than
bicubic; benchmarks state the GPU, browser and image type (flat images are slow
on the GPU path, decision 0004).

## Consequences

- **Kept:** everything built (CPU codec, GPU encoder, study code). The GPU decoder
  (author's `decode.wgsl`, L4) becomes the core of the product.
- **Dropped:** the confidence heat-map, the AI-compare panel, provenance as the
  headline. Provenance may stay as a small "where did this block come from"
  inspector if time allows. Decision 0003 is still worth recording, but it no
  longer gates the product.
- **Dropped ideas (tested):** cross-image collage, rule morphing, fractal Droste,
  the Escher spiral.
- **New technical needs:**
  - the decoder takes real-valued, editable s and o per transform (dream), not only the stored codes;
  - adaptive blocks in the GPU search (`search.wgsl` handles 16, 8 and 4);
  - overlapped decoding (4 encodings, weighted blend);
  - the watchdog dispatch cap from decision 0004 becomes more important as work per frame grows.
- **Risk:** 11 days to the deadline. Adaptive search on the GPU is the largest new
  piece; fallback is adaptive encoding on the CPU (about 4 s per 256×256 grid in
  the prototype, before any optimisation).

## Revised milestones (relative order)

| | Milestone | Done when |
|---|---|---|
| M0–M3 | Codec, study, GPU encoder | done |
| M4 | GPU decoder (author's `decode.wgsl`), zoom, editable s/o, warm start | GPU vs CPU decode ≤ 1 grey level; a slider re-decodes live |
| M5 | Adaptive blocks (CPU spec first, then GPU search) + overlapped grids | Quadtree properties pass; overlapped decode visibly removes the grid |
| M6 | Effects: dream slider (both directions), infinite zoom, detail negative, kaleidoscope, shimmer; optional block inspector | Both effects interactive on a 512×512 photo |
| M7 | Product UI, accessibility, CPU-fallback notice, deploy | Public URL |
| M8 | Video and Kiro write-up | Submitted before 4 Dec 2026, 2:00 PM PT |

**Cut line:** M0–M6 in greyscale with a plain UI. Colour moves to stretch (revised by [0007](0007-colour-milestone.md): colour is milestone M6b, between M6 and M7).

## Follow-up changes once accepted

`.kiro/steering/product.md`, the brief (`docs/briefs/fractal-webgpu.md` §1–§3, §7,
§10), `docs/kiro/spec-seeds.md` §4–§7, `collaboration.md` spec order, and
`docs/current-state.md`.
