# Product: Collage

> **Drop in any photo and watch it dream, live, with no AI model.**

Every feature must serve that sentence. If a request or idea doesn't, say so
and propose cutting it instead of building it. Pivot recorded in
[decision 0005](../../docs/decisions/0005-living-photo-pivot.md); the earlier
provenance focus (0002) is superseded.

## What it is

Collage revives **fractal image coding** (Barnsley; Jacquin 1992), a 1990s
compression technology that died mainly because encoding took minutes to hours.
WebGPU brings encoding down to seconds (2.8 to 7.7 s for a 512×512 photo on an
AMD RDNA 2, measured 2026-11-26), and the live re-decode then runs in real time.
The encoding is a small set of
rules ("this block is a shrunk, turned, contrast-adjusted copy of that one"), and
decoding those rules from any start image converges to the photo. Collage turns
that into a live instrument: change the rules with a slider and the picture
re-decodes in real time, on the user's own GPU, with no model to download.

Entered in **Kiroween 2026, Resurrection category**. Deadline: 4 December 2026,
2:00 PM PT.

## Audience

People who like playing with their photos; artists and designers who want a
real-time, model-free effect; anyone curious how 1990s fractal compression
worked.

## The flow (one page)

1. Drop a photo or pick a sample → GPU encode with visible timing.
2. Live viewer: **dream slider** (every block's contrast pushed towards the
   contraction limit, re-decoded live) and **infinite zoom** (1× upwards, pan),
   both updating in real time. Rule-edit effects next to them: abstraction
   (the dream slider's other direction), detail negative, kaleidoscope and
   shimmer (off by default, never automatic under `prefers-reduced-motion`).
3. "How it works" section on the homepage: four plates worked by the real codec (cut into blocks, find a shrunk copy, rebuild from a pumpkin with a rounds slider, bend the rules).
4. Optional, only if time allows: a block inspector (where did this block come from).

## Product quality bar

- Complete and polished, not a tech demo: consistent visual design, empty and
  loading states, error messages that say what to do next.
- Accessible: keyboard-only use (sliders operable by keyboard), visible focus,
  colour-blind-safe palettes, `prefers-reduced-motion` respected (no automatic
  animation), text alternatives.
- Works without WebGPU via the CPU path, with a clear notice and smaller images.

## Honesty rules (UI text, README, video)

- The zoom invents detail and is less accurate than plain bicubic. Say so. No
  method recovers detail the camera didn't capture.
- AI can produce similar-looking stills. Claim only what is true: real time on
  ordinary GPUs, no model download, stable frame to frame, identical on every device.
- Benchmarks state the GPU, browser and image type (flat or repeating images are
  slow on the GPU path, decision 0004).

## Not in scope

Provenance forensics, the confidence heat-map, AI-upscale comparison,
JPEG/WebP comparisons, cross-image collage, rule morphing, Droste and Escher
effects, drift and glitch effects (tested 2026-11-25, cut), servers. Video is stretch only. Colour is milestone M6b ([decision 0007](../../docs/decisions/0007-colour-milestone.md)).

## Full design

#[[file:docs/briefs/fractal-webgpu.md]]
