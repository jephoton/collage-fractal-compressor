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

- No application code yet.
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
    - `wgsl-validate`, `core-tests`, `usage-journal`: not yet exercised (no
      `src/`, `.wgsl`, or `package.json` yet; `core-tests` runs `pnpm test`, so
      it will fail until the `core-codec` scaffold lands — expected).
  - Custom agents: `.kiro/agents/` (gpu-tutor, shader-reviewer) — loaded, not yet used.
  - MCP: `.kiro/settings/mcp.json` (Playwright with Chrome) — not yet exercised.
- Kiro run guide: [kiro/handoff.md](kiro/handoff.md); paste-ready prompts:
  [kiro/prompts.md](kiro/prompts.md); spec inputs:
  [kiro/spec-seeds.md](kiro/spec-seeds.md); write-up journal:
  [kiro/usage-journal.md](kiro/usage-journal.md).
- Author learning track: [learning/track.md](learning/track.md). L1 (the
  least-squares derivation) is done; L2 waits on spec `core-codec`.
- Setun-K brief parked for after the hackathon: [briefs/setun-bitnet.md](briefs/setun-bitnet.md).

## Next step

1. ~~git + public repo~~ done; ~~guard hook check~~ done.
2. Still outstanding from handoff §0: check the official Devpost rules,
   `cargo install naga-cli` (installs the naga shader validator; needed only
   from M3, hooks warn-and-skip without it), confirm Chrome for Playwright MCP.
   Kiro credits: request already submitted; extra credits pending but current
   balance is sufficient to proceed.
3. Spec `core-codec` in progress (scaffold + CPU reference codec, greyscale,
   8×8 ranges). First task is the pnpm/Vite/Vitest/fast-check scaffold, which
   also unblocks the `core-tests` hook.
4. Author: L1 (least-squares derivation) done. L2 (CPU decoder) unblocks
   when `core-codec` delivers `isometry.ts`, `fit.ts`, the decoder stub and tests.

## Known findings

- `guard-author-owned` intercepts deletions as well as writes; matcher widened
  accordingly. Removing an author-owned stub needs the `.kiro/allow-author-edits`
  override, deleted afterwards.
- `core-tests` runs the full Vitest suite on every `src/core` save (180s
  timeout). Revisit scoping/timeout if it gets slow as properties accumulate.
- `test-images/SOURCES.md` does not exist yet; create it with source + licence
  per image when the first hero/study images are added (M1–M2).

## Known risks / open questions

- Hook trigger names and custom-agent fields follow Kiro's docs as of
  November 2026 but haven't been loaded in Kiro yet.
- The confidence heat-map depends on the M2 study; provenance does not.
- Steering references the whole brief; narrow it if credit use is high.
- Licences for the study dataset and hero photos must be checked and recorded.
