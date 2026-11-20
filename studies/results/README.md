# Study results

`confidence.csv` holds one row per range block from the confidence study
(`pnpm study`, `studies/confidence.ts`). The column order is fixed by
`CSV_COLUMNS` in `studies/confidence.ts` (confidence-study R2.1, R2.4):

```
image,k,blockIndex,x,y,collageRms,localVariance,trueRms,bicubicRms,startValue,iterations
```

It is currently **header-only**: the pipeline measures zoom `k > 1`, and the
author-owned zoom>1 path in `src/core/decoder.ts` (learning track L2) is not
implemented yet, so every `(image, k)` is skipped as `pendingDecoder` and no
rows are produced. The file is committed so the path exists and is git-tracked;
`pnpm study` will regenerate it with real per-block rows once the author's
zoom>1 decoder lands.
