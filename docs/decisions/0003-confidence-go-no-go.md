# 0003: Confidence heat-map: evidence mixed, not shipped

**Status:** Accepted (author, 2026-11-28; recorded late, after the pivot made it moot)

## Context

The original design (brief §5.5, decision 0002) planned a per-block confidence heat-map: the
RMS collage error of each block, offered as a prediction of where the zoom is wrong. The
riskiest assumption was that this beats a trivial baseline, local variance (textured blocks are
harder for any method). The confidence study (M2, `pnpm study`) tested it: 24 public-domain
512×512 greyscale photos, 30,720 blocks, shrink k×, encode, zoom k× back, and compare each
block's collage error and local variance with its true error against the original (Spearman
rank correlation). Intervals come from resampling whole images, because blocks within one photo
are correlated.

## Result

| Zoom | Collage error vs true error | Local variance vs true error | Gap (collage − variance) | Photos where collage wins |
|---|---|---|---|---|
| 2× | 0.988 | 0.951 | +0.037 [+0.022, +0.053] | 21 of 24 |
| 4× | 0.954 | 0.956 | −0.001 [−0.017, +0.013] | 15 of 24 |

At 2× the collage error is a better predictor than variance. At 4× it is no better. With only
8 images, 4× had looked like a narrow win (+0.019); the other 16 images, chosen by a rule fixed
before seeing results, removed it.

## Decision

**The evidence is mixed, so the heat-map is not shipped.**

- The confidence heat-map stays out of scope, as decision 0005 already set. The product claims
  nothing about where the zoom is accurate.
- The study stays in the repository (`studies/`, `studies/results/confidence.csv`) as a
  measured result. It may be quoted as: collage error predicts the true error better than
  texture at 2×, and not at 4×.
- No product copy, README or video line may say the collage error "tells you where to trust
  the zoom". The zoom's honesty rule (it invents detail and is less accurate than bicubic) is
  unchanged.

## Consequences

- Decision 0003 no longer gates anything; the `confidence-study` spec's task 9 is closed.
- The code (`src/core/confidence.ts`, `metrics.ts` `spearman` and `localVariance`) remains and
  is tested, in case a later version revisits the heat-map with a 2×-only claim.
- Reversible: a heat-map limited to 2× would be supported by this evidence and could be added
  later without changing the codec.
