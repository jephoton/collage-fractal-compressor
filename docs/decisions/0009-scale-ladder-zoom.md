# 0009: Zoom beyond memory is a scale ladder

**Status:** Proposed. The author accepts or amends it, and records the by-eye
outcomes of Q3 and Q4 (see below), which this run could not judge.

## Context

The `effects` seed asked for "decode only the visible region at the needed scale".
The fixed point at scale K is not local: a range block reads a domain anywhere in the
photo, so the dependency set of a visible region reaches the whole canvas, and the
full canvas at 16× does not fit default WebGPU limits (decision 0004, `gpu-decoder`
D11). Design D1 of the spec compares four options.

| Option | Exact fixed point | Memory | Per-pixel cost | Shader change |
|---|---|---|---|---|
| A. Full canvas at zoom k, crop | yes | 4·W·H·k² bytes × 3 buffers; 8× is the limit | n/a | none |
| B. Recursive gather from a coarse seed, J levels | approximate | none | 4^J | new shader |
| **C. Scale ladder from the Base_Image** | no (defined, measured) | one output buffer | L reads | new shader |
| D. Viewport offset inside `decode.wgsl` | approximate | window | iterations × window | author-owned change |

## Decision

Option C. Let M_k be the image at scale k. Define M_2k := W_2k(enlarge₂(M_k)): one
application of every block map at scale 2k to the pixel-repeated M_k. A fine pixel p
in range block R with transform (D, iso, s, o) then reads exactly one coarse pixel:

```
M_2k(p) = clamp( s · M_k( dx·k + sx , dy·k + sy ) + o )
```

Chaining L steps from the Base_Image gives a pixel at scale 2^L from one Base_Image
read. `ZOOM_MAX` = 1024 (L ≤ 10). Implemented in `src/core/ladder.ts` (reference),
`src/gpu/shaders/ladder.wgsl` and `src/gpu/ladder.ts`. `decode.wgsl` is not changed
and stays the engine of the Base_Image and of the "how it works" scrubber.

## Measured difference from the iterated decode (task 15.1)

`pnpm study:ladder` (`studies/ladderstudy.ts`, `studies/results/ladder.csv`): three
photos, 256×256 greyscale crops, default quadtree. The crop is box-downsampled by K,
encoded, then zoomed K× two ways (ladder; iterated decode, 12 iterations from mid-grey)
and compared with the original crop and with bicubic.

| Photo | K | Ladder vs iterated (dB) | Ladder vs original (dB) | Iterated vs original (dB) | Bicubic vs original (dB) |
|---|---|---|---|---|---|
| tetons-snake-river | 2 | 78.0 | 30.17 | 30.17 | 33.54 |
| tetons-snake-river | 4 | 88.1 | 27.79 | 27.79 | 29.82 |
| tetons-snake-river | 8 | 87.8 | 25.61 | 25.61 | 27.86 |
| dresden-zwinger | 2 | 58.8 | 18.91 | 18.91 | 21.92 |
| dresden-zwinger | 4 | 55.1 | 15.84 | 15.84 | 17.97 |
| dresden-zwinger | 8 | 64.0 | 14.23 | 14.23 | 15.67 |
| hine-scout-troop | 2 | 111.6 | 31.07 | 31.07 | 36.02 |
| hine-scout-troop | 4 | 68.5 | 25.76 | 25.77 | 29.85 |
| hine-scout-troop | 8 | 78.7 | 21.98 | 21.98 | 25.36 |

In this sample the ladder and the iterated decode agree to at least 55 dB, and their
accuracy against the original is equal to two decimals. Bicubic beats both by 1.4 to
5.0 dB, so the honesty line stays: the zoom invents detail and is less accurate than
bicubic. Limits: three photos, K ≤ 8 (above that the iterated decode does not fit, so
there is no comparison), greyscale, one encoder setting, CPU.

GPU cost (effects task 15.3, `current-state.md`): the ladder pass alone at
1024×1024 output takes a median 3.2 ms (L = 0), 5.2 ms (L = 5) and 4.3 ms (L = 10) on
AMD RDNA 2, Chrome 157. One machine, one session.

## Question outcomes (design "Open questions")

- **Q1 (ladder for every zoom above 1): keep.** Measured difference to the iterated
  decode is negligible where both exist, so there is no visible jump between two
  definitions.
- **Q2 (ZOOM_MAX 1024): keep.** The UI states the maximum. The ladder at L = 10 costs
  4.3 ms median at 1024×1024.
- **Q3 (kaleidoscope order and default) and Q4 (shimmer amplitude and rate): not
  decided.** They are judged by eye on `/viewer`; no one has recorded a judgement.
  Defaults stay: `iso′ = compose(e, iso)`, e = 4; amplitude 0.5, 0.5 Hz, cap 1 Hz, off by
  default. Open item for the author.
- **Q5, Q6, Q8, Q9: unchanged defaults.** Photo-plane means, sign(0) = 0, single-grid
  adaptive encoding on the live path, 16.7 ms budget.
- **Q7 (claim thresholds 3 dB and 30 dB):** used as written in
  [decision 0010](0010-filter-check-on-adaptive-encoder.md); every effect fails the
  "only fractal code does this" rule.

## If the author wants option D later

Add an origin offset and a canvas-size parameter to `DecodeParams` and subtract the
origin when indexing `rangeMap`, `prev` and `next` in `decode.wgsl`. This spec does
not require it and does not do it.

## Consequences

- Zoom above 1 is a defined construction, not the converged fixed point at that scale.
  UI and README text must not call it the fixed point.
- The inspector (`inspectPixel`) reports the first-level block of the ladder walk.
