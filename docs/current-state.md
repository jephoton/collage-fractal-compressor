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

- No application code yet. Not a git repository yet.
- Kiro setup ready, unverified inside Kiro itself:
  - Steering: `.kiro/steering/` (product, tech, structure, collaboration, gpu)
  - Hooks: `.kiro/hooks/` (guard-author-owned, wgsl-validate, core-tests,
    usage-journal); scripts in `scripts/hooks/`. The guard script was tested
    locally with sample payloads; Kiro's real payload format is undocumented.
  - Custom agents: `.kiro/agents/` (gpu-tutor, shader-reviewer)
  - MCP: `.kiro/settings/mcp.json` (Playwright with Chrome)
- Kiro run guide: [kiro/handoff.md](kiro/handoff.md); paste-ready prompts:
  [kiro/prompts.md](kiro/prompts.md); spec inputs:
  [kiro/spec-seeds.md](kiro/spec-seeds.md); write-up journal:
  [kiro/usage-journal.md](kiro/usage-journal.md).
- Author learning track: [learning/track.md](learning/track.md). L1 (the
  least-squares derivation) is unblocked now.
- Setun-K brief parked for after the hackathon: [briefs/setun-bitnet.md](briefs/setun-bitnet.md).

## Next step

1. Handoff guide §0: credits, rules check, git + public repo, naga, Chrome.
2. Handoff guide §1: confirm Kiro loads steering, hooks, agents, MCP.
3. Start spec `core-codec`; meanwhile do learning exercise L1.

## Known risks / open questions

- Hook trigger names and custom-agent fields follow Kiro's docs as of
  November 2026 but haven't been loaded in Kiro yet.
- The confidence heat-map depends on the M2 study; provenance does not.
- Steering references the whole brief; narrow it if credit use is high.
- Licences for the study dataset and hero photos must be checked and recorded.
