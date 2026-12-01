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
- **Spec `product-ui` (M7a): COMPLETE (tasks 1–13; no author tasks), 2026-11-26.**
  [Decision 0012](decisions/0012-product-effects-and-animation.md) is Accepted (abstraction cut,
  animation over time, kaleidoscope by block). Checks after the GPU-loss and low-item fixes
  (2026-11-27): `pnpm exec vitest run` 63 files, 759 passed, 20 skipped; `pnpm typecheck` clean;
  `pnpm shaders:check` 11 checks valid (7 shader files, none changed by this spec); `pnpm build`
  ok (`index.html` is the product; the CPU encoder is its own worker chunk); `pnpm test:gpu` 43
  passed, including 27 product tests (`src/app/product.spec.ts`, with an axe check) and the 4
  drawer `/selftest` cases (GPU vs CPU ≤ 1 grey level). At close-out the counts were 62 files /
  749 and 36 Playwright tests (20 product tests; an earlier note said 23 by mistake). The shader-reviewer ran the 107 `/selftest` cases through the Playwright MCP:
  0 failed.
  - **What it adds:** the one-page product at `/` (`src/app/index.html`,
    `src/app/product/`). It covers drop or pick a photo, sizing (`src/core/photoprep.ts`: long
    side 512 on the GPU, 128 on the CPU, multiples of 32), a GPU encode with visible time or a CPU
    encode in a Web Worker, the live view (dream, zoom, detail negative, kaleidoscope amount,
    shimmer, animation over time from `src/core/animate.ts`), and the "How it works" drawer
    (iterates from a pumpkin, `src/core/iterate.ts`, GPU with its own decoders). The page logic
    is a pure reducer (`state.ts`) plus commands (`main.ts`). The page contract
    (`window.__product`, test ids, `?forceFallback=`, `?forceLoss=1`) is in the header of
    `product.spec.ts`.
  - **Host-loop changes (agent-owned GPU host code):** `src/gpu/hostloop.ts`, plus step generators
    in `refit.ts`, so the main thread never blocks during a GPU encode. `EncodeGpuOptions.signal`
    aborts an encode, and the page runs GPU encodes one at a time. Error scopes in
    `encodeGpuQuadtree` now cover only GPU sections. Details are in design D4 (revised) and the
    measurements under Known findings.
  - **Review (task 12):** the semantic reviewer found one high and four medium issues; the
    shader-reviewer found two medium. All are fixed:
    - "well under a second" and "same result on every device" were removed from the About text;
    - cancelled jobs no longer act;
    - the GPU encode can be aborted, and encodes are serialised;
    - error scopes no longer stay open across yields;
    - `prepSize` uses integer arithmetic, after the float version lost a 32 px step for about 1 in
      8 sizes and rejected 3738×1869 at 128.

    Low items fixed: per-job memory is released, a planes/encoding mismatch now shows an error,
    the live view pauses behind the drawer, and the JobFailed hint no longer says "try a smaller
    photo". The remaining low items were fixed on 2026-11-27 (see Known findings).
  - **Not run:** the production build in a browser (the tests use the dev server); other GPUs,
    browsers or operating systems; a screen reader; a real driver reset (the tests destroy the
    `GPUDevice`, which is how Chrome reports a lost device, but not a TDR on Windows).
  - **GPU loss (checked 2026-11-27, after close-out):** a Playwright probe destroyed the page's
    device at five moments.
    - **What it found:**
      - Loss mid-encode fell back to the CPU, but as a "validation-error" carrying the raw
        `mapAsync` text. That code is not session-wide, so the next photo first tried the dead
        GPU.
      - Loss with the live view idle went unnoticed until the next input.
      - Loss during the drawer decode showed `[device-lost] …` as the caption and no decode.
    - **Fixed:**
      - `runGpuJob` waits up to 100 ms for `device.lost` after a failure and then reports
        `device-lost`.
      - The page watches `device.lost` and switches an idle GPU view to the CPU at once (or when
        the drawer closes).
      - The drawer computes the iterates on the CPU and shows a note (`iter-note`).
    - **Behaviour now, all with the "The GPU stopped responding…" notice:**
      - Loss mid-encode: re-encode on the CPU at 128 px; later photos go straight to the CPU.
      - Loss in the live view, idle or animating: the same photo is re-encoded on the CPU.
      - Loss in the drawer: CPU iterates with a note; the live view also switches.
    - **Tests:** 3 Playwright tests in `product.spec.ts` (encode then next photo, idle, drawer),
      1 Vitest file `src/app/product/drawer.test.ts` and 2 cases in `encodejob.test.ts`.
- **Spec `colour` (M6b): COMPLETE (tasks 1–15; no author tasks), 2026-11-26.**
  [Decision 0011](decisions/0011-colour-planes-and-chroma-switches.md) is Accepted (2026-11-27).
  - **What it adds:** Y full size plus Cb, Cr half size (4:2:0), each encoded and decoded as its
    own grey plane. A ladder `shift` word reads chroma at the luma window. `fs_colour` in
    `present.wgsl` does the RGB conversion. `LiveViewer` holds 1 or 3 plane rigs, and per-effect
    chroma switches decide which effects also act on Cb and Cr. `/viewer` loads colour samples
    (`sample=colour/<name>`) with a CPU colour fallback. `decode.wgsl` and `src/core/decoder.ts`
    were not changed.
  - **Checks:**
    - `pnpm test`: 54 files, 664 passed, 20 skipped;
    - `pnpm typecheck` clean;
    - `pnpm shaders:check`: 11 checks over 7 files;
    - `pnpm build` clean (31 images bundled);
    - `pnpm test:gpu`: 16 Playwright tests passed, including 8 colour oracle cases (worst
      chroma ladder difference 3.05e-5 grey levels; colour present within 1 grey level, the
      8-bit rounding) and 7 colour viewer tests.
  - **New files:**
    - `src/core/colour.ts`;
    - `src/gpu/colourencoder.ts`;
    - `src/app/selftest-colour.ts`, `selftest-live-colour.ts`;
    - `studies/colourstudy.ts`, `colour-run.ts`;
    - `scripts/make_colour_crops.py`;
    - 7 colour crops in `test-images/colour/`, licence rows in `SOURCES.md`.
  - **Changed:** `ladder.ts` (core and GPU), `ladderlayout.ts`, `ladder.wgsl`, `present.ts`,
    `present.wgsl`, `liveviewer.ts`, `viewer.*`, `selftest.ts`, `selftest.spec.ts`,
    `synthetic.ts` (`syntheticColour`), and `vite.config.ts`. The config change is
    `testTimeout` 30 s: several property tests take 3 to 7 s alone and timed out at 5 s under
    the parallel full run. That is a likely cause of the intermittent full-suite failure noted
    since adaptive-blocks.
  - **Found by tests:**
    - **Size minimum:** the colour size minimum is 64, not 32 (a 16×16 chroma plane is too
      small for the quadtree).
    - **Vite image glob:** Vite's `new URL` template glob covers one directory, so
      `colour/<name>` 404'd until it got its own literal path.
    - **Warm start:** the GPU warm start moves pixels on every input, so "changes nothing" is
      tested on the CPU path.
  - **Shader review (task 12):** no high findings. The one medium, a comment wrongly saying a
    frame allocates nothing (`Present` makes one bind group per draw), is fixed. Low, open:
    `updateSO`/`updateTransforms` run outside an error scope (as before); storage bindings in
    `present.ts` could be fragment-only; `firstFallback` names only the first plane that fell
    back; the device acquired by `encodeColour` is not destroyed (as `encodeAuto`).
  - **Author:** accept or amend 0011, and decide by eye whether kaleidoscope should also act on
    chroma (the agent's stills did not support the design's reason; see 0011).
- **Spec `effects` (M6): COMPLETE (tasks 1–18; no author tasks), 2026-11-26.**
  Checks at close-out: `pnpm test` 51 files, 586 passed, 20 skipped; `pnpm typecheck`
  clean; `pnpm shaders:check` 11 checks valid across 7 shader files; `pnpm build`
  clean; `pnpm test:gpu` 9 passed (1.1 min, AMD RDNA 2, Chrome 157), including the
  ladder cases, the composed-isometry decode cases, the viewer smoke tests and the
  inspector test. `decode.wgsl` and `src/core/decoder.ts` were not changed.
  - `src/core`: `effects.ts` (dream, abstraction, negative, kaleidoscope, shimmer
    composition and flags), `shimmer.ts`, `viewport.ts`, `ladder.ts`, `pacer.ts`,
    `inspect.ts`; `isometry.ts` gained `compose` and `inverse`.
  - `src/gpu`: `ladder.ts` + `ladder.wgsl`, `present.ts` + `present.wgsl`,
    `ladderlayout.ts`, `liveviewer.ts`; `decoder.ts` gained `updateTransforms`,
    `transformBuffer`, `soBuffer`.
  - `src/app/viewer.*` (`/viewer`, development page, not the product UI) with a
    block inspector (hover, or arrow keys on the focused canvas); `selftest-ladder.ts`;
    `selftest-live.ts` now uses the real pipeline.
  - Studies: `pnpm study:ladder` (`studies/results/ladder.csv`, decision 0009),
    `pnpm study:filters` (`studies/results/filters.csv`, decision 0010).
  - Shader review (task 14.1): no high findings; the two medium ones are fixed
    (ladderView clamps like the shader; `LiveViewer.frame` has an in-flight guard).
    The reviewer's low findings were not separately listed in the run record; none is
    open that I know of.
  - Limits: timings are one GPU and one session (see Known findings); Q3 and Q4 are
    not judged; the live path uses the fixed 8×8 encoding through `encodeAuto`, not the
    quadtree; the ladder is greyscale.
  - Test fix found at close-out: the tone-curve property test in
    `studies/filters.test.ts` took 3 to 7 s and failed the 5 s default once when the
    whole suite ran in parallel; it now has a 60 s limit. One `pnpm test` invocation
    also hung until its 5 or 10 minute tool timeout and did not repeat on two later
    runs (12.7 s); cause not found.
- **Spec `adaptive-blocks` (M5): COMPLETE (tasks 1–13; no author tasks).** Checks
  run at close-out: `pnpm test` 38 files, 384 passed, 20 skipped (see the flaky
  note under Known findings); `pnpm typecheck` clean; `pnpm shaders:check` 9 checks
  valid across 5 shader files (naga); `pnpm build` clean (the known
  `INEFFECTIVE_DYNAMIC_IMPORT` warning, now also naming `qtencoder.ts`). `pnpm
  test:gpu` was last run at task 11 (2 passed, ~50 s: 42 encoder, 13 decode, 26
  quadtree and 4 overlap cases, plus forced fallback; 85 `/selftest` cases ok) and
  was not rerun for this docs-only task. Decision
  [0008](decisions/0008-adaptive-block-parameters.md) is Accepted (2026-11-27).
  - `src/core/`: `quadtree.ts` (CPU quadtree encoder, 16/8/4, default threshold 4),
    `overlap.ts` (four shifted grids, tent weights, blend, `decodeOverlapped`);
    `encoder.ts` gained optional `EncodeParams.splitThreshold`.
  - `src/gpu/`: `qtlayout.ts`, `qtdriver.ts` (pure helpers, `planWork` dispatch
    cap), `qtencoder.ts` (`encodeGpuQuadtree`), `overlaplayout.ts`,
    `overlapdecoder.ts` (`OverlapDecoder`: four `GpuDecoder`s plus a blend),
    `shaders/blend.wgsl`; `search.wgsl` and `stats.wgsl` are generic over block size
    4/8/16; `encoder.ts`, `auto.ts` (`adaptive` option), `oracle.ts`
    (`compareQuadtrees`) extended. `decode.wgsl` and `src/core/decoder.ts` untouched.
  - `/selftest`: `selftest-quadtree.ts`, `selftest-overlap.ts`, dev-only
    `selftest-bench.ts` (`?bench=`). `studies/adaptive.ts` and `pnpm study:adaptive`
    wrote `studies/results/adaptive.csv`.
  - Measured results (GPU timings, quality, slow cases, not-measured list) are in the
    section "adaptive-blocks (M5): evidence" below. Headline: GPU quadtree encode
    257–335 ms at 256×256 (about 40–70× faster than the CPU quadtree), overlapped live
    decode 26–41 updates/s, overlap gain small (+0.06 to 0.28 dB), bicubic still
    beats every fractal variant at zoom 2.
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
    - `wgsl-validate` (PostFileSave, `\.wgsl$`): the script is **verified**
      (2026-11-27: a temporary broken shader in `src/gpu/shaders/` made
      `check-wgsl.mjs` exit 1 with naga's "expected `;`"; the file was deleted). The IDE
      trigger is **still unconfirmed**: an agent write of a `.wgsl` file does not fire
      PostFileSave. To check: open `search.wgsl` in the IDE, add a stray `;`, save,
      confirm naga's error appears, revert. `pnpm shaders:check` runs the same script.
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
  and L2 (CPU decoder body, now with integer zoom k) done. L3 (reading
  `search.wgsl`) done. L4 (the `decode.wgsl` body, commit 2dc4eef; all 13 decode
  cases pass) done. L5 (explain it without notes) not started; due before the video.
- Milestone roadmap: [roadmap.md](roadmap.md) (relative order, status per milestone).
- Setun-K brief parked for after the hackathon: [briefs/setun-bitnet.md](briefs/setun-bitnet.md).

## Next step

1. ~~git + public repo~~, ~~`core-codec`~~, ~~`gpu-encoder`~~, ~~pivot decision 0005~~ done.
2. ~~`gpu-decoder` (M4)~~ done. Learning track L1 to L4 done; L5 before the video.
   Milestone order and status: [roadmap.md](roadmap.md).
3. ~~`adaptive-blocks` (M5)~~ done. **Author:** review and accept or amend decision
   0008. ~~`effects` (M6)~~ done (see Status). **Author:** accept or amend decisions
   0009 and 0010; judge kaleidoscope order and shimmer amplitude by eye on `/viewer`
   (design Q3, Q4). ~~`colour` (M6b)~~ done. **Author:** accept or amend decision 0011
   (chroma switch defaults). ~~`product-ui` (M7a)~~ done and committed (2026-11-27); Q3
   decided: keep 512. ~~`deploy` (M7b)~~ done 2026-11-28 on Vercel
   (https://collage-fractal-compressor.vercel.app; `vercel.json` rewrites `/photo` to the
   page; the Vercel project is linked to the GitHub repo, so pushes to it deploy). Next: README
   with measured numbers, then M8 (video; L5 before it). M5 to M6b and the docs were
   committed on 2026-11-26 (not pushed). Abstraction is cut (decision 0012); detail negative,
   kaleidoscope and shimmer ship, and drift and glitch are cut (decision 0005).
4. Outstanding, lower priority now: ~~decision 0003~~ recorded 2026-11-28 (evidence mixed,
   heat-map not shipped); confirm the `wgsl-validate` IDE trigger with one save; decide the GPU
   check the official Devpost rules. (The decision 0004 dispatch cap is closed:
   `planWork` with `WORK_BUDGET` 2e9 and one submit per dispatch, adaptive-blocks
   task 6; see Known findings.)

## Known findings

- **Product page measurements (product-ui task 10, R9.3, 2026-11-26):** AMD RDNA 2 (adapter
  "amd / rdna-2"), Chrome 158.0.8127.37 (headed, Playwright), Windows 11, dev server. Samples at
  512×512, adaptive quadtree encoder, `ENCODE_YIELD_MS` 12, two runs each:

  | Sample | Encode (s) | Long tasks during encode | Frame median / p95 / worst (ms), dream 0.9 animated at 0.5 Hz |
  |---|---|---|---|
  | `colour/dresden-zwinger` (colour) | 3.73, 4.12 | 0, 0 | 15.2 / 17.9 / 20.5; 15.8 / 19.6 / 21.8 |
  | `migrant-mother` (grey) | 4.24, 2.81 | 0, 0 | 11.8 / 14.7 / 17.4; 9.9 / 14.2 / 15.8 |
  | `colour/documerica-rowan` (colour) | 7.66, 6.27 | 0, 0 | 16.6 / 22.6 / 33.6; 16.1 / 18.9 / 23.5 |

  - **R2.2 (no main-thread block over 50 ms during a GPU encode): met after a fix.** The first run
    found one or two long tasks of 57 to 92 ms per encode. Cause: yielding only between blocks
    was not enough, because `saaMaxOf`, the lazy pool build and one block's exact scan each walk
    every domain without a break. Fix: these became step generators in `src/gpu/refit.ts`
    (`saaMaxSteps`, `buildPoolSteps`, `exactScanSteps`, `resolveBlockSteps`, pause every
    `HOST_CHUNK` = 64 domains), driven by `drainYielding` / `mapYieldingSteps` in
    `src/gpu/hostloop.ts`. The sync functions drain the same generators, so the oracles and
    property tests see identical results. After the fix the Long Tasks API reported 0 long
    tasks in all 6 runs. The Long Animation Frames API showed no blocking time and no script
    of 5 ms or more after the click. A long frame (76 to 212 ms, blocking 0) at encode start in
    some runs is browser rendering work.
  - **Q3 decided (author, 2026-11-27): keep the GPU size limit at 512 and the adaptive encoder.**
    product.md now says "seconds" instead of "well under a second"; the README and video say
    "seconds to encode, then real time".
  - **Encode time is 2.8 to 7.7 s at 512, not "well under a second" (product.md).** This matches
    the M5 bench (tetons 512 adaptive 3.0 s; fixed 8×8 1.7 s; adaptive 256 0.26 to 0.34 s). Host
    refit is about two thirds of it. The page states the measured time with the backend and GPU
    (R8.3), so no false claim reaches the UI. The options were to keep adaptive at 512, lower
    the GPU size limit, or use fixed 8×8; the author kept 512 (above).
  - Frame times: 10 to 17 ms median with the dream animated (every frame re-decodes), worst
    frame 34 ms.
  - **Colour-vision check [J] (R7.4):** the page was viewed under a colour-vision-deficiency
    simulation. The orange accent turns olive but stays legible, and no state depends on telling
    red from green. Passed.
  - Not measured: other GPUs, browsers or operating systems; the production build (the dev
    server was used); the CPU path's timings in the product; photos other than the three
    samples; thermal or battery effects. The measurement ran before the task 12 fixes; the
    error-scope and abort changes do not touch the host loops, and the measurement was not
    repeated.
- **Deep zoom looks like "four big blocks" (checked 2026-11-27 with screenshots of Dresden at
  zoom 2^0 to 2^10, dream 0 and 1):** the zoom is self-similar (the scale ladder applies every
  block rule once per octave, decision 0009). At 16× the canvas is a visible collage of shrunk
  copies of the photo. Two things make it look like flat blocks:
  - **Contrast fades by |s| per octave.** The detail at 2^−L scale is multiplied by the product
    of L contrast factors (|s| < 1). With Dream at 0, 64× is mostly washed out and 1024× is nearly
    flat colour. With Dream at 1 (|s| near the limit), 64× and 1024× are dense self-similar
    texture. The colour also drifts to olive, because Dream is off on the chroma planes (chroma
    switches, 0011), so chroma detail fades.
  - **The view was centred on a block corner.** The middle of a 512 photo is the corner of four
    blocks at every block size, so zooming at the centre always ends on a four-way split.
    `homeView` now offsets the centre by a third of a pixel (not a dyadic fraction, so the block
    maps never carry it onto an edge).

  The zoom help text now says "raise Dream to keep their detail sharp".
- **Homepage plates, shimmer, deploy and submission prep (2026-11-27 to 2026-11-28):**
  - **How it works** is now four plates on the homepage (`src/app/product/method.ts`), worked by
    the real CPU codec on a 64×64 piece of the Dresden sample with 4×4 blocks (8×8 blocks
    rebuilt it at about 18 dB, 4×4 with domain stride 2 at about 24 dB, so plate III now looks
    like the photo). Blocks are chosen by click or arrow keys only (hover selection removed). The
    viewer's drawer panel is gone; `drawer.ts` keeps only the GPU iterates helper.
  - **Shimmer** animates its strength on the same (1 − cos)/2 wave as the other effects over a
    fixed per-block pattern, has the live-value marker, and its gain is doubled
    (`SHIMMER_GAIN = 2`, floored at 0). It shares `s` with Dream and Detail negative (they
    compose in series, then `s` is clamped to ±sMax). The **Step animation** button was removed.
  - **Deploy (M7b):** https://collage-fractal-compressor.vercel.app on Vercel, linked to the
    GitHub repo (`vercel.json`). Decision 0003 recorded; README rewritten; video script in
    `docs/video-script.md`; Devpost thumbnail in `docs/media/devpost-thumbnail.png`.
  - **Checks (2026-11-28):** `pnpm typecheck` clean; `pnpm exec vitest run` 63 files, 765 passed,
    20 skipped; `pnpm test:gpu` 45 passed. The product spec still tested the removed drawer, the
    Step button and a `shimmer-on` id; those tests were rewritten for the plates (block choice
    without hover, rounds scrubbing, bent rules, reduced motion, axe with the plates).
  - **Known flaky test:** "Cancel during loading returns to the empty state" timed out in two
    of the first three full runs (once at 5 min, once at 90 s) and passed alone, repeated three
    times, and in the last two full runs. The cause was not found.
- **Spirit Atlas theme and the 32× zoom cap (author's choices, 2026-11-27):**
  - The author found the first polish pass generic. Of four directions and four Séance ×
    Specimen mixes (shown as artifacts), the author chose **A, Spirit Atlas**. The page now has:
    - a soot ground, bone ink, candle-orange (#de8a34) and blue focus;
    - Palatino-style serif text, letter-spaced capitals, small caps and double rules;
    - photos on bone mats with a candle glow and "Plate" captions (the live caption carries the
      magnification and says the detail past 1× is invented);
    - hairline ruler sliders with a diamond "planchette" thumb, and a ghost-white diamond as the
      Option A live-value mark;
    - diamond switches, roman-numeral steps in the drawer, and About as three numbered notes.
  - Ids, test ids and element types are unchanged. The tested token pairs still pass WCAG AA.
  - When a photo goes live the page scrolls it to the top, so the toolbar is in view.
  - **Zoom option B:** `PRODUCT_ZOOM_MAX = 32` (config.ts) caps the slider (max 5 = log2 32), the
    wheel and the keys. The dev viewer keeps 1024×. The help text says the invented detail is a
    collage of the photo that fades after a few doublings.
  - Checks: Vitest 63 files, 759 passed; Playwright 45 passed (with the zoom-cap and Option A
    tests); build ok. Screenshots reviewed at 1400 px and 390 px wide.
- **Product polish pass and Option A (2026-11-27), first look superseded by Spirit Atlas:**
  - New look on the same structure, ids and test ids:
    - header with a logo mark and an event pill;
    - a large drop card and sample cards with hover motion;
    - loading state with a preview scan sweep, an indeterminate bar and a large timer;
    - live view with the canvas on a lit stage, sized to fit the window (`--ar`), a zoom chip
      and a toolbar;
    - controls grouped into Dream, Zoom, Effects and Motion;
    - filled sliders (`src/app/product/fill.ts`), switch-style Animate toggles
      (`role="switch"`) and a styled select;
    - a two-column drawer with numbered steps, and About as three fact cards.
  - All motion stops under reduced motion. The token contrast pairs are unchanged.
  - Option A: an animated slider keeps its thumb at the peak. A violet marker shows the live
    value, and the output reads "now 0.42 of 0.80". A switch with nothing to move (peak 0, or no
    symmetry chosen) shows no marker.
  - Checks: Vitest 63 files, 759 passed; Playwright 43 passed plus the new Option A test; build
    ok. Screenshots of every state were reviewed at 1360 px and 390 px wide.
- **product-ui, low items from the task 12 review (fixed 2026-11-27, each with a test):**
  - **Loading counter:** it restarted at 0.0 when a GPU encode fell back to the CPU. The timer is
    now keyed to the job id.
  - **Startup:** the page used to show nothing until the GPU device request returned, and then
    overwrote any state reached meanwhile. It now renders the empty state at once. Startup and
    early jobs share one device request, and a failed request dispatches `GpuUnavailable`
    (sets `forceCpu` only).
  - **Animated kaleidoscope amount:** it cost 20.7 ms median frames and about 36 frames/s,
    against 15.5 ms and 50 frames/s or more for an animated dream (colour sample at 512, AMD
    RDNA 2). Cause: `updateTransforms` (geometry check, validation, repack, new objects) on most
    frames. The new `GpuDecoder.updateIsos` patches only the iso words of the packed buffer, and
    the frame cost is now the same as the dream (16 ms median, about 50 frames/s).
  - **A rejected new photo** (for example a text file dropped on a live photo, or during an
    encode) used to replace the live view or cancel the encode. It now leaves both alone and
    shows a dismissible alert (`rejected`). Failures inside the page carry `fatal` and still go
    to the error state. The original photo is replaced only once a new one is accepted.
  - **Kept on purpose:** `?forceFallback=` and `?forceLoss=1` work in the production build. They
    are opt-in through the address and useful for deploy smoke tests.

- **Colour cost and quality (colour task 13, 2026-11-26; details in decision 0011):**
  - **Setup:** AMD RDNA 2, Chrome 157.0.8103.80, Windows 11, headed. Two colour photos,
    `dresden-zwinger` (photochrom print) and `documerica-rowan` (rock texture), 512×512, fixed
    8×8 encoding, m = 8, 100 updates × 3 sweeps, no readback.
  - **Frame time:** median 14.6 to 15.8 ms in colour against 7.4 to 8.8 ms for the Y plane
    alone. The ratio is 1.8 to 2.0×, **above the 1.5× estimate** in decision 0007.
  - **Budget:** **the 16.7 ms target holds on the median, but one sweep median was 18.0 ms**,
    and the worst single updates were 36 to 38 ms.
  - **Why:** three decode submissions, each awaited; chroma planes are a quarter of the pixels,
    but the per-submit cost does not shrink with them. First remedy: one command encoder for
    the three steps (spec design Q6).
  - **Encode on the GPU, 512 Y and 256 Cb, Cr:**
    - Y: device 519 to 539 ms, host refit 2.6 to 3.1 s. That is more than the 1.17 s grey
      wall time measured earlier on the same photo; the cause was not investigated.
    - Cb and Cr: 42 to 55 ms device, 92 to 289 ms host.
    - Unresolved blocks: Cb and Cr 2 to 7 %, Y 3 to 6 %. Smooth chroma was not slow on these
      photos.
  - **Quality (`pnpm study:colour`, four 256 crops, zoom 2 of a 128 image):** colour ladder RGB
    PSNR 20.4 to 28.3 dB against bicubic 23.8 to 32.3 dB, **bicubic 3.4 to 6.3 dB better**.
  - **Not measured:** other GPUs and browsers, colour at zoom above 2 (the oracle covers levels
    0 to 4), the adaptive encoder on the live path, overlap in colour, more than one session.

- **Live frame timing with the `effects` pipeline (effects task 15.3, 2026-11-26):**
  dev page `/selftest?live=dresden-zwinger` (`src/app/selftest-live.ts`, not in
  `pnpm test:gpu`), run through Playwright (`window.__live.sweep()`).
  Setup: AMD RDNA 2 (adapter `amd / rdna-2`), Chrome 157.0.8103.80, Windows 11,
  headed; `dresden-zwinger` 512×512 greyscale centre crop (textured photo), fixed
  8×8 encoding via `encodeAuto` (GPU encode 1170 ms, includes warm-up).
  Per update: `composeSO` → `updateSO` → `step(8)` → ladder pass → present to a
  WebGPU canvas, no readback; 100 updates (λ 0 → 1 → 0), three sweeps, m = 8.
  - Total per update, median of each sweep: 8.0, 9.6, 10.7 ms (93 to 125 updates/s).
    Worst single update over all sweeps: 35.6 ms (first sweep, first-use stall);
    the other two sweeps peak at 16.5 and 15.9 ms.
  - Parts (sweep medians): `step(8)` 3.9 to 6.4 ms; ladder pass + present 3.1 to 3.6 ms.
  - **The 16.7 ms target holds on the median** (worst 35.6 ms once; two of the
    three sweeps stay under 16.7 ms throughout). The Pacer did not need to lower m
    (this run used the fixed m = 8).
  - Ladder pass alone, 1024×1024 output, median / worst of 30 passes: L = 0 (zoom 1)
    3.2 / 4.0 ms; L = 5 (zoom 32) 5.2 / 8.2 ms; L = 10 (zoom 1024) 4.3 / 7.2 ms.
  - Warm versus cold decode (200 rounds): max difference 0.096 grey levels at λ = 1,
    0.00015 at λ = 0 (within the 1-level decode tolerance).
  - Not measured: other GPUs, other browsers, flat or repeating photographs, images
    other than 512×512, adaptive (quadtree) encodings on the live path, thermal or
    battery effects, one machine and one session only. Timings include per-submit
    waits (`onSubmittedWorkDone`), so they are not pure GPU times.
  - **Q3 and Q4 (shimmer amplitude, kaleidoscope order): not judged.** They are
    qualitative and need the author's eyes on `/viewer`. Open item for the author.
- **Effects vs pixel filters on the adaptive encoder (effects task 16.3, 2026-11-26;
  the quotable numbers, [decision 0010](decisions/0010-filter-check-on-adaptive-encoder.md), Accepted):**
  `pnpm study:filters`, 3 photos, 256×256 greyscale crops, `encodeQuadtree` defaults,
  `studies/results/filters.csv`. By the claim rule (best competitor gains under 3 dB
  and stays under 30 dB) all four effects are filter-reproducible. Best-competitor
  gains over the untouched decode: dream 3.8 to 7.0 dB, abstraction 20.0 to 20.5 dB,
  negative 8.5 to 9.4 dB, kaleidoscope 4.2 to 4.9 dB. Competitors are fitted to the
  effect output (optimistic for a filter); three photos only; overlap not run. KIV
  input for `product-ui`: abstraction and negative are the most filter-like.
- **Effects vs pixel filters (2026-11-26, throwaway CPU checks on the fixed 8×8
  encoding, decision 0005; superseded for quoting by the entry above):**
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
  - **Follow-up (adaptive-blocks R15.5, not yet done):** rerun the filter checks
    (dream, abstraction, detail negative, kaleidoscope against tone curve plus 7×7
    kernel and per-block fit) on the M5 encoder before any number above is quoted.
    With adaptive blocks the "aligned 8×8 fit" becomes a per-leaf fit, and the
    "shifted grid" check applies to the overlapped output. The throwaway script is not
    in the repository, so it is rewritten inside `effects` once the effect mappings
    exist; the `adaptive-blocks` spec does not rebuild it.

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

- **gpu-encoder, high (task 12 review): CLOSED by adaptive-blocks task 6.** The
  encoder now plans dispatches with `planWork` (default `WORK_BUDGET` 2e9 multiply-adds
  per dispatch, design D8) and submits each dispatch separately; `maxRangesPerDispatch`
  and `workBudget` options still work. Measured in task 12: 512×512 adaptive used 19
  dispatches against 3 with one submit (3003 ms vs 3228 ms, one run each), no
  measurable cost, no device loss on this GPU. Hardware where a single long dispatch
  hits the OS timeout was not available, so the cap's protective effect itself is
  untested.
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

## adaptive-blocks (M5): evidence

Merged from the per-task notes (tasks 8, 10, 11, 12). Open findings are collected
first.

### Open findings (carried forward)

- **Flaky test, unidentified (new at close-out):** one of five `pnpm test` runs
  reported 1 failed test in 1 file (383 passed), inside an `fc.assert` property; the
  next four runs and a rerun were all green (384 passed). The failing file and
  counterexample were not captured (output was truncated). If it recurs, rerun
  `pnpm test` with the reporter output saved and note the fast-check seed; it may be
  a rare counterexample or a timeout under load.
- **Medium (task 11, accepted):** flat and repeating images leave almost every block
  unresolved, so the GPU quadtree is slower than the CPU on them (decision 0004).
  Measured in task 12 (below): a repeating synthetic 256×256 takes 32.8 s on the GPU
  adaptive path against 17.0 s on the CPU quadtree.
- **Low, open (task 11):** pipelines and shader modules are rebuilt per level and per
  call (first quadtree case about 400 ms vs about 28 ms afterwards; cache per device
  and size if live re-encoding matters); `searchLevel` and
  `computeStatsIntermediates` leak buffers if an exception is thrown (use
  try/finally); a size with no fitting domain (for example 24×24 at size 16) may
  dispatch zero workgroups, unverified, no selftest case; `blend.wgsl` is greyscale
  only (colour, M6b).
- **Low, open (task 12):** GPU adaptive PSNR on `hine-scout-troop` is 0.3 to 0.4 dB
  below the CPU study (leaf counts differ slightly); the cause is not established.
  Overlap rows in the CSV use thresholds 6 and 8, so they are not comparable to the
  threshold-4 GPU overlap rows.
- **Low, open (task 8 evidence):** only the photo default case produces mixed leaf
  sizes; the threshold-edge allowance is covered by unit tests only.

### Task 8: quadtree oracle (done, uncommitted)

- `compareQuadtrees` in `src/gpu/oracle.ts` (leaf-set walk with the threshold-edge allowance, per-leaf bound of decision 0004, `checkInvariants`); 6 unit tests in `oracle.test.ts`.
- `/selftest` runs 26 quadtree cases (`qt-*`: noise, smooth-noise, gradient, tiled-8 at 32/64/128, plus `dresden-zwinger` 128 crop; default threshold and low threshold 0.25), in `src/app/selftest-quadtree.ts`. The forced-fallback test also runs one adaptive case on the CPU.
- Verified on AMD RDNA2 (Chrome 157, Windows): `pnpm test:gpu` 2 passed (42 encoder, 13 decode, 26 quadtree cases, fallback); all quadtree cases worst gpuErr/cpuErr = 1.0, 0 leaf-set differences. `pnpm test`, `typecheck`, `build`, `shaders:check` green.
- Limits of the evidence: only the photo default case produces mixed leaf sizes (3x16, 17x8, 908x4); the synthetic cases end all-4 or all-16, and no threshold-edge difference occurred, so that allowance is covered by unit tests only. Flat or repeating images are slow on the GPU (tiled-8 and gradient at 128: about 1.2 s, all blocks unresolved).

### Task 10: overlapped decode oracle (done, uncommitted)
- `src/app/selftest-overlap.ts` adds `overlap-z1`, `overlap-z2`, `overlap-z4`, `overlap-so` (wired into `selftest.ts` after the decode cases; `selftest.spec.ts` asserts all four are present, pass and really ran, and lists any skipped by limits). Input: `dresden-zwinger` 64x64 centre crop, encoded once on the CPU with `encodeOverlapped` and the default quadtree parameters (no coarser threshold; grid leaves 16:11 8:36 4:1280 across the four 80x80 grids). GPU `OverlapDecoder` vs `decodeOverlapped` (6 it, mid-grey start); `overlap-so` uses `dreamTransforms` lambda 0.8 per grid via `updateSO`, 8 it, zoom 2, against the CPU blend of per-grid `decodeReal` with the same s/o. Tolerance `DECODE_TOL` = 1, unchanged.
- Verified on AMD RDNA2 (Chrome 157, Windows): `pnpm test:gpu` 2 passed (49 s). Max GPU-vs-CPU difference 3.05e-5 (z1, z2, so) and 4.58e-5 (z4) grey levels, mean about 5e-6; z4 canvas 256x256 ran (not skipped). GPU step about 16 to 18 ms for all four grids plus blend. The offset convention (k * shift) in `blend.wgsl`, `overlaplayout.ts` and core agrees; no bug found, no agent-owned code changed. `pnpm test` (384 passed, 20 skipped), `typecheck`, `shaders:check`, `build` green.
- Limits of the evidence: one crop, one GPU, greyscale, zoom up to 4, GPU timings include per-submit waits and are not benchmarks.

### Task 11: shader and host review (done, uncommitted)

`shader-reviewer` reviewed `search.wgsl`, `stats.wgsl`, `blend.wgsl`, `qtencoder.ts`, `overlapdecoder.ts` and `encoder.ts` against `gpu.md` and brief §6.3-6.4, with `pnpm shaders:check` and the `/selftest` oracle (85 cases ok on AMD RDNA2, Chrome 157). No high findings, one medium, five low.

- **Medium (accepted, no code change):** flat and repeating images leave almost every block unresolved (completeness check in `refit.ts`), so the GPU quadtree is slower than the CPU on them (gradient/tiled-8 at 128: about 1.2 s GPU vs 0.65 s CPU; constant-256 about 2 s host time). This is the decision 0004 limit, already disclosed in the product honesty rules; an exact-tie shortcut would need a proof and tests and is left for a separate task.
- **Low, fixed:** a stale "stride 8" comment in the `search.wgsl` domain walk and a `////` comment typo in `stats.wgsl` (comment text only; `search-comments.test.ts` green).
- **Low, open:** pipelines and shader modules are rebuilt per level and per call (first qt case about 400 ms vs about 28 ms afterwards; cache per device and size if live re-encoding matters); `searchLevel` and `computeStatsIntermediates` leak buffers if an exception is thrown (use try/finally); a size with no fitting domain (for example 24×24 at size 16) may dispatch zero workgroups, unverified, no selftest case; `blend.wgsl` is greyscale only (colour, M6b).
- **For the author (exercise L3, reading `search.wgsl`):** the reviewer confirmed three barriers (after the `bCopies` load, after publishing the top-4 lists, once per reduction step); the early return `r >= offset + count` is before every barrier and workgroup-uniform; workgroup memory is 8 704 B (RANGE 4), 10 240 B (8), 12 288 B (16 with WG 128); ties use key = domain × 8 + iso. Worth tracing: why the early return is legal before a barrier, why WG is 128 at RANGE 16, and why the bCopies reads are broadcasts.
- **Not checked:** other GPUs and lower-limit hardware; the reviewer ran the oracle in the Playwright MCP browser, not `pnpm test:gpu`.
- **Checks after the comment fixes:** `pnpm test` 384 passed, 20 skipped; `pnpm typecheck`, `pnpm shaders:check` (9 checks), `pnpm build` green; `pnpm test:gpu` 2 passed (50 s).

### Task 12: measurements (done, uncommitted)

Dev page `/selftest?bench=<photo>&size=<n>` (`src/app/selftest-bench.ts`, dispatched from `selftest.ts`, not part of `pnpm test:gpu`; optional `&cpu=1`, `&live=0`; `@tiled-8`, `@constant`, `@gradient` are synthetic images). It publishes `window.__bench` and `window.__selftest.bench`.

**Setup:** AMD RDNA2 (adapter label "amd / rdna-2"), Chrome 157 (headed, installed Chrome), Windows 11, one run per row (no repeats, so timings carry run-to-run noise). Images: greyscale (BT.601 luma) centre crops. Decode: 12 iterations from mid-grey (128). Zoom 2 follows D14: the crop is box-downsampled 2x, encoded, decoded at zoom 2 and compared with the crop. Default parameters (threshold 4, strides 16/8/4). Encode ms is wall time of `encodeAuto` on the GPU path (device ms plus host ms); the first rows follow a warm-up encode.

### Quality (PSNR in dB, GPU encode and GPU decode)

| Image (256x256) | Fixed 8x8 z1 | Adaptive z1 | Adaptive+overlap z1 | Fixed z2 | Adaptive z2 | Adaptive+overlap z2 | Bicubic z2 (CPU study) |
|---|---|---|---|---|---|---|---|
| tetons-snake-river | 30.72 | 35.46 | 35.55 | 28.27 | 30.17 | 30.24 | 33.54 |
| dresden-zwinger | 19.95 | 26.43 | 26.53 | 16.31 | 18.91 | 18.97 | 21.92 |
| hine-scout-troop | 31.17 | 37.19 | 37.47 | 25.87 | 30.65 | 30.77 | 36.02 |
| tetons-snake-river 512x512 | 26.23 | 32.25 | 32.31 | 23.30 | 25.64 | 25.68 | not measured |

- **The zoom invents detail. Bicubic scores higher than every fractal variant at zoom 2 on all three 256 photos** (R14.6). Bicubic numbers come from `studies/results/adaptive.csv` (CPU study, Catmull-Rom); the bench page does not compute bicubic. No method recovers detail the camera did not capture.
- Overlap adds 0.06 to 0.28 dB over the single-grid quadtree at zoom 1 and 0.04 to 0.12 dB at zoom 2, for four encodes. Its value may be visual (fewer block edges), which PSNR does not measure.
- GPU against the CPU study (`adaptive.csv`, threshold 4, same crops): tetons z1 35.46 vs 35.46, z2 30.17 vs 30.17; dresden z1 26.43 vs 26.43, z2 18.91 vs 18.91 (both match to the second decimal); hine z1 37.19 vs 37.51, z2 30.65 vs 31.07 (GPU 0.3 to 0.4 dB lower). The hine leaf counts also differ (GPU 16:41 8:211 4:2596 against CPU 42/220/2544 in the CSV). The oracle allows threshold-edge differences (R10.2); I did not investigate this gap further, so its cause is not established. Overlap rows in the CSV use thresholds 6 and 8, so they are not comparable to the threshold-4 overlap rows here.

### Encode time (ms, GPU path; device = GPU queue time, host = CPU refit and orchestration)

| Image | Fixed 8x8 | Adaptive | Adaptive, one submit | Adaptive+overlap (4 grids) | Unresolved (adaptive) | CPU adaptive (1 grid) |
|---|---|---|---|---|---|---|
| tetons-snake-river 256 | 105 (dev 59, host 47) | 335 (196 + 134) | 265 (156 + 107) | 3197 (666 + 2512) | 22 | 14 172 |
| dresden-zwinger 256 | 109 | 278 (142 + 133) | 331 | 7241 (883 + 6333) | 17 | 18 152 |
| hine-scout-troop 256 | 162 | 257 (143 + 111) | 217 | 3513 (874 + 2622) | 14 | 17 820 |
| tetons-snake-river 512 | 1698 | 3003 (1001 + 1995) | 3228 | 41 893 (4103 + 37 736) | 128 | not run |

- Per-level device and host ms for tetons-snake-river 256 (adaptive): level 16: 256 ranges, 22 unresolved, 16 ms device, 42 ms host; level 8: 924 ranges, 0 unresolved, 50 and 60 ms; level 4: 2952 ranges, 0 unresolved, 130 and 33 ms. Level 4 dominates the device time, as design §8 predicted. All three levels of every row are in `window.__bench` (not stored in the repository).
- **Host time dominates the overlapped encode** (2.5 s of 3.2 s on tetons 256; 37.7 s of 41.9 s at 512): the exact refit of unresolved blocks across four grids. Unresolved counts across the four grids: 367, 754, 288 (256 crops) and 1437 (512). Overlapped encoding at 512 takes about 42 s here; it is not interactive.
- **One submit vs default plan (R11.6, `workBudget: Infinity`):** at 256 the default plan already uses one dispatch per level (3 dispatches in both), and the times differ by -21 % to +19 % in both directions, which is noise. At 512 the default plan used 19 dispatches against 3 (3003 ms vs 3228 ms, one run each). No measurable cost from the cap; no measurable gain either. No device-lost or timeout occurred with either plan on this GPU. Hardware where a single long dispatch would hit the OS timeout was not available.
- **CPU adaptive encode** (`encodeQuadtree`, 256x256, one grid, in the browser's main thread): 14.2 s (tetons), 18.2 s (dresden), 17.8 s (hine), 17.0 s (tiled-8). GPU adaptive on the same images is 257 to 335 ms, about 40 to 70 times faster for the photos. CPU overlapped encode was not run (minutes).

### Slow cases (flat and repeating images, decision 0004)

| Image (256x256) | Fixed 8x8 | Adaptive | Adaptive+overlap | Unresolved (adaptive) | Leaves |
|---|---|---|---|---|---|
| `@tiled-8` (synthetic, repeating) | 3961 ms | 32 809 ms | 136 371 ms | 5376 | 4:4096 |
| `@constant` (synthetic, flat) | 3608 ms | 841 ms | 4492 ms | 256 | 16:256 |

- On the repeating image the GPU adaptive encode takes 32.8 s (31.4 s with one submit), almost all host time (32.6 s), because every block is unresolved and refitted on the CPU. That is about twice the CPU quadtree time for the same image (17.0 s). Overlapped, it takes 136 s. This is the decision 0004 limit, now measured at 256x256, and the product must show progress and the honesty note for such images. The flat image is fast on the adaptive path because the whole image stays at size 16 (256 ranges).
- PSNR of `@tiled-8` is 10.9 dB at zoom 1 for every variant: the generator's blocks do not reconstruct (the images are a stress case for the search, not a quality test). `@constant` is 92.2 dB for every variant (float limit).

### Live overlapped decode, zoom 1 (method of the gpu-decoder smoke check)

100 updates, lambda 0 to 1 to 0, throwaway dream mapping from `selftest-bench.ts` (not the `effects` mapping), m = 8 iterations per update, after 200 iterations, four grids plus blend, `updateSO` each update, readback and `putImageData` to a 2D canvas.

| Image | Canvas | `step` median (worst) ms | Readback and draw median (worst) ms | Input to draw median (worst) ms | Updates per second (median) |
|---|---|---|---|---|---|
| tetons-snake-river | 256x256 | 19.0 (86.3) | 4.5 (10.7) | 24.4 (94.8) | 41 |
| dresden-zwinger | 256x256 | 19.4 (34.9) | 4.6 (12.5) | 24.9 (45.6) | 40 |
| hine-scout-troop | 256x256 | 22.7 (57.3) | 5.4 (12.2) | 28.8 (64.1) | 35 |
| tetons-snake-river | 512x512 | 27.5 (55.1) | 6.6 (13.1) | 37.8 (64.0) | 26 |

`step` includes four 8-iteration decodes and the blend, each submit awaited, so it is not a pure GPU time. The numbers are from one headed Chrome session on one GPU; worst cases include first-use stalls.

### Not measured

Other GPUs (integrated, NVIDIA, Apple, mobile), other browsers, colour, zoom above 2 (zoom 4 is covered by the task 10 oracle only), real flat or repeating photographs (only synthetic `@tiled-8` and `@constant`), more than one run per row, 512x512 for the other photos, CPU overlapped encode, bicubic on the GPU page, the `effects` mapping (the sweep uses a throwaway one), thermal or battery behaviour.

### Notes

- The first bench attempt was cancelled; its throwaway runner and result files were deleted before this run.
- Encoder and decoder code were not changed by this task; `selftest-bench.ts` and the `?bench` dispatch in `selftest.ts` are the only source additions.
