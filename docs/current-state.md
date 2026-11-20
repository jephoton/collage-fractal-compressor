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
  and L2 (CPU decoder body) done. L3 (read `search.wgsl` with `gpu-tutor`)
  unblocks when the `gpu-encoder` spec lands.
- Setun-K brief parked for after the hackathon: [briefs/setun-bitnet.md](briefs/setun-bitnet.md).

## Next step

1. ~~git + public repo~~, ~~guard hook check~~, ~~`core-codec` (tasks 1–9)~~ done.
2. **Spec `confidence-study` (M2, the riskiest assumption).** Decide whether
   collage error predicts true zoom error vs a local-variance baseline. Adds
   `pnpm study`, Spearman correlation in `metrics.ts`, and writes
   `studies/results/confidence.csv`. Needs study images + `test-images/SOURCES.md`.
   Record the go/no-go as `docs/decisions/0003-…` before `gpu-encoder`.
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
- `test-images/SOURCES.md` does not exist yet; create it with source + licence
  per image when the first hero/study images are added (M1–M2).
- A fast-check property surfaced that the encoder needs images ≥ 2× the range
  size (an 8×8 image has no 16×16 domain); `encodePlane` throws "no domains fit"
  with a clear message, and a unit test pins that behaviour.
- `decoder.test.ts` auto-detects the author-owned stub (catches "not
  implemented") and skips the 4 behaviour tests so the suite stays green; they
  activate the moment the body is implemented. No manual toggling needed.

## Known risks / open questions

- Hook trigger names and custom-agent fields follow Kiro's docs as of
  November 2026 but haven't been loaded in Kiro yet.
- The confidence heat-map depends on the M2 study; provenance does not.
- Steering references the whole brief; narrow it if credit use is high.
- Licences for the study dataset and hero photos must be checked and recorded.
