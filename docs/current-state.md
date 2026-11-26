# Current state

## Goal

Kiroween 2026 hackathon entry (Devpost), **Resurrection** category. Built with
Kiro; public GitHub repo with `/.kiro` at its root. Deadline: **4 December
2026, 2:00 PM PT** (Kiro credit requests by 1 December). Judging: potential
impact, technological implementation (Kiro usage), design, innovation,
presentation. Rule details came from third-party summaries and the pasted
judging criteria; check the official Devpost rules page.

## The project

**Collage: drop in any photo and watch it dream, live, with no AI model.**
Fractal image coding revived on WebGPU as a real-time "living photo" (dream
slider, infinite zoom). Pivoted from the provenance checker by
[decision 0005](decisions/0005-living-photo-pivot.md). Learning goal: GPU
programming and shaders.

- Design: [briefs/fractal-webgpu.md](briefs/fractal-webgpu.md) (v2, single focus)
- Map: [architecture.md](architecture.md)
- Decisions: [0001](decisions/0001-choose-fractal-webgpu.md) (choose fractal),
  [0002](decisions/0002-single-focus-transparent-zoom.md) (single focus, superseded),
  [0004](decisions/0004-gpu-encoder-precision.md) (GPU precision),
  [0005](decisions/0005-living-photo-pivot.md) (living-photo pivot)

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
- **Spec `gpu-encoder` (M3): COMPLETE (tasks 1–13).** `pnpm test`: 24 files,
  223 tests pass. `pnpm typecheck` clean. `pnpm shaders:check`: `downsample.wgsl`,
  `stats.wgsl`, `search.wgsl` valid (naga 30.0.2). `pnpm test:gpu`: 2 Playwright
  tests pass (42 `/selftest` cases plus forced fallback), ~1 min, headed Chrome.
  `pnpm build` runs clean. Decision: [0004](decisions/0004-gpu-encoder-precision.md).
  - `src/gpu/`: `device.ts` (adapter, limits, error scopes, fallback codes),
    `layout.ts` (domain grid, dispatch plan), `buffers.ts` (limits, packing),
    `candidate.ts` (order, top-4 merge), `fitmirror.ts` (f32/f64 fit mirror, ε
    bound), `refit.ts` (host exact refit, completeness check, exact scan),
    `oracle.ts`, `auto.ts` (`encodeAuto`, CPU fallback), `encoder.ts` (passes,
    readback), `shaders/` (`downsample`, `stats`, `search`).
  - Hardware: AMD RDNA 2 (adapter reported as amd / rdna-2), Chrome 157, Windows.
  - Oracle: every case has worst gpuErr/cpuErr = 1, 0 blocks on the absolute
    allowance, 0 differing blocks (GPU exact error equals CPU best in every
    block). Exact-tie cases (constant, tiled-8) pick domain 0 (iso 0 for constant).
  - Timings: timing-512 (smooth-noise 512×512, seed 5120): GPU 315 ms (host part
    131 ms) vs CPU `encodeGrey` 31.7 s, 0 unresolved blocks. 256×256 noise: GPU
    ~80 ms vs CPU ~1.9 s. Real study photos at 256×256: 0–4 % unresolved, GPU
    106–394 ms vs CPU 1.6–2.2 s.
  - Accepted by the author: centred-moment error evaluation (D3), top-4
    finalists with host f64 re-rank and ε completeness check (D11), oracle bound
    unchanged at 1e-4 relative + 1e-2 absolute (D6).
  - Weakness: flat, gradient, tiled and near-flat images are 88–100 %
    unresolved (see Known findings).
- **Spec `gpu-decoder` (M4): COMPLETE (tasks 1–10; task 7 written by the author).**
  `pnpm test`: 29 files, 288 pass, 20 skipped. `pnpm typecheck` clean.
  `pnpm shaders:check`: 4 shaders valid (naga 30.0.2). `pnpm test:gpu`: 2/2 pass
  (~34 s) on AMD RDNA 2, Chrome 157, Windows 11; the first Playwright test runs
  the 42 encoder cases plus 13 decode cases. Decode timings (live-slider smoke
  check, 512×512, m = 8): `step(8)` median 6.2 to 6.6 ms, input-to-draw median
  15.0 to 15.5 ms (~65 updates/s); details under Known findings.
  - `src/core/realdecode.ts`, `synthetic.ts`: real-valued CPU reference; Property 1
    shows exact equality with the author's `decode()` ([decision 0006](decisions/0006-real-valued-decode-reference.md), Accepted).
  - `src/gpu/decodelayout.ts` (Properties 6–11), `src/gpu/decoder.ts`
    (`GpuDecoder`, `decodeGpu`, `probeDecodeShader`, fake-device tests).
  - `src/gpu/shaders/decode.wgsl`: body written by the author (commit 2dc4eef),
    plus `decode-contract.test.ts`.
  - `/selftest`: 13 decode cases, `env.decodeShader = "implemented"`, all pass.
  - Accepted by the author: decision 0006 defaults, closed-form isometry switch,
    storage buffers, 8×8 workgroups, exact Property 1. Viewport, infinite zoom and
    the dream mapping are left to the `effects` spec.
  - Answers to the design's open questions: (1) `realdecode.ts` accepted as the
    second reference (0006, Accepted); (2) closed-form isometry `switch` in the
    shader; (3) storage buffers and 8×8 workgroups kept; (4) Property 1 stays
    exact (max difference 0); (5) zoom is capped by memory (about 8× for 512×512
    on default limits), viewport decode left to `effects`; (6) dream mapping built
    in `effects` (the dev page uses a throwaway); (7) `structure.md` unchanged,
    new files listed in `architecture.md`.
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
    - `wgsl-validate` (PostFileSave, `\.wgsl$`): **pending user confirmation.**
      No hook output was seen when agents wrote `.wgsl` files. To check: open
      `search.wgsl` in the IDE, add a stray `;`, save, confirm naga's error
      appears, revert.
    - `core-tests`, `usage-journal`: active (scaffold landed; `pnpm test` runs).
  - Custom agents: `.kiro/agents/`. `shader-reviewer`: used in gpu-encoder task
    12. `gpu-tutor`: not yet used.
  - MCP: `.kiro/settings/mcp.json` (Playwright with Chrome): used in task 12;
    the reviewer opened `/selftest` and read the 42-case table.
- Kiro run guide: [kiro/handoff.md](kiro/handoff.md); paste-ready prompts:
  [kiro/prompts.md](kiro/prompts.md); spec inputs:
  [kiro/spec-seeds.md](kiro/spec-seeds.md); write-up journal:
  [kiro/usage-journal.md](kiro/usage-journal.md).
- Author learning track: [learning/track.md](learning/track.md). L1 (derivation)
  and L2 (CPU decoder body, now with integer zoom k) done. L4: the author wrote
  the `decode.wgsl` body (commit 2dc4eef) and all 13 decode cases pass, but the
  L4 row in `track.md` still reads "unblocked" (the author updates it). L3 (read
  `src/gpu/shaders/search.wgsl` with `gpu-tutor`) is still open; L5 not started.
- Setun-K brief parked for after the hackathon: [briefs/setun-bitnet.md](briefs/setun-bitnet.md).

## Next step

1. ~~git + public repo~~, ~~`core-codec`~~, ~~`gpu-encoder`~~, ~~pivot decision 0005~~ done.
2. ~~`gpu-decoder` (M4)~~ done. **Author:** mark L4 done in
   `docs/learning/track.md` (L3 is still open, L5 not started).
3. Next spec: `adaptive-blocks` (M5). Then `effects` (M6), `colour` (M6b, [decision 0007](decisions/0007-colour-milestone.md)), `product-ui` and `deploy` (M7).
   `effects` now covers dream (both directions), infinite zoom, detail negative,
   kaleidoscope and shimmer; drift and glitch are cut (see decision 0005).
   **KIV (author, 2026-11-26):** re-evaluate whether abstraction and detail negative
   ship in the final UI. The author found them unremarkable, and the filter test
   shows both are block filters. They are cheap to disable, so decide in `product-ui`.
4. Outstanding, lower priority now: author writes decision 0003 (the study no
   longer gates the product); confirm the `wgsl-validate` hook; decide the GPU
   dispatch cap (decision 0004); check the official Devpost rules.

## Known findings

- **Effects vs pixel filters (2026-11-26, throwaway CPU checks, decision 0005):**
  3 photos (`tetons-snake-river`, `dresden-zwinger`, `hine-scout-troop`), 256×256
  greyscale centre crops, fixed 8×8 encoding, 12 decode iterations from mid-grey.
  - Dream λ = 1 cannot be reproduced by a filter: tone curve plus 7×7 kernel gains
    0.3–0.6 dB over the untouched photo; a per-block a·P + b fit gains 0.7–1.7 dB
    (8×8) and under 3 dB (4×4). This is the only "only fractal code does this" claim.
  - Abstraction λ = −0.75 is a block filter: aligned 8×8 fit 36–48 dB (22.6–33.6 dB
    on a grid shifted by 4, which only shows it is tied to the grid).
  - Detail negative t = 0.85: mostly a block filter (aligned 8×8 23.8–36.1 dB).
  - Kaleidoscope flip H: partly reproducible on smooth photos (aligned 8×8
    19.4–32.4 dB; 7×7 kernel 17.3–30.9 dB).
  - **Caveats:** small sample (one crop per photo, greyscale centre crops only).
    Adaptive blocks (M5) change the grid, so rerun both checks on the M5 encoder
    before the numbers go into the README or video.

- **gpu-decoder, known issues at close-out:**
  - `decode.wgsl` (author, optional): add a comment stating the precondition that
    the host validates transforms and tiling, since the shader has no bounds guard
    on `prev` reads.
  - `decoder.ts` low items not fixed: `allocate` sets `sAbsMax` before success is
    known; `readback`/`capture` copy the mapped range twice; `step(0)` submits an
    empty command buffer.
  - Zoom is limited by memory: 512×512 at 8× fits default limits, 16× does not.
    Viewport decode for infinite zoom is left to `effects`.
  - Timings are one adapter, one textured photo, greyscale, zoom 1. Flat or
    repeating images, colour, higher zoom and other GPUs were not measured.
  - The dev page `/selftest?live=<photo>` uses a throwaway dream mapping; it is not
    in `pnpm test:gpu`.

- **gpu-decoder task 9 (live-slider smoke check, 2026-11-26):** dev page
  `/selftest?live=<photo>` (`src/app/selftest-live.ts`, not in `pnpm test:gpu`).
  Setup: AMD RDNA 2 (adapter `amd / rdna-2`), Chrome 157 on Windows 11, headed;
  `dresden-zwinger` (512×512 greyscale centre crop of a Photochrom print, textured
  architecture), zoom 1, canvas 512×512, m = 8 warm-start iterations per update,
  sweep λ 0 → 1 → 0 in 100 updates, start from a converged λ = 0 image. Three
  sweeps gave the same picture; ranges across them (ms):

  | measure | median | worst |
  |---|---|---|
  | `step(8)` (submit to `onSubmittedWorkDone`) | 6.2 to 6.6 | 10.9 to 17.6 |
  | readback + draw (`putImageData`) | 7.7 to 8.1 | 11.1 to 20.4 |
  | input-to-draw (`updateSO` + step + readback + draw) | 15.0 to 15.5 | 21.4 to 29.2 |

  Median input-to-draw ≈ 15 ms ≈ 65 updates/s, so the 30 updates/s hypothesis
  (R13.3) **holds** on this GPU, browser and image (and `step` alone is ≈ 6.5 ms).
  Warm vs cold: after the sweep, the warm image at λ = 1 (peak) differs from a cold
  decode of λ = 1 (mid-grey start, 200 rounds) by at most **0.096** grey levels, and
  at the end (λ = 0) by **0.00015**; a finding, not a gate. The dream mapping is a
  throwaway (o′ keeps each block's mean using the photo's domain mean) and is
  replaced by `effects`. One adapter, one image: do not generalise; flat or
  repeating images were not measured. Readback of the full image per update is in
  the totals; a real viewer can draw straight from the GPU buffer. Encode of this
  photo on the GPU: 1.17 s.

- **gpu-decoder task 8 (shader review done):** `shader-reviewer` found no high
  findings. All 13 decode cases are real and pass (max GPU-vs-CPU difference
  3.4e-5 grey levels, tolerance 1). Findings:
  - Medium, `decode.wgsl` (for the author, report only): the domain reads from
    `prev` and the `x = gid.x - rx*zoom` arithmetic have no bounds guard. They
    are safe only because the host validates every transform (`validateTransforms`
    checks domain and range rectangles; tested) and `buildRangeMap` guarantees
    the tiling. Optional: add a comment in the shader stating that precondition.
  - Medium, test coverage (agent-owned, fixed): nothing showed that `/selftest`
    exercises all 8 isometries, so a wrong `case` arm could pass. Added a test in
    `synthetic.test.ts` that the seed-3201 64×64 mixed encoding (used by the
    mixed decode cases) contains iso 0 to 7.
  - Low, `decoder.ts` (not fixed): `allocate` sets `sAbsMax` before success is known;
    `readback`/`capture` copy the mapped range twice; `step(0)` submits an empty
    command buffer.
  - Not checked: other GPUs and browsers, pure kernel time.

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

- **gpu-encoder, high (task 12 review; design change, not fixed):** default is one dispatch and one submit
  per encode (`encoder.ts` `planDispatches`); no default `maxRangesPerDispatch`
  guards the Windows GPU watchdog. Not reachable today (device limits only
  allow up to 512×512; timing-512 device part ≈ 172 ms). Decide a default cap
  and separate submits before raising the size limit.
- **gpu-encoder, medium (open):** flat, gradient, tiled and near-flat images are
  88–100 % "unresolved"; each goes to the exact host scan, which equals CPU `encodeGrey`
  work. After building the domain pool once per encode, constant-256 host
  ≈ 3.45 s vs CPU 1.8 s. The GPU path is slower than the CPU on such images.
  Fixing it needs exact-tie handling or a changed completeness rule (design D11).
  State the unresolved fraction beside any benchmark.
- **gpu-encoder, A1 (open):** the assumption that no s/o code flips occur
  outside the finalists is unproved. No violation observed (0 flips in 40,000
  mirror pairs; 0 differing blocks on the GPU).
- **gpu-encoder, spec wording:** requirement R4.3 / Property 5 claimed limits
  are monotone in pixel count; false (16×1000 has 124 domains, 100×100 has
  121). Amended to per-dimension monotonicity (w₁ ≤ w₂ and h₁ ≤ h₂).
- **gpu-encoder, low (open):** `saaMaxOf` and `lazyPool` each recompute shrunk domains;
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
