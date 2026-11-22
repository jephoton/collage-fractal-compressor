# Current state

## Goal

Kiroween 2026 hackathon entry (Devpost), **Resurrection** category. Built with
Kiro; public GitHub repo with `/.kiro` at its root. Deadline: **4 December
2026, 2:00 PM PT** (Kiro credit requests by 1 December). Judging: potential
impact, technological implementation (Kiro usage), design, innovation,
presentation. Rule details came from third-party summaries and the pasted
judging criteria; check the official Devpost rules page.

## The project

**Collage: zoom into any photo and see where every new pixel came from.**
Fractal image coding revived on WebGPU, with provenance and confidence for
every invented detail. Learning goal: GPU programming and shaders.

- Design: [briefs/fractal-webgpu.md](briefs/fractal-webgpu.md) (v2, single focus)
- Map: [architecture.md](architecture.md)
- Decisions: [0001](decisions/0001-choose-fractal-webgpu.md) (choose fractal),
  [0002](decisions/0002-single-focus-transparent-zoom.md) (single focus)

## Status

- **Spec `core-codec`: COMPLETE (tasks 1–9).** 47 tests pass, `pnpm typecheck`
  clean. The author implemented the decoder body (L2); gradient decode reaches
  ~51.6 dB from mid-grey in 12 iterations, PSNR pinned at ≥ 45 dB.
  - `src/core/`: `image.ts` (planes, 2× box downsample, BT.601 colour),
    `isometry.ts` (8 symmetries as index maps), `fit.ts` (least-squares +
    quantisation + error, dequantiseS/O), `metrics.ts` (MSE/PSNR/RMS),
    `encoder.ts` (CPU reference encoder + data model), `decoder.ts`
    (**author-owned body, implemented**).
  - Toolchain: pnpm + Vite 8 + Vitest 5 + fast-check 4, strict TS (ESM).
- **Spec `confidence-study` (M2): tasks 1–8 done; task 9 (author's go/no-go
  decision) and task 10 (close-out) outstanding.** 112 tests pass, typecheck
  clean.
  - `metrics.ts` gained `spearman` and `localVariance`; `studies/` holds the
    pipeline (`confidence.ts`), CSV, bootstrap summary (`summarize.ts`), helper
    libs and the `pnpm study` entrypoint (`run.ts`).
  - The author extended `decoder.ts` to integer zoom k (needed by the study).
  - Study images: 24 public-domain 512×512 greyscale crops in `test-images/`
    (8 hand-picked, 16 by a fixed selection rule), sources in `SOURCES.md`.
  - **Study result (not yet a recorded decision).** 30,720 blocks. Intervals
    below come from resampling whole images, which `pnpm study` now does by
    default (block resampling made the intervals 3–10× too narrow).
    - k=2: collage 0.988 vs variance 0.951; gap +0.037 [+0.022, +0.053];
      collage better on 21 of 24 images. Supports the claim.
    - k=4: collage 0.954 vs variance 0.956; gap −0.001 [−0.017, +0.013];
      collage better on 15 of 24. No advantage over texture.
    - With 8 images, k=4 looked like a narrow win (+0.019); the extra 16
      removed it.
- Git: initialised on `main`; public repo pushed at
  https://github.com/jephoton/collage-fractal-compressor (as `jephoton`), with
  `.kiro/` tracked from the first commit. Root also has `.gitignore`, `README.md`
  and `LICENSE` (MIT © Jethro Tan).
- Kiro setup, verified inside Kiro on 2026-11-19:
  - Steering: `.kiro/steering/` (product, tech, structure, collaboration, gpu)
  - Hooks: `.kiro/hooks/` (guard-author-owned, wgsl-validate, core-tests,
    usage-journal); scripts in `scripts/hooks/`.
    - `guard-author-owned` **verified**: stub creation of `src/core/decoder.ts`
      allowed; editing its body blocked (exit 2, "waiting for author"). It also
      intercepts the delete tool, so its matcher was widened to
      `write|str_replace|append|delete` and the `.kiro/allow-author-edits`
      override is required to remove a stub.
    - `wgsl-validate`: not yet exercised (no `.wgsl` files yet).
    - `core-tests`, `usage-journal`: active (scaffold landed; `pnpm test` runs).
  - Custom agents: `.kiro/agents/` (gpu-tutor, shader-reviewer) — loaded, not yet used.
  - MCP: `.kiro/settings/mcp.json` (Playwright with Chrome) — not yet exercised.
- Kiro run guide: [kiro/handoff.md](kiro/handoff.md); paste-ready prompts:
  [kiro/prompts.md](kiro/prompts.md); spec inputs:
  [kiro/spec-seeds.md](kiro/spec-seeds.md); write-up journal:
  [kiro/usage-journal.md](kiro/usage-journal.md).
- Author learning track: [learning/track.md](learning/track.md). L1 (derivation)
  and L2 (CPU decoder body, now with integer zoom k) done. L3 (read `search.wgsl` with `gpu-tutor`)
  unblocks when the `gpu-encoder` spec lands.
- Setun-K brief parked for after the hackathon: [briefs/setun-bitnet.md](briefs/setun-bitnet.md).

## Next step

1. ~~git + public repo~~, ~~guard hook check~~, ~~`core-codec` (tasks 1–9)~~ done.
2. **Finish `confidence-study` (M2).** Author reviews the study numbers above
   and writes `docs/decisions/0003-…` (task 9); then Kiro runs task 10
   (close-out). Then start spec `gpu-encoder` (M3), which unblocks L3.
3. Still outstanding from handoff §0: check the official Devpost rules,
   `cargo install naga-cli` (needed from M3; hooks warn-and-skip without it),
   confirm Chrome for Playwright MCP. Kiro credits: request submitted, current
   balance sufficient.

## Known findings

- `guard-author-owned` intercepts deletions as well as writes; matcher widened
  accordingly. Removing an author-owned stub needs the `.kiro/allow-author-edits`
  override, deleted afterwards.
- `core-tests` runs the full Vitest suite on every `src/core` save (180s
  timeout). Revisit scoping/timeout if it gets slow as properties accumulate.
- The decoder's doc comment (author-owned file) still says k > 1 throws and
  names the parameter `k`; the code handles integer zoom ≥ 1. Author to update.
- `studies/results/confidence.csv` is ~3.5 MB (30,720 rows). Fine to track, but
  it grows with images and factors; revisit if more are added.
- Study timing: `pnpm study` takes ~145 s on the 24 images (CPU, k = 2 and 4).
- A fast-check property surfaced that the encoder needs images ≥ 2× the range
  size (an 8×8 image has no 16×16 domain); `encodePlane` throws "no domains fit"
  with a clear message, and a unit test pins that behaviour.
- `decoder.test.ts` auto-detects the author-owned stub (catches "not
  implemented") and skips the 4 behaviour tests so the suite stays green; they
  activate the moment the body is implemented. No manual toggling needed.

## gpu-encoder: open findings from the task 12 shader review

- **High (design change, not fixed):** default is one dispatch and one submit
  per encode (`encoder.ts` `planDispatches`); no default `maxRangesPerDispatch`
  guards the Windows GPU watchdog. Not reachable today (device limits only
  allow up to 512×512; timing-512 device part ≈ 172 ms). Decide a default cap
  and separate submits before raising the size limit.
- **Medium (open):** flat, gradient, tiled and near-flat images are 89–100 %
  "unresolved"; each goes to the exact host scan, which equals CPU `encodeGrey`
  work. After building the domain pool once per encode, constant-256 host
  ≈ 3.45 s vs CPU 1.8 s. The GPU path is slower than the CPU on such images.
  Fixing it needs exact-tie handling or a changed completeness rule (design D11).
  State the unresolved fraction beside any benchmark.
- **Low (open):** `saaMaxOf` and `lazyPool` each recompute shrunk domains;
  pool memory is ~400 B per domain with no guard; `Params.dispatchX` is packed
  but unused by the shader; downsample dispatch is not clamped to the
  per-dimension workgroup limit (unreachable at current sizes).

## Known risks / open questions

- Hook trigger names and custom-agent fields follow Kiro's docs as of
  November 2026 but haven't been loaded in Kiro yet.
- The confidence heat-map depends on the M2 study; provenance does not.
- Steering references the whole brief; narrow it if credit use is high.
- Study images are recorded in SOURCES.md; hero photos for the UI still need choosing.
- The study uses 8 greyscale crops. Strong correlations for both predictors
  partly reflect that blocks with more detail are harder for any method; the
  margin between collage and variance is what supports the claim.
