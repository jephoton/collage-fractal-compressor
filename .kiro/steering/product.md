# Product: Collage

> **Collage lets you zoom into any photo and see where every new pixel came from.**

Every feature must serve that sentence. If a request or idea doesn't, say so
and propose cutting it instead of building it.

## What it is

Collage revives **fractal image coding** (Barnsley; Jacquin 1992), a 1990s
compression technology that died mainly because encoding took minutes to hours.
WebGPU makes encoding take seconds. Fractal zoom invents detail like an AI
upscaler does, but each invented detail is a shrunk copy of a specific region
of the same photo (**provenance**), and the encoder measures how well that copy
fits (**confidence**). AI upscalers can offer neither.

Entered in **Kiroween 2026, Resurrection category**. Deadline: 4 December 2026,
2:00 PM PT.

## Audience

Archivists and genealogists enlarging old photos, journalists and fact-checkers
handling enlarged images, and anyone who wants to know what "enhance" really does.

## The flow (one page)

1. Drop a photo or pick a sample → GPU encode with visible timing.
2. Zoom viewer (1×–8×), pan; hover or keyboard-focus a pixel → provenance arrow
   to its source region, with iso, s, o; "follow" extends the chain.
3. Confidence heat-map toggle with colour bar and legend.
4. Compare toggle: an AI upscale of the same photo in the same viewport.
5. "How it works" drawer: decode from a pumpkin with an iteration scrubber.

## Product quality bar

- Complete and polished, not a tech demo: consistent visual design, empty and
  loading states, error messages that say what to do next.
- Accessible: keyboard-only use, visible focus, colour-blind-safe palettes
  (e.g. cividis), `prefers-reduced-motion` respected, text alternatives.
- Works without WebGPU via the CPU path, with a clear notice.

## Honesty rules (UI text, README, video)

- Collage's zoom is less pretty than an AI upscaler's. Say so.
- Its detail is invented too, just traceable. No method recovers detail the
  camera didn't capture.
- Confidence claims only as strong as the confidence study supports.
- Benchmarks state the GPU and browser.

## Not in scope

JPEG/WebP comparisons, clone detection, AI-image detection, video, servers.

## Full design

#[[file:docs/briefs/fractal-webgpu.md]]
