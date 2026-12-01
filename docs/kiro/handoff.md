# Kiro handoff guide

Step-by-step for running the project in Kiro. Everything Kiro needs is in
`.kiro/`; the design is in `docs/briefs/fractal-webgpu.md`; the author's
hand-written parts are in `docs/learning/track.md`. The exact text to paste
into Kiro at each step is in [prompts.md](prompts.md).

## 0. Before opening Kiro

- [ ] Request Kiro hackathon credits (deadline 1 December 2026).
- [ ] Check the official rules on using AI tools besides Kiro; the disclosure
      text is in `docs/kiro/usage-journal.md`.
- [ ] `git init`, first commit of `docs/`, `.kiro/` and `scripts/`, then create
      the **public** GitHub repo and push, so the history shows Kiro's work
      from the start. `.kiro/` must never be git-ignored.
- [ ] `cargo install naga-cli` (shader validation hook).
- [ ] Google Chrome installed (Playwright MCP uses it for WebGPU).

## 1. Check that Kiro picked everything up

Open the folder in the Kiro IDE, then run the orientation prompt (prompts.md §1).

| Panel | Expect | If not |
|---|---|---|
| Steering | product, tech, structure, collaboration (always); gpu (fileMatch) | Check the front matter in `gpu.md` |
| Hooks | guard-author-owned, wgsl-validate, core-tests, usage-journal | Trigger names were taken from Kiro's docs (`PreToolUse`, `PostFileSave`, `Stop`); if one shows as invalid, recreate it in the Hooks UI with the same settings |
| Agent picker | gpu-tutor, shader-reviewer | Check `.kiro/agents/*.json` against the current custom-agent docs |
| MCP | playwright connected | `.kiro/settings/mcp.json`; needs Node and Chrome |

Quick hook test: ask Kiro to create `src/core/decoder.ts` as a stub, then ask
it to implement the body; the second write should be blocked.

## 2. Specs, in order

For each section of `docs/kiro/spec-seeds.md`, create a **Feature spec,
Design-First** with a prompt like:

> Create a design-first spec named `core-codec` from section 1 of
> #[[file:docs/kiro/spec-seeds.md]]. Design: cite the brief sections it lists
> rather than restating them. Keep every requirement marked [P] as a
> property-based test with fast-check. Mark author-owned tasks as
> "waiting for author" per collaboration.md.

Per spec:
1. Review requirements: are the [P] properties there and testable? Edit before approving.
2. Review the design and tasks; check author-owned tasks are stubs only.
3. Run tasks. Let hooks run; read what they catch.
4. GPU specs: switch to `shader-reviewer` and ask for a review.
5. Do your learning-track exercise if one unblocked.
6. Ask Claude to review the diff against the brief, then commit
   (Conventional Commits, one logical change each).

Spec order: `core-codec` → `confidence-study` → `gpu-encoder` → `gpu-decoder`
→ `provenance-confidence` → `colour-quadtree` → `product-ui` → `deploy`.

**`gpu-decoder`:** complete (M4). Task 7 (the body of
`src/gpu/shaders/decode.wgsl`, exercise L4) was written by the author; tasks 8–10
(shader review, live-slider smoke check, close-out) are done. L4 is marked done in
`docs/learning/track.md`. Milestone status: `docs/roadmap.md`.

**`adaptive-blocks`:** complete (M5), no author tasks. Quadtree encoder (CPU and
GPU), overlapped grids and the GPU overlapped decoder, with oracles on `/selftest`
and a dev bench page. Decision 0008 is Proposed; the author accepts it.

**`effects`:** complete (M6), no author tasks. Dream and abstraction, detail
negative, kaleidoscope, shimmer, scale-ladder zoom to 1024×, the pacer, the
`/viewer` dev page with a block inspector, the filter-check study and the ladder
study. Decisions 0009 and 0010 are Proposed. Author: accept or amend them, and
judge kaleidoscope order and shimmer amplitude by eye on `/viewer` (Q3, Q4).


**`colour`:** complete (M6b), no author tasks. Three-plane 4:2:0 colour on the GPU and the
CPU path, chroma switches on `/viewer`, colour oracle on `/selftest`, `pnpm study:colour`.
Decision 0011 is Proposed: the author accepts it and decides by eye whether kaleidoscope
should also act on chroma.

**`product-ui`:** complete (M7a), no author tasks. The one-page product at `/`
(`src/app/index.html`, `src/app/product/`), the CPU encoder in a Web Worker, yielding and
abortable GPU host loops (`src/gpu/hostloop.ts`, step generators in `refit.ts`), and the drawer
cases on `/selftest`. Decision 0012 is Accepted. Both reviewers ran (semantic_reviewer and
shader-reviewer); every high and medium finding is fixed. Q3: the author kept the encode at 512
(2.8 to 7.7 s measured). `deploy` (M7b) is done: Vercel, https://collage-fractal-compressor.vercel.app. Next: M8 (video, Devpost text; L5 before recording).

**After `confidence-study`:** the go/no-go is recorded as
[decision 0003](../decisions/0003-confidence-go-no-go.md) (2026-11-28): evidence mixed, the
heat-map is not shipped.

## 3. Experiment on purpose (the judges reward it)

- **Surfaces:** run at least one task or review from the Kiro CLI with the same
  `.kiro/` config, and note how it differed from the IDE.
- **Powers:** browse the powers catalogue; install one only if it does real
  work here (for example a deploy power for the `deploy` spec). Log it either way.
- **Steering:** if Kiro keeps making the same mistake, fix it with a steering
  change and note the before/after in the journal.

## 4. Write-up and video

- Turn `docs/kiro/usage-journal.md` into the write-up (one section per judge
  question; evidence over adjectives).
- Video (3 minutes or less): problem → hero moment (zoom, hover provenance,
  compare with AI) → confidence chart → how it works (pumpkin) → Kiro in 20 seconds.
