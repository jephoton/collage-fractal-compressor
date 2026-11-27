# 0008: Adaptive block parameters (threshold, strides, overlap, GPU shape)

**Status:** Proposed. The GPU measurements of task 12 are recorded below and
support the choices (threshold 4, level-4 stride 4); no number was amended at the
spec `adaptive-blocks` close-out. The author accepts or amends it.

## Context

Spec `adaptive-blocks` adds quadtree range blocks (16/8/4) and overlapped grids
(decision 0005 pivot). Design D3, D6, D9 to D11 leave several numbers open until a
sweep measures them. `pnpm study:adaptive` (`studies/adaptive.ts`,
`studies/results/adaptive.csv`) is that sweep. It replaces the placeholder
threshold (4) in `DEFAULT_QUADTREE_PARAMS`. The prototype numbers in decision 0005
are not claimed here; every figure below is from this run.

## What the run measured

Method: 8 photos from `test-images/` (the 3 named in R14.1: `tetons-snake-river`,
`dresden-zwinger`, `hine-scout-troop`, plus `abergavenny`, `migrant-mother`,
`mulberry-street`, `battle-mountain`, `glacier-leaves`), greyscale 256×256 centre
crops. CPU only, Node, `src/core`. Zoom 1: encode, `decodeReal` from mid-grey (128),
12 iterations, PSNR against the crop. Zoom 2: box-downsample the crop to 128×128,
encode, decode at zoom 2, PSNR against the 256 crop. Bicubic is Catmull-Rom
enlargement of the same 128×128 image. Domain strides at block sizes 16/8/4 are
16/8/4 (decision: `domainStride` 8). Overlap rows exist for the three named photos
only (CPU cost). Encode seconds for quadtree rows are the summed fit time of the
blocks the variant needs (excluding domain-pool construction), on the author's
development machine, single thread; they are comparisons between variants, not
product timings.

Mean over the 8 photos (PSNR in dB, leaves per photo):

| Variant | Threshold | Leaves (16 / 8 / 4) | PSNR zoom 1 | PSNR zoom 2 | Encode s (z1) |
|---|---|---|---|---|---|
| fixed 8×8 | none | 1024 (0 / 1024 / 0) | 24.99 | 21.67 | 2.9 |
| bicubic | none | none | none | 27.93 | none |
| quadtree | 2 | 4009 (2 / 18 / 3989) | 31.15 | 24.47 | 22.3 |
| quadtree | 3 | 3888 | 31.07 | 24.46 | 21.6 |
| quadtree | 4 | 3631 (10 / 106 / 3516) | 30.82 | 24.42 | 19.9 |
| quadtree | 6 | 3159 (34 / 144 / 2982) | 30.04 | 24.24 | 16.9 |
| quadtree | 8 | 2872 | 29.39 | 23.98 | 15.0 |
| quadtree | 12 | 2362 (80 / 177 / 2105) | 28.15 | 23.42 | 11.7 |

Mean over the three named photos only (the only ones with overlap rows):

| Variant | Threshold | PSNR zoom 1 | PSNR zoom 2 | Leaves, 4 grids (z1) | Encode s (z1) |
|---|---|---|---|---|---|
| fixed 8×8 | none | 27.44 | 23.62 | 1024 | none |
| bicubic | none | none | 30.49 | none | none |
| quadtree | 4 | 33.13 | 26.72 | one grid | none |
| quadtree | 6 | 31.83 | 26.44 | one grid | none |
| quadtree + overlap | 6 | 32.10 | 26.61 | 11110 (mean) | 40.6 |
| quadtree + overlap | 8 | 30.96 | 26.24 | 8926 (mean) | 29.2 |

Level-4 domain stride (Q1), mean over 8 photos at threshold 4: stride 4 gives 30.82
dB (zoom 1) and 24.42 dB (zoom 2) at 19.9 s; stride 8 gives 30.02 and 24.12 at 6.7 s.
The loss is 0.8 dB at zoom 1 and 0.3 dB at zoom 2 for about 3× less CPU work
(the gap is similar at every threshold).

## Decisions

1. **Split threshold 4 grey levels.** Mean zoom-1 gain per 100 extra leaves, going
   from a higher threshold to the next lower one, is 0.24 dB (12 to 8), 0.23 (8 to
   6), 0.17 (6 to 4), 0.10 (4 to 3) and 0.07 (3 to 2). The chord-distance rule in the
   study script (`kneeIndex`) points at 6, because the curve is close to a straight
   line; the bend in the marginal gain sits between 6 and 4. Threshold 4 is chosen:
   it gains 0.78 dB at zoom 1 and 0.18 dB at zoom 2 over threshold 6 for 15 % more
   leaves and 18 % more CPU encode time, and the gain beyond it is under 0.1 dB per
   100 leaves. This is a judgement on a nearly linear curve, and task 12 can revisit
   it if the GPU level-4 cost is higher than expected. `DEFAULT_QUADTREE_PARAMS`
   keeps `splitThreshold: 4`; only its comment changed.
2. **Strides 16/8/4 (`domainStride · s / 8`), no level-4 exception.** Stride 8 at
   level 4 was measured (above) and loses 0.8 dB at zoom 1. It stays the first remedy
   if task 12 finds a high unresolved fraction or slow level 4 on the GPU (design Q1).
3. **Overlap shift 8 px (half of the largest block) with edge-replicated padding**
   (D9). Not varied in this run; shifts other than 8 were not measured.
4. **Workgroup size 128 at range size 16** (workgroup memory 12 288 B of 16 384),
   256 at sizes 8 and 4 (D6). Not measured here; it follows the memory table in the
   design. Revisit if task 12 shows level 16 is a bottleneck (design Q6).
5. **Blend on the GPU** in `blend.wgsl` with four `GpuDecoder`s (D11, Q3), so
   `effects` can draw straight from a GPU buffer. Not measured here; task 12 records
   the cost of four decodes plus the blend.

## Honesty caveats (R4.5, R14.6)

- Zoom-2 PSNR is against the original photo. **Bicubic scores higher than every
  fractal variant in this run:** 27.93 dB mean against 24.42 dB for quadtree
  (threshold 4) over 8 photos, and higher on every one of the 8 photos. The fractal
  zoom invents detail and is less accurate than plain bicubic; no method recovers
  detail the camera did not capture.
- The overlap gain measured here is small: on the three named photos, overlap at
  threshold 6 is +0.27 dB at zoom 1 and +0.17 dB at zoom 2 over the single-grid
  quadtree at the same threshold (31.83 to 32.10, 26.44 to 26.61), at 4× the
  encode work. Overlap at threshold 6 is below single-grid quadtree at threshold 4
  (33.13, 26.72). The prototype's larger overlap gain (decision 0005) was not
  reproduced by this implementation. Overlap was run at thresholds 6 and 8 only,
  not at 4; the comparison with the chosen threshold is therefore indirect.
  Overlap's value may be visual (fewer block edges) rather than PSNR, which this
  run does not measure.
- PSNR rewards smoothness. The photos include flat-ish, grainy and repeating
  content; `dresden-zwinger` and `abergavenny` score low in every variant.
- Quadtree leaf counts are mostly 4×4 blocks (96 % of leaves at threshold 4).
  Levels 16 and 8 are rarely kept as leaves on these photos, so the level-4 GPU cost
  decides the product speed (design §8).
- Not measured: colour, zoom above 2, other crops or sizes, any GPU timing,
  other photographs. CPU timings are not GPU benchmarks.

## Consequences

- No source change besides the comment on `DEFAULT_QUADTREE_PARAMS`; tests unchanged.
- Task 12 re-measures on the GPU and may amend threshold or the level-4 stride.
- The product copy must keep the bicubic caveat next to any zoom claim.

## Alternatives considered

- Threshold 6 (the chord knee): fewer leaves, 0.78 dB lower at zoom 1.
- Threshold 2 or 3: under 0.3 dB more for 250 to 380 more leaves.
- Level-4 stride 8: 3× cheaper on the CPU, 0.8 dB lower at zoom 1.

## GPU measurements (adaptive-blocks task 12; status stays Proposed)

Full tables and setup: `docs/current-state.md`, section "adaptive-blocks task 12".
AMD RDNA2, Chrome 157, Windows 11, 256x256 greyscale crops, one run per row.

- **Threshold 4 holds on the GPU path.** GPU adaptive PSNR equals the CPU study
  on tetons-snake-river and dresden-zwinger (z1 35.46 and 26.43 dB, z2 30.17 and
  18.91 dB) and is 0.3 to 0.4 dB lower on hine-scout-troop (37.19 vs 37.51 z1,
  30.65 vs 31.07 z2); the cause of that gap is not established.
- **Level 4 stride (Q1) stays 4.** GPU adaptive encode is 257 to 335 ms at 256x256
  and 3.0 s at 512x512 for photos, with 14 to 22 unresolved blocks at 256 and 128 at
  512. That is not the high unresolved fraction that would trigger the stride 8
  remedy. Level 4 is the largest share of device time (130 of 196 ms on tetons 256).
- **Workgroup 128 at size 16 and the GPU blend:** the live sweep (four grids plus
  blend, 8 iterations per update) has a median `step` of 19 to 23 ms at 256x256 and
  27.5 ms at 512x512, so 26 to 41 updates per second with readback and draw. WG 128
  at size 16 was not compared with other sizes (not measured).
- **Overlap gain is small and expensive on the GPU too:** +0.06 to 0.28 dB (z1) over
  single-grid at threshold 4, for 3.2 to 7.2 s of encode at 256x256 (host refit of
  four grids dominates) and 42 s at 512x512. Overlap is therefore not an
  interactive encode; it suits a one-off encode with progress shown.
- **Slow case, measured:** a repeating synthetic image takes 32.8 s on the GPU
  adaptive path (all blocks unresolved, host refit) against 17.0 s on the CPU
  quadtree. A flat synthetic image takes 0.84 s.
- **Honesty:** bicubic still scores higher than every fractal variant at zoom 2
  on all three photos (CSV: 33.54, 21.92, 36.02 dB against 30.17, 18.91, 30.65 dB
  on the GPU path). The zoom invents detail.
- Not measured: other GPUs, colour, zoom above 2, real flat photographs, repeated runs.
