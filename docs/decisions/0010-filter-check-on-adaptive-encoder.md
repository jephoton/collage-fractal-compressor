# 0010: Filter check on the adaptive (quadtree) encoder

**Status:** Accepted (author, 2026-11-27). Its shipping advice was applied in
[0012](0012-product-effects-and-animation.md) (abstraction cut).

## Context

Decision 0005 and the `current-state.md` finding "Effects vs pixel filters" came
from throwaway CPU checks on a fixed 8×8 encoding. Spec `effects` task 16 repeats
the check on the real encoder (`encodeQuadtree`, default parameters) with
`pnpm study:filters` (`studies/filtercheck.ts`, `studies/filters.ts`, output
`studies/results/filters.csv`). Question: can a plain pixel filter, fitted to the
effect's own output, reproduce the effect? If not, the effect is something only the
fractal code does.

## Method

Photos `tetons-snake-river`, `dresden-zwinger`, `hine-scout-troop`; 256×256
greyscale centre crops. Baseline P is the untouched `decodeReal` (12 iterations
from mid-grey). Each effect output T is decoded the same way from the same
encoding with `composeSO` and `composeIsos`. Settings: dream λ = 1, abstraction
λ = −0.75, negative t = 0.85, kaleidoscope e = 4 (shimmer not tested).
Competitors, each fitted to T from P: a tone curve plus 7×7 kernel (`tone+k`),
a per-leaf affine fit on the encoder's own leaf grid (`leafAl`), and the same on a
grid shifted by half a block (`leafSh`). Claim rule (R13.6): "only the fractal code
does this" holds only if, on every photo, the best competitor gains under 3 dB over
the baseline and stays under 30 dB.

## Numbers (PSNR in dB against the effect output; run took 56 s)

| Effect | Photo | Baseline | tone+k | leafAl | leafSh | Gain of best |
|---|---|---|---|---|---|---|
| dream | tetons | 26.43 | 27.09 | 32.32 | 28.23 | 5.89 |
| dream | dresden | 20.67 | 21.98 | 27.71 | 22.57 | 7.04 |
| dream | hine | 20.43 | 20.80 | 24.25 | 21.76 | 3.82 |
| abstraction | tetons | 32.30 | 37.16 | 52.31 | 36.76 | 20.01 |
| abstraction | dresden | 19.94 | 25.12 | 40.39 | 24.90 | 20.45 |
| abstraction | hine | 29.29 | 31.81 | 49.28 | 32.42 | 19.99 |
| negative | tetons | 27.72 | 30.79 | 36.26 | 31.14 | 8.54 |
| negative | dresden | 15.50 | 18.76 | 24.39 | 19.37 | 8.89 |
| negative | hine | 23.78 | 25.45 | 33.19 | 26.36 | 9.42 |
| kaleidoscope | tetons | 28.25 | 30.93 | 32.49 | 30.21 | 4.24 |
| kaleidoscope | dresden | 15.86 | 18.51 | 20.76 | 18.10 | 4.90 |
| kaleidoscope | hine | 24.54 | 25.94 | 29.22 | 26.30 | 4.68 |

## Verdict per effect (claim rule)

All four effects are `filter-reproducible` by the rule, because the best competitor
gains 3.8 to 20.5 dB (more than 3 dB) on every photo.

- **Abstraction:** a block filter. The leaf-grid fit reaches 40 to 52 dB; a grid
  shifted by half a block (`leafSh`) falls to 25 to 37 dB, so the match depends on
  knowing the encoder's block layout.
- **Detail negative:** mostly a block filter (leaf-grid fit 24 to 36 dB).
- **Kaleidoscope:** leaf-grid fit 21 to 32 dB, gains 4.2 to 4.9 dB. Weakest filter
  match of the four after dream, and the gain is small in absolute terms.
- **Dream λ = 1:** gains 3.8 to 7.0 dB, higher than the 3 dB threshold, so the
  strict claim is not supported. The best competitor ranges from 24.3 to 32.3 dB;
  it is under 30 dB on dresden and hine and above it on tetons. The earlier fixed 8×8 numbers (0.7 to 1.7 dB gain) are not comparable:
  they used a different encoding and a different competitor set.

## Limits of the sample (R13.7)

Three photos, one centre crop each, greyscale, one encoder setting, 12 iterations
from mid-grey, one setting per effect, shimmer untested. The competitors are fitted
to the effect output itself, so they are an optimistic bound for a filter: a user
cannot know that fit in advance. `leafAl` also uses the encoder's own leaf layout.
The overlapped decode (`--overlap`) was not run. Do not generalise beyond this sample.

## Input for `product-ui` (KIV outcome)

- Do not claim "only fractal code can do this" for any of the four effects. Claim
  what is true: real time, no model download, stable frame to frame.
- Abstraction and detail negative are the most filter-like. They fit the author's
  KIV note (unremarkable); cheapest to drop from the shipped UI. Flags already exist
  (`EFFECTS_ENABLED`, `controlsFor`).
- Dream and kaleidoscope are the effects with the weakest filter match, so they are
  the ones worth keeping prominent. This is a statement about the sample above, not
  about quality.

## Consequences

- `docs/current-state.md` keeps the 8×8 numbers labelled as the throwaway; this
  decision's numbers are the quotable ones.
- README and product copy are not changed with these numbers.
