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
| M2 Confidence study (CPU) | `confidence-study` | M1 | Correlation table vs the variance baseline; go/no-go recorded | Study run. Author's decision 0003 is still open; it no longer gates the product (0005) |
| M3 GPU encoder | `gpu-encoder` | M1 | Oracle passes; CPU vs GPU timings recorded | Done |
| M4 GPU decoder (author writes `decode.wgsl`), zoom, editable s/o, warm start | `gpu-decoder` | M3 | GPU vs CPU decode ≤ 1 grey level; a slider re-decodes live | Done |
| M5 Adaptive blocks and overlapped grids | `adaptive-blocks` | M3, M4 | Quadtree properties pass; overlapped decode removes the grid | Done (decision 0008 Proposed) |
| M6 Effects: dream slider, infinite zoom, detail negative, kaleidoscope, shimmer, optional inspector | `effects` | M4, M5 | Effects interactive on a 512×512 photo | Done (decisions 0009, 0010 Proposed) |
| M6b Colour (4:2:0, three planes) | `colour` | M6 | Colour photos play live on the GPU and the CPU path | Done (decision 0011 Proposed) |
| M7a Product UI: one-page flow, accessibility, CPU-fallback notice, "how it works" drawer | `product-ui` | M6, M6b | The flow in `.kiro/steering/product.md` works end to end | **Next** |
| M7b Deploy | `deploy` | M7a | Public URL | Not started |
| M8 Video and Kiro write-up | none | M7b | Submitted before the deadline | Not started |

**Cut line:** M0 to M6 in greyscale with a plain UI is a valid submission. M6b (colour) is
above the cut line and is done.

## Checkpoints

- **After M7a:** decide which effects ship. Decision 0010's filter check found abstraction and
  detail negative the most filter-like. Decision 0011 leaves the chroma switch defaults open.
- **After M7b:** the README and video quote only measured numbers, with the GPU, browser and
  image type (product honesty rules).

## Author track

The learning exercises run alongside the milestones; status is in
[learning/track.md](learning/track.md). L1 to L4 are done. L5 (explain it without notes)
should be done before M8 (video).

## Open author decisions

0003 (confidence go/no-go), 0008 (adaptive parameters), 0009 (scale ladder), 0010 (filter
check), 0011 (colour and chroma switches).
