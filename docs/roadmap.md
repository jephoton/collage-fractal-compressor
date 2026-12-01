# Milestone roadmap

Relative order only, no dates. The one fixed date is the external deadline:
**Kiroween 2026 submission, 4 December 2026, 2:00 PM PT.**

Sources: brief §10 (original plan), [decision 0005](decisions/0005-living-photo-pivot.md)
(re-cut after the living-photo pivot) and [decision 0007](decisions/0007-colour-milestone.md)
(colour becomes M6b). Details of each finished spec are in [current-state.md](current-state.md).

**Keep this file current:** update the status column when a spec or milestone closes, and
record any re-cut here and in a decision record.

| Milestone | Spec | Depends on | Done when | Status |
|---|---|---|---|---|
| M0 Scaffold, image utils, metrics, fast-check harness | `core-codec` | none | `pnpm test` runs; first properties pass | Done |
| M1 CPU reference codec, 8×8, greyscale (author writes the decoder body) | `core-codec` | M0 | Decode from mid-grey reaches the pinned PSNR | Done |
| M2 Confidence study (CPU) | `confidence-study` | M1 | Correlation table vs the variance baseline; go/no-go recorded | Done (decision 0003 Accepted 2026-11-28: evidence mixed, heat-map not shipped) |
| M3 GPU encoder | `gpu-encoder` | M1 | Oracle passes; CPU vs GPU timings recorded | Done |
| M4 GPU decoder (author writes `decode.wgsl`), zoom, editable s/o, warm start | `gpu-decoder` | M3 | GPU vs CPU decode ≤ 1 grey level; a slider re-decodes live | Done |
| M5 Adaptive blocks and overlapped grids | `adaptive-blocks` | M3, M4 | Quadtree properties pass; overlapped decode removes the grid | Done (decision 0008 Accepted) |
| M6 Effects: dream slider, infinite zoom, detail negative, kaleidoscope, shimmer, optional inspector | `effects` | M4, M5 | Effects interactive on a 512×512 photo | Done (decisions 0009, 0010 Accepted; by-eye Q3, Q4 open) |
| M6b Colour (4:2:0, three planes) | `colour` | M6 | Colour photos play live on the GPU and the CPU path | Done (decision 0011 Accepted) |
| M7a Product UI: one-page flow, accessibility, CPU-fallback notice, "How it works" section on the homepage | `product-ui` | M6, M6b | The flow in `.kiro/steering/product.md` works end to end | Done (decision 0012 Accepted; Q3: keep 512, decided 2026-11-27) |
| M7b Deploy | `deploy` | M7a | Public URL | Done (Vercel, `vercel.json`; https://collage-fractal-compressor.vercel.app, 2026-11-28) |
| M8 Video and Kiro write-up | none | M7b | Submitted before the deadline | In progress (script drafted in `docs/video-script.md`; README rewritten; Devpost text and thumbnail prepared 2026-11-28; recording and L5 outstanding) |

**Cut line:** M0 to M6 in greyscale with a plain UI is a valid submission. M6b (colour) is
above the cut line and is done.

## Checkpoints

- ~~**After M7a:** decide which effects ship.~~ Decided in 0012: abstraction is cut; detail
  negative, kaleidoscope and shimmer ship, and every effect can animate. The encode stays at
  512 with the adaptive encoder (2.8 to 7.7 s measured; author, 2026-11-27).
- **After M7b:** the README and video quote only measured numbers, with the GPU, browser and
  image type (product honesty rules).

## Author track

The learning exercises run alongside the milestones; status is in
[learning/track.md](learning/track.md). L1 to L4 are done. L5 (explain it without notes)
should be done before M8 (video).

## Open author decisions

The by-eye judgement of kaleidoscope order
and shimmer amplitude (effects Q3, Q4, recorded in 0009). Decisions 0008 to 0011 were accepted
on 2026-11-27. L5 is done with the author's guidance during M8.
