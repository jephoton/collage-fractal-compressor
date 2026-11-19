# Tasks: core-codec

Design-First. Each task maps to requirements in `requirements.md`. Property
tests marked **[P]** are required and ship in the same task as the code they
cover. The decoder-body task is **author-owned** and is skipped by agents.

- [x] 1. Project scaffold and test harness
  - Create `package.json` (pnpm, Node 24), `tsconfig.json` (strict, ESM),
    `vite.config.ts`, and Vitest + fast-check dev deps.
  - Add scripts: `dev`, `build`, `test` (single run, not watch).
  - Add a trivial passing test so `pnpm test` is green before real code lands.
  - _Requirements: R1.1, R1.2_

- [x] 2. Image planes and colour utilities (`src/core/image.ts`)
  - `Float32Array` planes in [0, 255]; 2× box downsample; RGB↔YCbCr (BT.601).
  - Unit tests for downsample on known inputs; RGB→YCbCr→RGB spot checks.
  - _Requirements: R2.1, R2.2, R2.3_

- [x] 3. The eight isometries (`src/core/isometry.ts`)
  - Forward and inverse index maps for all 8 symmetries.
  - **[P]** round-trip (R3.2); **[P]** pairwise-distinct (R3.3).
  - _Requirements: R3.1, R3.2, R3.3_

- [x] 4. Least-squares fit, quantisation, error (`src/core/fit.ts`)
  - Closed-form `(s, o)` from sums; clamp `|s| ≤ sMax`; quantise to `sQ`, `oQ`;
    error at quantised params; flat-domain fallback.
  - **[P]** optimality vs brute-force minimiser (R4.4) — the author's L1 check.
  - **[P]** reported error equals direct computation at quantised params (R4.5).
  - _Requirements: R4.1–R4.6_

- [x] 5. Metrics (`src/core/metrics.ts`)
  - MSE and PSNR (Spearman/variance deferred to `confidence-study`).
  - Unit test PSNR on a fixed pair.
  - _Requirements: R6.4 (support)_

- [x] 6. CPU reference encoder + data model (`src/core/encoder.ts`)
  - Export `Isometry`, `Transform`, `Encoding`, `EncodeParams` (§6.2).
  - 8×8 range partition; 16×16 domain pool shrunk 2×; per-range best transform
    reusing precomputed sums; deterministic tie-break (lower domain index, iso).
  - **[P]** every transform satisfies `|s| ≤ sMax < 1` (R5.3).
  - _Requirements: R5.1–R5.4_

- [x] 7. Decoder stub + full test suite (agent: stub and tests only)
  - Create `src/core/decoder.ts` with the exported `decode(...)` signature, a
    doc comment citing `collaboration.md`/`track.md`, and a body that throws
    `new Error("not implemented: author-owned")`.
  - Write `decoder.test.ts` in full now: **[P]** contraction bound (R6.2),
    **[P]** determinism (R6.3), the mid-grey/12-iteration PSNR test with the pin
    left as a TODO (R6.4), and the zoom-vs-downsample candidate check (R6.5).
  - Stop after the stub + tests. Do not implement the body.
  - _Requirements: R6.1 (stub), R6.2, R6.3, R6.4 (test only), R6.5_

- [ ] 8. **[WAITING FOR AUTHOR]** Implement `decode(...)` body (learning L2)
  - Author-owned. Agents must not implement this; the `guard-author-owned` hook
    blocks edits to `src/core/decoder.ts` once it exists.
  - Done when `pnpm test` passes including R6.2–R6.4 and the PSNR pin is recorded.
  - _Requirements: R6.1 (body), R6.4 (pin)_

- [~] 9. Close-out (partial: docs done; PSNR pin waits for task 8)
  - [ ] Pin the PSNR in R6.4 and in `decoder.test.ts` once the decoder is green
        (**blocked on task 8, the author's decoder body**).
  - [x] Update `docs/current-state.md` (status, next step, known findings).
  - [x] Add notable hook/property-test events to `docs/kiro/usage-journal.md`.
  - _Requirements: all_
