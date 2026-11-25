# Kiro usage journal

Raw material for the submission's "how Kiro was used" write-up. Judges look
for a thoughtful strategy, a variety of Kiro features used impactfully, and
experimentation. Record what actually happened, including what didn't work.
The `usage-journal` hook appends to the Log automatically; add your own notes too.

## What to capture per feature (fill in as you go)

### Surfaces (IDE, CLI, Web, Crew)
Which you used, for what, and how they differed. Plan: IDE for specs and
hooks; try the CLI with the `shader-reviewer` agent or for study runs; note
differences honestly. Leave out surfaces you didn't try.

### Custom agents
- `gpu-tutor`: read-only Socratic tutor for the learning track. Evidence to
  capture: a moment it helped you understand something without giving the answer.
- `shader-reviewer`: reviews GPU code, runs naga and the self-test via
  Playwright MCP. Evidence: issues it found.

### Agent hooks
- `guard-author-owned` (PreToolUse): blocks agent edits to learning files. Evidence: a time it fired.
- `wgsl-validate` (PostFileSave on `.wgsl`): naga validation. Evidence: shader errors caught before the browser.
- `core-tests` (PostFileSave on `src/core`): tests + properties on every agent edit.
- `usage-journal` (Stop): keeps this log current.

### Spec-driven development
How specs were split (8 specs in milestone order, riskiest assumption second),
Design-First variant, how requirements were written for property extraction,
how author-owned tasks were handled. Compare with any vibe-coded parts.

### Steering
Strategy: always-on product/tech/structure/collaboration; `gpu.md` scoped by
`fileMatch` to GPU files; file references to the brief. Which made the biggest
difference, and anything you changed after seeing Kiro's behaviour.

### MCP
Playwright MCP lets Kiro open the real app in Chrome and read the WebGPU
self-test results, which it otherwise can't see. Evidence: GPU bugs found this way.

### Property-based testing
Which requirements became properties (see `docs/kiro/spec-seeds.md`, [P]).
Evidence: any shrunk counterexample that found a bug unit tests would have missed.

### Powers
Which powers you installed and used (e.g. a deploy power), or that you didn't, and why.

### Other tools (disclosure)
Claude (Anthropic) was used outside Kiro to research and write the design
brief and steering drafts and to review diffs. All application code was
written by Kiro or by the author.

## Log

<!-- One line per notable event: date | feature | what happened -->
- 2026-11-19 | hook (guard-author-owned) | First run inside Kiro. Creating the `src/core/decoder.ts` stub was allowed (file did not exist); editing its body was blocked with exit 2 ("waiting for author") and the tool was not executed. Finding: the hook also intercepts the delete tool, not just writes, so removing the test stub required the documented `.kiro/allow-author-edits` override. Stub cleaned up afterwards; override removed.
- 2026-11-19 | spec + steering/hooks | Committed the guard-author-owned matcher fix (now covers deletions). Created the `core-codec` design-first spec (requirements/design/tasks) from spec-seeds §1: all 7 [P] lines kept as required fast-check properties; decoder body marked [WAITING FOR AUTHOR] (L2). Spec left uncommitted pending author review.
- 2026-11-19 | spec + PBT + hook (core-tests, guard-author-owned) | Ran core-codec tasks 1–7. Scaffolded pnpm/Vite 8/Vitest 5/fast-check 4 (strict TS 7, ESM), then built image/isometry/fit/metrics/encoder with property tests each. A fast-check property caught that the encoder needs images ≥ 2× the range size (8×8 has no 16×16 domain) — shrunk to a minimal 8×8 counterexample; pinned the behaviour with a unit test. strict-TS `noUnusedLocals` caught an unused `oStar` in fit.ts. Created the author-owned decoder stub (guard allowed creation); its 4 behaviour tests auto-skip until the body exists. 37 pass / 4 skip, typecheck clean. Task 8 (decoder body) left for author (L2).
- 2026-11-19 | PBT | Extracted dequantiseS/dequantiseO in fit.ts (shared inverse of quantiseS/O) and added 6 tests, incl. an exact code round-trip and a property that dequantise(quantise(x).code) equals quantise's returned value. Removed the duplicated inline dequantise formula in encoder.test.ts. 43 pass / 4 skipped, typecheck clean.
- 2026-11-20 | PBT (author code) | The contraction-bound property caught bugs in the author's hand-written decoder (L2): range-block writes had row and column swapped and ignored the block origin (rx, ry), so most pixels were never written and kept their start values. fast-check shrank it to an all-black 16×16 image at 4 iterations, where starts of 0 and 255 stayed 255 apart. Row/column fixed first; the property still failed (255 vs a bound of 254), pointing at the missing origin.
- 2026-11-19 | PBT + hook (guard-author-owned) | Pinned the decoder PSNR floor at 45 dB in decoder.test.ts (measured ~51.6 dB on the gradient) so decode regressions fail loudly — during review the un-pinned test had silently passed at 15 dB and 5.6 dB while the author's precompute refactor had bugs. Applied author-requested cosmetic cleanups to the author-owned decoder.ts (doc comment, spacing, tiling-invariant note) using the documented .kiro/allow-author-edits override, removed afterwards. 47 pass, typecheck clean.
- 2026-11-19 | hook (guard-author-owned) | While trying to split commit cd0dc1c (which had bundled the author's hand-written decoder body with an assistant cosmetic pass), the guard hook blocked a write to reconstruct a pre-cosmetic decoder.ts — correctly preventing an agent from rewriting author-owned code even mid-git-surgery. Aborted the rewrite and restored history from a backup branch; no history lost. Reinforced that the split needs the author to do the decoder.ts revert, not the agent.
- 2026-11-19 | spec | Drafted the confidence-study design-first spec (requirements/design/tasks) from spec-seeds §2 — the riskiest-assumption study (does collage error predict true zoom error vs a local-variance baseline). [P] properties for Spearman and variance; true RMS defined as decoded-zoom vs real original so the study can't validate itself; bootstrap CIs for the go/no-go. Two author tasks: supply licence-clean study images, and write the 0003 go/no-go decision. Left uncommitted for review.
- 2026-11-20 | spec (run-all tasks) + PBT + sub-agents | Ran confidence-study tasks 1-8 via the task orchestrator (one sub-agent per task). Added spearman/localVariance (src/core) and studies/ libs (csv, bicubic, bootstrap), pipeline, CSV, summary, pnpm study wiring. PBT triage corrected three fast-check counterexamples that were test-generator bugs, not code: Spearman `[0,-0]` and arbitrary-permutation reverse (anti-correlation only holds for a sorted series), and variance `[0,5e-324]` denormal underflow. Surfaced a real block: the study needs decode at zoom k in {2,4} but author-owned decoder.ts throws for zoom>1 (L2 did zoom=1 only), so the pipeline yields clean pendingDecoder skips and no CSV rows yet. pnpm study verified via the R6.3 no-images path (clear message, exit 1). 110 pass / 1 skipped (gated L2 end-to-end test). Tasks 9 (author go/no-go decision) and 10 (close-out, DAG-blocked behind 9) left for author. Nothing committed.
- 2026-11-20 | spec (run-all tasks) | Committed the confidence-study work as 9 atomic Conventional-Commits commits on main (spec docs, core metrics, build tooling, four studies commits, SOURCES template, journal). Per a mid-session instruction, the commit policy is now: default to not committing for one-off requests, but do make atomic commits when running a bulk task like a spec tasklist. No push.
- 2026-11-20 | spec (confidence-study task 2) | Fetched 8 study images from Wikimedia Commons via its API, checking each licence tag (LicenseShortName = Public domain; skipped a CC BY-SA candidate), cropped to 512x512 greyscale PNG and recorded sources in test-images/SOURCES.md. Commons rate-limited (HTTP 429) the first batch of searches; throttled requests worked. pnpm study now loads all 8 images and reaches decode, then skips every (image, k) as pendingDecoder because the author-owned decoder does not handle zoom>1 yet.
- 2026-11-20 | spec (confidence-study) + tests | Checked the author's zoom-k decoder: the suite passed at k=1 but a throwaway zoom-2 probe crashed in makePlane, exposing three bugs (prev sized to the start image, enlarge loop reversed, domain size unscaled) that cancel out at k=1. After the author fixed them, four studies tests failed because they asserted the old "decoder pending" state; rewrote them to assert real rows, plus a bound on zoom error for a smooth image. 112 pass. pnpm study (~30 s, 8 images, 10,240 blocks) reported GO: collage Spearman 0.989 vs variance 0.950 at k=2, 0.965 vs 0.946 at k=4, non-overlapping 95% CIs. Decision 0003 left to the author.
- 2026-11-20 | spec (confidence-study) | Re-ran the bootstrap resampling whole images instead of blocks (one-off script over confidence.csv). The block-level GO at k=4 did not survive: collage-minus-variance gap 0.019, 95% CI [-0.006, 0.035], collage better on 5/8 images. At k=2 it held: gap 0.039 [0.022, 0.062], collage better on 7/8. The block-level intervals had been too narrow because blocks within one photo are correlated.
- 2026-11-20 | spec (confidence-study) | Added 16 more public-domain study images chosen by a selection rule fixed before seeing results (24 total, 30,720 blocks) and re-ran the study plus the image-level bootstrap. k=2 held (gap +0.037 [+0.022, +0.053], collage better on 21/24). The narrow k=4 win from 8 images disappeared (gap -0.001 [-0.017, +0.013], 15/24); the block-level pnpm study summary also flipped to NO-GO at k=4.
- 2026-11-20 | PBT (gpu-encoder) | Property 12 (fast-check) disproved the claim that an f32 error evaluation matches f64 to 1e-3: 8,454 of 20,000 pairs exceeded it, by up to about 0.63 grey². This drove the D11 redesign (centred moments, top-4 finalists, host f64 re-rank, ε completeness check).
- 2026-11-20 | custom agent (shader-reviewer) + MCP (Playwright) | First use of both in gpu-encoder task 12. The reviewer opened /selftest through the Playwright MCP, read the 42-case table, and reported findings: one high (no default dispatch cap against the GPU watchdog), one medium (flat and similar images 88–100 % unresolved, so the host scan is slower than the CPU), and several low.
- 2026-11-20 | hook (wgsl-validate) | No hook output was seen when agents wrote .wgsl files. Pending user check: add a stray `;` to search.wgsl in the IDE, save, confirm naga's error appears, revert.
- 2026-11-20 | PBT (gpu-encoder) | Property 5 (limits monotone in image size) found the spec's claim false: "first image has no more pixels" does not imply smaller limits (16×1000 has 124 domains, 100×100 has 121). Amended R4.3 and Property 5 to per-dimension monotonicity.
- 2026-11-20 | spec (run-all tasks, parallel sub-agents) | Ran gpu-encoder tasks 1-13 through the task orchestrator, up to four sub-agents at once on disjoint files, one atomic commit per task (tasks 3 and 4 combined because buffers.ts and candidate.ts import each other). The spec was revised mid-run after Property 12 failed (D11), with the author choosing host re-ranking. Result: 42 /selftest cases match the CPU exactly; 512x512 GPU 315 ms vs CPU 31.7 s. L3 unblocked.
- 2026-11-23 | MCP (Playwright) + Playwright script | Built an animated /explainer page that runs the real src/core codec on a study photo, checked all 16 scenes as stills, and recorded a 2:59 video (docs/media/collage-pipeline.webm, 19.5 MB, needed Playwright's ffmpeg). The stills exposed two honest results that went into the captions: at 4x, Collage scores 24.0 dB vs the real photo, below plain pixel-repeat at 27.0 dB; and decoding converges to only ~27 dB with fixed 8x8 blocks. Not committed.
- 2026-11-23 | (no Kiro feature; throwaway CPU experiments) | Pivot experiments on the real src/core codec: dream effect (|s| pushed to 0.996) gives an etched look and converges to the same picture from black and white starts; cross-image collage at 8x8 does not show the source texture, even with contrast locked high. A quadtree prototype (16/8/4, decoded by the author's decoder unchanged) raised zoom-1 PSNR from 29.0 to 32.9 dB and zoom-2 from 26.6 to 28.3 dB, still below bicubic (30.9). Script deleted; images left in the temp folder.
- 2026-11-23 | (no Kiro feature; throwaway CPU experiment) | Block-edge blending on the dream and zoom: overlapped grids (4 shifted encodings, tent-weighted average) removed the visible grid and raised adaptive accuracy to 34.9 dB at zoom 1 and 29.3 dB at zoom 2 (bicubic 30.9); post-decode edge smoothing blurred the image and lowered adaptive zoom-1 accuracy to 27.9 dB. Script deleted; images in the temp folder.
- 2026-11-23 | (no Kiro feature; throwaway CPU experiment) | Tested code-level effects: iterating photo A's code from photo B for 1-3 rounds (B survives only as speckle grain; 8-10 dB from B), and mixing A's and B's block rules (morph frames are neither a crossfade nor a paste, 17.8/18.0 dB from each, but look like texture noise). Concluded the visual effects are not a defensible edge over AI. Script deleted; images in the temp folder.
- 2026-11-23 | (no Kiro feature; throwaway CPU experiment) | Droste prototype on Dresden 512: a plain exact self-copy nests cleanly and its zoom loops (1x and 4x frames look identical, max pixel difference 135.5 from a few pixels); the fractal-code version with fitted brightness came out washed-out and blocky; the first Escher-twist render did not yet show the spiral. Dream on 5 more photos: strongest on faces and fabric, subtle on landscapes. Script deleted; images in the temp folder.
- 2026-11-23 | (no Kiro feature; planning) | Author chose option A (real-time 'living photo': dream slider, infinite zoom, adaptive blocks with overlapped grids) and dropped the Escher spiral. Drafted docs/decisions/0005-living-photo-pivot.md (status Proposed) with the experiment results and re-cut milestones; steering, brief and spec seeds not changed yet.
- 2026-11-23 | spec (gpu-decoder tasks 1-6 via the orchestrator) | The guard-author-owned hook allowed the one-time creation of decode.wgsl; the host-side sentinel probe reports "waiting-for-author" so pnpm test:gpu stays green while the body is empty. Two sub-agent runs were interrupted by network errors and resumed from partial work.
- 2026-11-25 | (no Kiro feature; throwaway measurement) | Compared the fractal codec with JPEG, WebP and AVIF (Pillow) on 6 greyscale 256x256 study crops at matched file size. Fixed 8x8 at 3,200 bytes: fractal 24.5 dB mean vs JPEG 25.0, AVIF 27.1. Adaptive at 8-12.5 KB: fractal 29.2 vs JPEG 30.1, WebP 33.2, AVIF 33.5. Fractal lost to every format on every image. Script deleted; data in the temp folder.
- 2026-11-25 | (no Kiro feature; throwaway prototype) | Tried six rule-edit effects on 256x256 crops of 3 photos (CPU encode once, edit transforms, `decodeReal` from mid-grey, 12 iterations, 3–4 strengths each). Abstraction (s towards 0, block mean kept) is the cleanest and degrades smoothly. Detail negative looks good at t ≥ 0.75. Glitch works at 5–20%, falls apart at 50%. Drift is already torn into a mosaic at 4 px, so it needs sub-block amplitudes. Kaleidoscope is mostly noise; a flip (iso+4) keeps the most structure. Shimmer at ±10% on s changes frames by 0.5–2.6 grey levels, too small to see, so it needs a larger amplitude. Script deleted; PNG strips in the temp folder (`effects`).
- 2026-11-26 | custom agent (shader-reviewer) + MCP (Playwright) | Reviewed the author's decode.wgsl and decoder.ts: naga clean, /selftest read in a real browser showed all 13 decode cases real with max error 3.4e-5 grey levels. No high findings; one medium (no evidence all 8 isometries are exercised) closed with a synthetic-encoding test.
- 2026-11-26 | MCP-free Playwright script (throwaway) | Ran the gpu-decoder live-slider smoke check (/selftest?live=dresden-zwinger) on AMD RDNA 2 + Chrome 157: median input-to-draw 15 ms (~65 updates/s, step(8) 6.5 ms), worst 21 to 29 ms; warm vs cold max difference 0.096 grey levels. Script deleted.
- 2026-11-26 | spec (gpu-decoder) + hook (guard-author-owned) | Once the author's decode.wgsl body landed (commit 2dc4eef), the host probe flipped `env.decodeShader` from "waiting-for-author" to "implemented" and the 13 decode cases ran for real without any change to the stub, host or tests; the Playwright spec fails if a case is still waiting after that. The guard hook kept agents out of decode.wgsl throughout.