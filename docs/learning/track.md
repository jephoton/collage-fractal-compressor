# Learning track (author-owned work)

The point of this project for its author: learn GPU programming and shaders.
These exercises are done **by hand**. Kiro builds everything around them; the
`gpu-tutor` custom agent (and Claude) help with hints and checking, never answers.

Order matters: each exercise unblocks Kiro work or builds on the last one.

## L1. Derive the fit (paper, now)

Unblocked immediately. Do it before reading anything else about it.

Range pixels b₁…bₙ, shrunk domain pixels a₁…aₙ. Minimise E = Σ(s·aᵢ + o − bᵢ)².

1. Set ∂E/∂s = 0 and ∂E/∂o = 0.
2. Solve for s and o using only n, Σa, Σb, Σab, Σa².
3. Expand E using only those sums and Σb².
4. When is the denominator of s zero? What does that block look like?

**Check:** compare with `fit.ts` once Kiro writes it (its brute-force property
test confirms the maths), or ask `gpu-tutor` to check your working.

## L2. Write the CPU decoder (`src/core/decoder.ts`)

Unblocked when Kiro finishes `isometry.ts`, `fit.ts`, the decoder stub and
`decoder.test.ts` (spec `core-codec`).

- Inputs: an `Encoding`, a start image, zoom k, iteration count.
- Each iteration: for every transform, read its domain from the **previous**
  image, average 2×2, apply the isometry, s·v + o, clamp, write the range into
  the **next** image. Swap.
- Done when `pnpm test` passes, including the contraction-bound property.
- Questions to answer afterwards: why two buffers and not one? What changes at zoom k?

## L3. Read `search.wgsl` (with `gpu-tutor`)

Unblocked when Kiro finishes spec `gpu-encoder`.

Annotate a copy (or answer aloud) until you can explain:
- workgroup size, and which invocation handles which domains;
- what's in workgroup memory, its size, and why the range is stored 8 times;
- every `workgroupBarrier()` and what goes wrong without it;
- the tree reduction and the tie-break;
- why only Σab is in the inner loop.

Optional experiment: change the workgroup size (64/128/256) and the domain
stride, measure encode time, and explain the results.

## L4. Write the decode shader (`src/gpu/shaders/decode.wgsl`)

Unblocked: Kiro finished the host code and self-test for spec `gpu-decoder`
(the host uses storage buffers, not textures).

You have done this on the CPU (L2); now the same thing with one invocation per
output pixel:
- find this pixel's transform (range-map buffer);
- map the pixel through the inverse isometry into the domain;
- average 2×2 from the previous iterate, s·v + o, clamp, store.

Concepts you'll meet: `@builtin(global_invocation_id)`, bounds checks for
partial workgroups, `textureLoad`/`textureStore` (or storage buffers),
ping-pong bind groups. Done when `pnpm shaders:check` and `/selftest` pass
(GPU vs CPU ≤ 1 grey level).

## L5. Explain it (before recording the video)

Answer without notes: the self-check questions in brief §5.6, plus:
- Why is the encoder a good fit for a GPU and the CPU struggles?
- What exactly does the provenance arrow show, and why is it true by construction?

## Progress

| Exercise | Status | Notes |
|---|---|---|
| L1 | done | s, o derived and checked; E expanded; flat-domain case (s = 0, o = mean b). Revisit: which sums are reusable, and why only Σab changes with the isometry |
| L2 | done | CPU decoder body written by hand; all decoder tests pass (gradient ~51.6 dB from mid-grey, 12 iters). Two buffers so each sweep reads a frozen previous image; s/o/iso-map precomputed per transform since they're constant across iterations. Extended to integer zoom k: canvas ×k, start enlarged by pixel repeat, origins/sizes/iso-map scaled by k, s/o unchanged. A zoom-2 probe found three bugs before it passed: `prev` sized to the start image, enlarge loop reading and writing swapped, domain size not scaled. Doc comment still to update |
| L3 | unblocked | Read `src/gpu/shaders/search.wgsl` with the `gpu-tutor` agent. Its comments are linted by `src/gpu/shaders/search-comments.test.ts` (workgroup memory, barriers, reduction, tie-break, why finalists are re-ranked on the host). |
| L4 | unblocked | Write the body of `decode_step` in `src/gpu/shaders/decode.wgsl`; read its comment block first. The host provides the bindings 0–5 (params, range map, transforms, s/o, `prev`, `next`), ping-pong between the two image buffers, and pre-fills `next` with the sentinel −1. Check with `pnpm shaders:check`, then `pnpm test:gpu`: decode cases switch from WAITING to real once every pixel is written; an incomplete body keeps them WAITING. Start with `decode-16-z1-identity` (16×16, zoom 1). Answer key for the coordinate maths: `isoSourceCoord` in `src/gpu/decodelayout.ts` and `sourceCoord` in `src/core/isometry.ts`. `gpu-tutor` gives hints. |
| L5 | not started | |
