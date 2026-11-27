# Implementation Plan: colour

## Overview

Requirements-first. Each top-level task is one coherent unit with test sub-tasks first
(TDD): write the failing tests derived from the acceptance criteria, confirm they fail for
the expected reason, then implement the smallest change that passes. Property tests marked
**[P]** are required, run in Node and ship in the same top-level task as the code they cover
(Property numbers refer to `design.md`, "Correctness Properties"). Every test here is
required, because the project rules require tests with every `src/core` function.

Ownership: **no author task in this spec.** `src/core/decoder.ts` and
`src/gpu/shaders/decode.wgsl` are never edited (the `guard-author-owned` hook blocks it; do
not work around a block). `ladder.wgsl` and `present.wgsl` are agent-owned; comment the why
(shift, conversion, no barrier) as `gpu.md` requires. `decoder.ts` in `src/gpu` is not
changed by this spec.

Prerequisites: `naga` on PATH, Google Chrome installed, network access for task 5.2
(Wikimedia Commons), `effects` done. Tasks that need a browser (9.2, 10, 13) need a desktop
session with a GPU; start the dev server with `pnpm dev` as a background process and stop it
afterwards.

Order: core (1 to 3), checkpoint (4), test images (5, can run in parallel with 1 to 3), colour
encoder (6), GPU shaders and host (7), live viewer (8), selftest oracle (9), dev viewer (10),
checkpoint (11), review (12), measurements (13), effects in colour (14), close-out (15).

No commits unless the author asks. Leave the working tree for review.

## Tasks

- [x] 1. Colour planes (`src/core/colour.ts`)
  - [x] 1.1 Write failing tests (`src/core/colour.test.ts`)
    - **[P] Property 1** (full-size round trip within 0.1 levels; also run the 8 corners and
      the grey axis exhaustively and record the observed maximum in the test comment),
      **[P] Property 2** (grey stays grey, exact round trip, `isGreyscale`), **[P] Property 3**
      (chroma 2 × 2 means, sizes, range), **[P] Property 4** (`checkColourSize`).
    - Unit tests: RangeErrors (odd size, 31, 33, 0, non-integers); alpha ignored; `isGreyscale`
      with tolerance 0 and 8 (boundary just below, at and just above); a hand-computed
      2 × 2 example for pure red, green and blue; clamping of out-of-gamut chroma.
    - Fixtures: seeded synthetic RGBA generators in the test file (not PNGs).
    - _Requirements: 1.1–1.7_
  - [x] 1.2 Implement `checkColourSize`, `isGreyscale`, `rgbaToPlanes`, `planesToRgba`,
    `yccToRgb8` and the `ColourPlanes` and `ColourEncoding` types
    - Use `downsample2x`, `rgbToYCbCr`, `yCbCrToRgb`, `clamp255` from `image.ts`; do not
      change existing exports. Imports only from `src/core`.
    - _Requirements: 1.1–1.4_

- [x] 2. Ladder shift (`src/core/ladder.ts`)
  - [x] 2.1 Write failing tests (extend `src/core/ladder.test.ts`; existing tests unchanged)
    - **[P] Property 9** (shift 0 or omitted equals the current result), **[P] Property 10**
      (shift 1 equals the canvas sampled at `floor(c / 2)`; shift 2 or −1 throws), **[P]
      Property 13** (chroma overhang clamps like luma).
    - Unit tests: a pinned small example worked by hand for one level; the odd/even case
      (ox odd and i odd) that the rejected option A of D3 gets wrong.
    - _Requirements: 4.2, 4.3, 4.6, 4.7_
  - [x] 2.2 Implement the optional `shift` in `ladderView`
    - `floor((ox + off(i)) / 2^shift)` then the existing clamp; RangeError for other values.
    - _Requirements: 4.2, 4.7_

- [x] 3. Chroma settings and the colour window (`src/core/colour.ts`)
  - [x] 3.1 Write failing tests (extend `src/core/colour.test.ts`)
    - **[P] Property 6** (`chromaSettings` valid, faithful, neutral), **[P] Property 7** (all
      switches off equals neutral and the encoding's own s and o), **[P] Property 8** (composed
      |s| ≤ sMax and the real decode converges from two starts), **[P] Property 11** (grey
      colour windows are grey), **[P] Property 12** (level 0 window equals `planesToRgba`).
    - Decision table: all 32 subsets of switches against the five effects; assert which
      effects survive in the chroma settings.
    - Unit tests: `DEFAULT_CHROMA_SWITCHES` (kaleidoscope true, rest false); RangeErrors for
      base or transform sizes that do not match (chroma not half of luma, transforms that do
      not tile).
    - Images 32 to 64 px; 25 to 50 runs for the canvas-based properties.
    - _Requirements: 3.2–3.5, 4.1, 4.4, 4.5_
  - [x] 3.2 Implement `chromaSettings`, `DEFAULT_CHROMA_SWITCHES`, `colourWindow`
    - `colourWindow` calls `ladderView` with shift 0 for Y and 1 for Cb and Cr and converts with
      `yccToRgb8`. No change to `effects.ts`.
    - _Requirements: 3.2, 3.6, 4.1_

- [x] 4. Checkpoint: core complete
  - Ensure `pnpm test` and `pnpm typecheck` pass; ask the user if questions arise.

- [x] 5. Colour test material
  - [x] 5.1 Fixture and script scaffolding
    - `src/core/synthetic.ts` gains `syntheticColour(w, h, seed)` (seeded RGBA with smooth and
      textured regions; test first in `synthetic.test.ts`). `scripts/make_colour_crops.py` (Python with Pillow, the tool that made the greyscale crops; Node has no Lanczos resizer here):
      reads a list of Commons file titles from a constant, fetches the licence tag through the
      Commons API (prints it, exits non-zero unless it is "Public domain"), downloads, resizes
      the short side to 1024 with Lanczos, centre-crops 512 × 512, runs the greyscale check of
      R8.5 and writes `test-images/colour/<name>.png`.
    - _Requirements: 8.3, 8.4, 8.5_
  - [x] 5.2 Fetch the colour crops and record sources
    - Candidates from `SOURCES.md` whose originals are colour: `dresden-zwinger`,
      `abergavenny`, `apollo8-earthrise`, `earth-apollo17`, `blue-marble-west`,
      `documerica-rowan`, `documerica-class`. Keep at least four that pass the colour check
      and the licence check. Add rows to `test-images/SOURCES.md`. Do not modify the existing
      greyscale files. If the network is unavailable, stop and report; do not invent files.
    - _Requirements: 8.1, 8.2, 8.5, 12.3_

- [x] 6. Colour encoder (`src/gpu/colourencoder.ts`)
  - [x] 6.1 Write failing tests (`src/gpu/colourencoder.test.ts`, injected fake encoders)
    - **[P] Property 5** (three encodes tile their planes; sizes; |s| ≤ sMax) using the CPU
      path on small synthetic planes.
    - Fake `encode` injection: all GPU; the Cb plane fails (CPU for Cb only, first fallback
      reported, Y and Cr results kept, Y not re-encoded); `forceFallback` (all CPU); device
      lost on Y (Cb and Cr use the CPU with the same code); timings add up.
    - _Requirements: 2.1–2.6_
  - [x] 6.2 Implement `encodeColour`
    - Three `encodeAuto` calls with the same options; device acquired once; aggregate result.
    - _Requirements: 2.1–2.5_

- [x] 7. Colour on the GPU: ladder shift and colour present
  - [x] 7.1 Write failing tests
    - `src/gpu/ladderlayout.test.ts`: **[P] Property 14** (shift in pack and unpack; 0 and 1
      only; 48 bytes). `src/gpu/ladder.test.ts` (fake device): `run` with `shift` writes it;
      omitted writes 0. `src/gpu/present.test.ts`: `drawColour` records one render pass and one
      `draw(3)`, builds a four-entry bind group, creates the colour pipeline in `create`, and the
      grey `draw` is unchanged (existing tests untouched); RangeErrors for bad sizes.
    - Comment lint tests for both shaders extended: `ladder-comments.test.ts` pins the shift
      explanation; a present comment lint pins the BT.601 inverse, the clamp and "no barrier".
    - _Requirements: 5.1–5.3_
  - [x] 7.2 Write the shader changes
    - `ladder.wgsl`: `pad0` becomes `shift`, applied as in the design. `present.wgsl`: bindings
      2 and 3, `fs_colour`. Run `pnpm shaders:check`. Comment the why.
    - _Requirements: 5.1–5.3, 11.3_
  - [x] 7.3 Implement the host changes
    - `ladderlayout.ts` (`shift` field), `ladder.ts` (`LadderRun.shift`), `present.ts`
      (colour pipeline and layout, `drawColour`). Failures stay `GpuFailure`.
    - _Requirements: 5.1, 5.2, 5.6_

- [x] 8. Colour live viewer (`src/gpu/liveviewer.ts`)
  - [x] 8.1 Write failing tests (extend `src/gpu/liveviewer.test.ts`; existing tests unchanged)
    - Colour init creates three rigs and one colour present; a frame with a changed λ and the
      default switches writes `updateSO` on Y only (chroma neutral, not rewritten), runs three
      steps, three ladder passes at the same level with shifts 0, 1, 1, and one colour draw;
      switching dream onto chroma writes the two chroma s/o buffers once; a kaleidoscope change
      writes all three transform buffers once and allocates nothing; the Pacer gets the sum of
      the three step times; a failure in the Cb step reports the failure and leaves the scheduler
      dirty; `readDisplayedColour` returns three planes; `destroy` releases all rigs; the
      re-entrancy guard covers colour frames.
    - _Requirements: 3.3, 6.1–6.7_
  - [x] 8.2 Implement colour support in `LiveViewer`
    - `PlaneRig`, `setChromaSwitches`, `readDisplayedColour`; grey behaviour unchanged.
    - _Requirements: 6.1–6.7_

- [x] 9. Colour oracle on the GPU (`src/app/selftest-colour.ts`)
  - [x] 9.1 Write the cases and the Playwright assertions first
    - Cases: `colour-ladder-L0` to `colour-ladder-L4` (GPU chroma window vs Ladder_Reference at
      shift 1, several origins, within `DECODE_TOL`); `colour-present` (offscreen canvas, read
      back, vs `colourWindow`, within 1 grey level per channel); `colour-live` (three read-back
      windows vs `colourWindow`). Input: a 64 × 64 crop of a colour test image, encoded once on
      the CPU. Cases report "waiting" until the shaders exist. Wire into `selftest.ts`; add
      assertions to `selftest.spec.ts` (all colour cases present, pass and really ran; skipped
      cases listed with their limit).
    - _Requirements: 5.4, 5.5_
  - [x] 9.2 Run the oracle on a GPU
    - Run `pnpm test:gpu` (desktop session) and iterate until all colour cases pass and the
      existing cases stay green. Record the worst difference per case and the adapter in the
      task notes. Run `pnpm test`, `pnpm typecheck`, `pnpm shaders:check`.
    - _Requirements: 5.4, 5.5, 11.3_

- [x] 10. Dev viewer in colour (`src/app/viewer.html`, `viewer.ts`, `viewer.spec.ts`)
  - [x] 10.1 Write the failing Playwright tests (extend `src/app/viewer.spec.ts`; grey tests unchanged)
    - Colour sample not grey; dream slider changes the picture; with default switches the
      dream slider moves luma only, then enabling the dream switch changes the picture again;
      the switches are built from the effect list, keyboard-operable with a visible focus ring;
      `__viewer.colour` and the switches are published; forced CPU fallback at size 64 shows
      colour; a bad size shows the R1.3 message; the inspector text says "luma block" in colour.
    - _Requirements: 7.2–7.7_
  - [x] 10.2 Build the colour path in the page
    - RGBA loading with `isGreyscale`; colour start via `encodeColour` and `LiveViewer` colour
      init; chroma switch checkboxes; CPU colour render; colour checksum; `window.__viewer`
      fields. Grey path untouched.
    - _Requirements: 7.1–7.6_

- [x] 11. Checkpoint: pipeline complete
  - Ensure `pnpm test`, `pnpm typecheck`, `pnpm shaders:check`, `pnpm build` and `pnpm test:gpu`
    pass; ask the user if questions arise.

- [x] 12. Shader and host review
  - [x] 12.1 Run the `shader-reviewer` agent and fix findings
    - Start `pnpm dev` first so it can open `/selftest` and `/viewer` through the Playwright
      MCP. Scope: `ladder.wgsl`, `present.wgsl`, `ladder.ts`, `present.ts`, `ladderlayout.ts`,
      `liveviewer.ts`, `colourencoder.ts`, against `gpu.md`. It reports; it does not edit. Fix
      every high and medium finding in agent-owned code, list low findings and anything for the
      author in `docs/current-state.md`, and rerun the five check commands until green.
    - _Requirements: 11.3, 11.5_

- [x] 13. Measurements (dev pages and a study, results in docs)
  - [x] 13.1 Colour quality study (`studies/colourstudy.ts`, `pnpm study:colour`)
    - Tests first (`studies/colourstudy.test.ts`): RGB PSNR plumbing on a tiny image, CSV schema.
      Then implement: for at least three colour crops (256 × 256) downsample by 2, encode the
      three planes (CPU `encodeQuadtree` defaults), zoom 2 with the ladder (`colourWindow`), and
      compare RGB PSNR and Y PSNR with the original and with bicubic of the RGB. Writes
      `studies/results/colour.csv`. A finding, not a gate.
    - _Requirements: 10.3_
  - [x] 13.2 Extend the dev timing page for colour
    - `src/app/selftest-live.ts` gains `?live=<photo>&colour=1` (uses the colour crop): the same
      sweep method with the colour `LiveViewer` path, per-plane encode times and unresolved
      fractions for Cb and Cr, grey versus colour step and total times.
    - _Requirements: 2.7, 10.1, 10.2_
  - [x] 13.3 Run and record
    - Run on the reference GPU (desktop session). Record in `docs/current-state.md` "Known
      findings": adapter, Chrome version, OS, image type, medians and worst times, the colour to
      grey cost ratio against the 1.5 estimate of decision 0007, whether the 16.7 ms target
      holds, what was not measured. State plainly if a target is missed.
    - _Requirements: 10.1–10.4_

- [x] 14. Effects in colour [J]
  - [x] 14.1 Capture stills and propose the switch defaults
    - With `/viewer` on two colour crops, capture stills (Playwright MCP) with each effect's
      chroma switch off and on; describe what changed, factually, including colour casts and
      lost saturation. Write `docs/decisions/0011-colour-planes-and-chroma-switches.md`
      (Proposed): plane layout (D1, D2), the chroma shift (D3), switch defaults with the
      evidence, measured cost. Update `DEFAULT_CHROMA_SWITCHES` only if the evidence supports a
      change, with its test. Do not claim aesthetic outcomes the author has not confirmed.
    - _Requirements: 9.1–9.3, 3.6, 12.1_

- [x] 15. Close-out and records
  - [x] 15.1 Update the project records
    - `docs/current-state.md` (M6b status, test counts, timings, known issues, next step
      `product-ui`), `docs/architecture.md` (new modules, `pnpm study:colour`, test counts),
      `docs/kiro/spec-seeds.md` (colour section), `docs/kiro/usage-journal.md`,
      `docs/kiro/handoff.md`. Use repository-relative paths only. List any check that could not
      run.
    - _Requirements: 12.1–12.3_

## Notes

- Each task references the requirement clauses it satisfies; properties reference their design
  numbers.
- Do not start task N+1 inside task N. No commits unless the author asks.
- If `shader-reviewer` finds an issue in `decode.wgsl`, report it for the author; do not edit.
- If the 16.7 ms target is missed (13.3), the first remedies are the Pacer lowering m and a
  shared command encoder for the three decoders (design Q6); record the measurement either way.
- If a Cb or Cr plane encodes slowly on the GPU (flat chroma, decision 0004), record the
  unresolved fraction and the time; do not change the encoder in this spec.

## Task Dependency Graph

Tasks 1 to 3, 5 to 10, 12 to 15 have decimal leaves; checkpoints 4 and 11 are not in the graph.
Leaves that write the same file are in different waves (`colour.ts` and its test: 1.x then 3.x;
`ladder.ts` core: 2.x only; `liveviewer.ts` and its test: 8.x only; `viewer.ts` and spec: 10.x
only; `docs/current-state.md`: 13.3, 15.1).

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "5.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "5.2"] },
    { "id": 2, "tasks": ["3.1", "6.1", "7.1"] },
    { "id": 3, "tasks": ["3.2", "6.2", "7.2"] },
    { "id": 4, "tasks": ["7.3", "9.1"] },
    { "id": 5, "tasks": ["8.1", "13.1"] },
    { "id": 6, "tasks": ["8.2"] },
    { "id": 7, "tasks": ["9.2", "10.1"] },
    { "id": 8, "tasks": ["10.2"] },
    { "id": 9, "tasks": ["12.1"] },
    { "id": 10, "tasks": ["13.2"] },
    { "id": 11, "tasks": ["13.3", "14.1"] },
    { "id": 12, "tasks": ["15.1"] }
  ]
}
```
