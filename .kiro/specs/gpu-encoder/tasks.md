# Tasks: gpu-encoder

Design-First. Each task maps to requirements in `requirements.md`. Property
tests marked **[P]** are required, run in Node, and ship in the same task as the
code they cover. No author-owned tasks in this spec (`search.wgsl` is
agent-written; `decode.wgsl` belongs to `gpu-decoder`). Do not touch
`src/core`; if a core change looks necessary, stop and report.

Prerequisites: `naga` on PATH (`cargo install naga-cli`), Google Chrome
installed, and the `confidence-study` decision (`docs/decisions/0003-…`) recorded.
Tasks that need a browser (1, 7, 8, 10, 11, 12) need a desktop session with a
GPU; the dev server (`pnpm dev`) is started by the user, not by the agent.

Revision (design D11): the kernel returns top-4 finalists and the host re-ranks
them in f64 with a completeness check. Tasks 3, 4 and 8 changed; task 4 is the
one to redo (its first attempt used a one-winner kernel and a 1e-3 absolute
claim for f32 that measurements showed to be false). Tasks 9, 11 and 13 changed
in detail. Checkbox states are unchanged.

Ordering: pure helpers first (2–5), then the device (6), then the passes (7),
then the search (8), which is the first end-to-end path: a 32×32 and 64×64
image encoded on the GPU and checked against the CPU. Breadth (11) comes after.

- [x] 1. Scaffold `/selftest` and `pnpm test:gpu`
  - Add dev deps `@playwright/test` and `@webgpu/types`; add `@webgpu/types` to
    `tsconfig.json` `types`; keep `pnpm typecheck` clean.
  - `vite.config.ts`: set `server.fs.allow` to the repo root (root is `src/app`,
    imports reach `../gpu` and `?raw` shaders); add `build.rollupOptions.input`
    for `index.html` and `selftest.html`; add a small plugin rewriting `/selftest`
    to `/selftest.html` for dev and preview. Keep the existing Vitest config.
  - Create `src/app/index.html` (placeholder) and `src/app/selftest.html` +
    `selftest.ts` skeleton: detect `navigator.gpu`, show adapter or the failure
    reason, publish `window.__selftest = { status: "done", env, cases: [] }`.
  - `playwright.config.ts`: `channel: "chrome"`, `headless: false`,
    `--enable-unsafe-webgpu`, `testDir: "src/app"`, `testMatch: "**/*.spec.ts"`,
    `webServer` running `pnpm dev` with `reuseExistingServer`, timeout 300 s.
  - `src/app/selftest.spec.ts`: open `/selftest`, wait for `status === "done"`,
    fail with the page's reason text if WebGPU is unavailable, assert all cases ok.
  - Add script `"test:gpu": "playwright test"`. Verify `naga --version`,
    `pnpm shaders:check` (no shaders yet: passes), `pnpm build`, `pnpm test:gpu`.
  - _Requirements: R13.1, R13.2, R13.3, R13.4, R13.5, R11.2_

- [x] 2. Domain and dispatch geometry (`src/gpu/layout.ts`)
  - `domainGrid(width, height, stride)`, `domainCount`, `originOf(i)`, `indexOf(dx, dy)`,
    `rangeGrid`, `planDispatches(count, limit, cap)`, workgroup (x, y) ↔ linear
    index helpers. Pure; no WebGPU globals.
  - **[P]** Property 1: grid matches the `buildDomainPool` enumeration (re-enumerate
    with the same double loop in the test), count, round-trip.
  - **[P]** Property 2: dispatch plan covers every range exactly once within limits.
  - **[P]** Property 3: workgroup coordinates round-trip; out-of-range detection.
  - _Requirements: R3.1, R3.2, R3.3, R3.4, R3.5, R14.4_

- [x] 3. Sizes, limits and packing (`src/gpu/buffers.ts`) (revised for D11: top-4 record)
  - `workgroupMemoryBytes(rangeSize, workgroupSize) = 8·rangeSize²·4 +
    workgroupSize·TOPK·8` with exported `TOPK = 4` (10 240 for 8 and 256;
    exactly 16 384 for 16 and 256), `requiredLimits(width, height, params)`,
    `checkLimits(required, actual)` returning shortfalls, `packParams` /
    `unpackParams` (16-byte multiple), the per-dispatch uniform
    `packDispatch` / `unpackDispatch` (`offset`, `count`, padded to 16 bytes),
    the 32-byte per-range result: `packFinalists` / `unpackFinalists` (4 ×
    (key u32, f32 error bits), best first, sentinel `0xFFFFFFFF` / `+∞`),
    `resultBufferBytes(rangeCount) = rangeCount · 32` (the staging size),
    `readFinalists(u32, rangeCount)` (range raster order), and
    `buildInverseMaps()` (512 `u32` from `inverseMap` in `src/core/isometry.ts`).
    No `recordsToTransforms` here: turning finalists into `Transform[]` is the
    Refit module's job (task 4).
  - Extend `layout.ts` (task 2 stays done) with `inDispatchRange(dispatch, x, y)`
    using `offset + count` of that dispatch, and extend the Property 3 test to
    cover multi-dispatch plans (the task 2 note).
  - **[P]** Property 4: workgroup memory formula and ≤ 16 384.
  - **[P]** Property 5: required limits monotone in image size.
  - **[P]** Property 6: `checkLimits` returns exactly the shortfalls.
  - **[P]** Property 7: params round-trip, 16-byte multiple.
  - **[P]** Property 8: finalist list round-trip (1–4 candidates, sentinel
    padding, 32 bytes) incl. (dx, dy) via the grid.
  - Unit tests: dispatch uniform round-trip; staging size for 16×16 (4 ranges)
    is 128 bytes; inverse maps equal `inverseMap(iso, 8)` for all 8 isos.
  - _Requirements: R1.4, R4.1, R4.2, R4.3, R4.4, R5.1, R5.2, R5.3, R5.4, R3.6_

- [x] 4. **REDO (revised for D11):** candidate order, top-4 merge, centred fit mirror,
  ε bound and host refit (`candidate.ts`, `fitmirror.ts`, `refit.ts`)
  - Status: `candidate.ts` and `fitmirror.ts` exist uncommitted from the first
    attempt. Keep what is still right (`better`, `reduceSequential`,
    `reduceHalving`, `reduceRandomTree`, the f64 and f32 centred fit, the raw-f32
    documentation test), replace the Property 12 test, and add the items below.
    Task 4's measurement (8 454 of 20 000 pairs over 1e-3 absolute, up to about
    0.63 grey²) is what motivated D11; keep it as a unit test or comment.
  - `candidate.ts`: add `TOPK = 4`, `insertTopK(list, c, k)` (sorted insert,
    drop when not better than the kth), `mergeTopK(x, y, k)` (two sorted lists,
    two cursors, best k under `better`, sentinel padding), `topKSequential(list,
    k)`, and `reduceHalvingTopK(list, workgroupSize, k)` (strided per-slot top-k,
    then halving merges), mirroring the shader step for step.
  - `fitmirror.ts`: add `epsilonBound({ saaMax, sbbC, est }, q)` returning
    `{ eps0, rho, eps }` per D11 (`u = 2⁻²⁴`, γₖ, μ, ΔS, ΔA, ΔB, Δδ, `SAFETY = 2`,
    `δ̂ = oAbsMax/127`), with all constants exported and named; remove the
    old 1e-6 / 1e-3 claim. Add `flipStats(pairs)` (test helper) that counts how
    often the f32 and f64 codes differ and the largest resulting error
    difference, for assumption A1.
  - `refit.ts` (new, pure; imports `src/core` only for `fit`, `downsample2x`,
    `forwardMap`, `makePlane`, and `layout.ts` for domain origins):
    `exactMoments(plane, rx, ry, dx, dy, iso)` (same accumulation order as
    `encodePlane`), `refitFinalists(plane, range, finalists)` choosing by the CPU's
    rule, `saaMaxOf(plane, stride)` (f64 largest Saa_c over all domains),
    `sbbCOf(plane, rx, ry)`, `isUnresolved(finalists, eps)` (4 finalists and
    `est₄ − est₁ ≤ 2ε`; ≤ 4 total candidates are never unresolved),
    `exactScanBlock(plane, rx, ry, params)` (the `encodePlane` per-block loop,
    re-implemented because `src/core` stays unchanged), and
    `resolveBlock(plane, range, finalists, saaMax, params)` returning
    `{ transform, unresolved }`.
  - **[P]** Property 9: candidate order is strict total with the lower-key tie-break.
  - **[P]** Property 10 (extended): any reduction shape, including halving over a
    padded power-of-two workgroup, equals the sequential first-strict-minimum
    scan; and the halving top-4 reduction over a padded workgroup equals the
    sequential top-4 under `better`.
  - **[P]** Property 11: centred fit equals `fit(momentsOf(a, b))` (constant `a`
    included; s code 16 for flat domains).
  - **[P]** Property 12 (restated): `|E_f32 − E_f64(same codes)| ≤ ε₀(Saa_c,
    Sbb_c) + ρ·E_f32` over random, constant, near-flat, high-contrast and
    clamped-o generators, plus ε₀ monotone in A and B. If a counterexample
    appears, revise the derivation in D11; do not silently raise `SAFETY`.
  - **[P]** Property 16: merging two sorted top-4 lists equals the top-4 of
    their union.
  - **[P]** Property 17: completeness rule over synthetic candidate lists with
    injected bounded noise (including ε = 0 and lists with exact ties).
  - **[P]** Property 18: refit and exact scan equal `encodePlane` on small
    images (per-pair error equality and per-block transform equality).
  - Unit tests: raw f32 moments miss the 1e-4 relative bound while centred f32
    meets it (documents D3); a list of 4 or fewer candidates is never
    unresolved; `epsilonBound` magnitude for A = B = 1e6 and for A = B = 1e5
    (documents the sizes quoted in D11); the flip-rate measurement for A1 prints
    its counts and does not assert a threshold.
  - _Requirements: R8.1, R8.2, R8.3, R9.1, R9.2, R9.3, R9.5, R15.1, R15.2, R15.3, R15.4, R15.5, R15.6, R15.7, R7.8_

- [x] 5. Oracle and selftest case generators (`src/gpu/oracle.ts`, `src/app/selftest-cases.ts`)
  - `oracle.ts`: `transformError(plane, t)` (f64, direct Σ(s·a + o − b)² using
    `downsample2x`, `forwardMap`, `dequantiseS/O`), `compareEncodings(plane, gpu,
    cpu, tol)` returning per-block ratios, worst ratio and allowance count,
    `checkInvariants(encoding, plane)`, constants `ORACLE_REL_TOL = 1e-4`,
    `ORACLE_ABS_TOL = 1e-2` (flagged "pending author sign-off").
  - `selftest-cases.ts`: seeded PRNG (mulberry32) and generators for noise,
    smooth + noise, gradient, constant, tiled-8, high-contrast, near-flat; the
    case list (32 → 256, plus the 512 timing case) as data.
  - **[P]** Property 13: oracle verdict logic (self-pass, within-bound pass, above-bound
    fail, domain/iso-independent).
  - **[P]** Property 14: invariant checker detects out-of-range codes, iso, rectangles.
  - **[P]** Property 15: generators deterministic and in [0, 255].
  - Unit test: the case list covers every kind in R7.7 and includes the exact-tie
    kinds (constant, tiled-8).
  - _Requirements: R7.2, R7.4, R7.6, R7.7, R8.5, R8.6, R13.6_

- [x] 6. Device acquisition (`src/gpu/device.ts`)
  - `requestGpuDevice(gpu = navigator.gpu)` returning the `GpuResult` union of
    design D8; `AdapterSummary` from `adapter.info`; typed `FallbackCode`;
    `device.lost` observer storing the reason; helper to wrap passes in
    validation and out-of-memory error scopes.
  - Selftest page: show adapter summary, limits, and the failure code and message.
  - Example tests with fakes (Node): no `navigator.gpu`, null adapter,
    `requestDevice` rejects, limit shortfall message naming each limit, device-lost
    recorded, success shape.
  - _Requirements: R1.1, R1.2, R1.3, R1.5, R1.6, R1.7_

- [x] 7. Downsample and statistics passes
  - `shaders/downsample.wgsl` (8×8 workgroups; same sum order as `downsample2x`) and
    `shaders/stats.wgsl` with entry points `domain_stats` (mean, Saa_c via two
    passes over 64 pixels; constant domain gives exactly 0) and `range_stats`.
    Comment the why (brief §6.3, §5.2). `pnpm shaders:check` passes.
  - Host in `src/gpu/encoder.ts`: buffers, bind groups, passes 1–2, and a debug-only
    readback of the intermediates for the page.
  - `/selftest` cases `stats-*`: downsample vs `downsample2x` (1e-4), domain and
    range stats vs f64 from the CPU's shrunk domains in CPU order (1e-4 abs + 1e-5
    rel), constant-domain Saa_c exactly 0.
  - _Requirements: R6.1, R6.2, R6.3, R6.4, R11.1_

- [x] 8. Search kernel and first end-to-end encode (`shaders/search.wgsl`, `encodeGpu`)
    (revised for D11: top-4 kernel, host refit, completeness fallback)
  - `search.wgsl` per design D4: `WG_SIZE = 256`, `TOPK = 4`, `bCopies` (8 centred
    copies from `invMaps`), strided domain walk reading each domain pixel once into
    8 accumulators, centred f32 error per (domain, iso) with clamp, `floor(x + 0.5)`
    quantisation and re-solved `o` (the codes feed E but are not output), per-invocation
    sorted top-4 insertion under `better`, `redErr`/`redKey` of 1 024 entries
    each, halving reduction merging sorted 4-lists, thread 0 writes the 32-byte
    result (4 × key, error bits). No `redFit`. Early return before any barrier
    when `r ≥ dispatch.offset + dispatch.count` (the dispatch end, not only
    `rangeCount`); bind a per-dispatch uniform `Dispatch { offset, count }` at
    binding 7 and write it for each dispatch of the plan (task 2 note).
    Write the explanatory comments required by R12 as the code is written,
    including the top-4 merge and why finalists are re-ranked on the host.
  - `encodeGpu(plane, params)` in `encoder.ts`: validate inputs (throw the CPU's
    `RangeError`s), `unsupported-params` for odd stride, `requiredLimits` check,
    one command encoder, one submit (one pass per dispatch of the plan), one
    staging buffer of `rangeCount · 32` bytes and one `mapAsync`, `readFinalists`,
    then host work from `refit.ts`: `saaMaxOf` once per image, per block
    `sbbCOf`, `refitFinalists`, `epsilonBound`, `isUnresolved`, and
    `exactScanBlock` for unresolved blocks only. Return the encoding together
    with `unresolvedBlocks` (count) in the result. Error scopes as before.
    ε is computed on the host from f64 `Saa_max` and `Sbb_c` (open question 6),
    so the record carries no ε.
  - `/selftest`: cases `tiny-32` (random 32×32) and `random-64` (random 64×64) run
    `encodeGpu` and the CPU `encodeGrey`, and check them with the oracle and
    invariant checker, and show `unresolvedBlocks`. This is the first point where
    the GPU result is compared to the CPU. Debug here, at 32×32 then 64×64
    (`gpu.md`), before anything larger. Also run a plan with more than one dispatch
    (set `maxRangesPerDispatch` small for one case) to exercise the dispatch-end
    check.
  - `pnpm shaders:check` passes; `pnpm test:gpu` passes both cases.
  - _Requirements: R3.6, R4.4, R5.3, R5.4, R7.1, R7.2, R7.3, R7.5, R7.8, R7.9, R8.3, R8.4, R8.5, R9.3, R9.5, R2.4, R12.1–R12.5, R12.7, R15.1, R15.2, R15.3, R15.4, R15.5_

- [x] 9. Shader comment lint and validation
  - Vitest example test reading `src/gpu/shaders/search.wgsl`: required markers
    present (workgroup size, memory table and total, reduction, top-4 merge,
    tie-break, why finalists are re-ranked on the host (f32 cancellation, ε),
    why only the centred cross-sum is in the inner loop, why 8 copies, broadcast reads) and
    every `workgroupBarrier()` is immediately preceded by a comment line naming what
    it protects. Fix the shader comments if the lint finds gaps.
  - Run `pnpm shaders:check` with naga installed and confirm it prints one ✓ per
    shader (a missing-naga warning does not count). Confirm the `wgsl-validate`
    hook fires on saving a shader.
  - _Requirements: R11.1, R11.3, R12.1–R12.7_

- [x] 10. Fallback, `encodeAuto` and timings
  - `encodeAuto(plane, params, { gpu?, forceFallback? })` returning
    `AutoEncodeResult` (design D9): GPU path, else `encodeGrey` with
    `fallback: { code, message }`; `gpuMs` and `cpuMs` as separate fields (unused side
    null); injected clock for tests. Map `device-lost`, `validation-error`,
    `readback-failed` and `unsupported-params` to fallbacks.
  - Selftest page: `?forceFallback=<code>`; show the fallback reason and which
    backend ran; per-case GPU and CPU time columns (never summed), adapter summary
    and `navigator.userAgent`.
  - Example tests (Node, fakes and injected clock): each failure code yields a CPU
    encoding equal to `encodeGrey` with the right reason; success has no `fallback`;
    timings null on the side that did not run; odd stride gives `unsupported-params`;
    invalid size throws.
  - Playwright: a case that loads `/selftest?forceFallback=no-adapter` and asserts the
    reason and `backend: "cpu"` are shown.
  - _Requirements: R2.1, R2.2, R2.3, R2.5, R2.6, R10.1, R10.2, R10.3, R1.6, R1.7, R1.8_

- [x] 11. Oracle breadth, exact ties and the 512 timing case
  - Add `/selftest` cases: seeded random images at 32, 64, 128 and 256 (several
    seeds each), plus smooth + noise, gradient, high-contrast and near-flat kinds;
    `constant-tie` (every block must choose domain 0, iso 0) and `tiled8-tie` (every
    block must choose domain index 0).
  - Add a `timing-512` case: encode a seeded 512×512 image on GPU and CPU, record
    both times separately and the oracle verdict. If the dispatch trips the
    Windows watchdog, set `maxRangesPerDispatch` (design performance notes) and
    note it.
  - Extend `oracle.ts` `compareEncodings` (task 5 stays done) with
    `differingBlocks`: the number of blocks whose f64 error differs from the
    CPU's at all (`gpuErr !== cpuErr`); add a unit test and extend Property 13 to
    check it is 0 for a candidate equal to the CPU encoding. Keep
    `ORACLE_REL_TOL = 1e-4` and `ORACLE_ABS_TOL = 1e-2`; do not loosen them.
  - Report per case: worst ratio, blocks needing the absolute allowance, blocks
    whose exact error differs from the CPU's, unresolved blocks, `gpuMs`,
    `cpuMs`. The 512 case reports the same counts. Playwright asserts every case
    `ok` and prints the table; it also prints the unresolved fraction per case.
  - If a case fails: reproduce from the seed, reduce to 64×64, and fix the kernel or
    ε derivation with the author; never silence a failing case or loosen the
    oracle bound. If the unresolved fraction is high on textured images, apply
    the levers in design open question 4 with the author. A nonzero differing
    count with zero unresolved blocks and no failure is a finding about
    assumption A1: report it.
  - _Requirements: R7.3, R7.5, R7.7, R7.9, R9.4, R10.2, R10.4, R13.4, R13.6, R15.4, R15.8_

- [x] 12. Shader review
  - Invoke the `shader-reviewer` agent (start `pnpm dev` first so it can open
    `/selftest` through the Playwright MCP). It checks `src/gpu/**` against
    `gpu.md` and the brief, runs `pnpm shaders:check`, reads the oracle table, and
    reports findings by severity.
  - Fix every high and medium finding; record any finding left open in
    `docs/current-state.md` known issues. Re-run `pnpm test`, `pnpm typecheck`,
    `pnpm shaders:check`, `pnpm test:gpu` until all pass.
  - _Requirements: R7.3, R11.1, R12.1–R12.6_

- [x] 13. Close-out
  - Update `docs/current-state.md` (status, GPU timings with adapter and browser,
    next step, known issues) and the Commands section of `docs/architecture.md`
    (`pnpm test:gpu` verified; `pnpm dev`, `pnpm build`, `pnpm shaders:check` verified
    or noted).
  - Add `docs/kiro/usage-journal.md` entries for notable events (the
    `wgsl-validate` hook catching something, a property test finding a bug in the
    mirror, the Playwright MCP / shader-reviewer run).
  - Write a decision in `docs/decisions/` (next free number after 0003) recording
    centred moments (D3) + top-4 finalists with host f64 re-rank + the ε
    completeness check and its assumption A1 (D11), the unchanged oracle bound
    (D6), and the measured unresolved rates. It replaces the earlier plan to
    record a loosened allowance.
  - Completing this spec unblocks learning track L3 (read `search.wgsl` with the
    `gpu-tutor` agent): update the L3 row in `docs/learning/track.md` from
    "blocked on `gpu-encoder`" to "unblocked".
  - _Requirements: all_

## Notes

- Property tests are required and live beside the code they cover; `pnpm test`
  runs them in Node. GPU cases run only under `pnpm test:gpu`.
- The oracle compares errors, never chosen transforms (brief §5.6 Q4), except the
  two exact-tie cases.
- Each task is a coherent unit: do not start task N+1 inside task N.

## Task Dependency Graph

Tasks in this spec are flat (no decimal sub-tasks), matching `core-codec` and
`confidence-study`, so the graph lists the numbered tasks. Tasks that write the
same file are in different waves (`vite.config.ts`: 1; `selftest.ts`: 1, 6, 7, 8,
10, 11; `encoder.ts`: 7, 8, 10; `oracle.ts`: 5, 11). Task 4 moved to wave 1
because `refit.ts` imports `layout.ts` from task 2.

```json
{
  "waves": [
    { "id": 0, "tasks": ["1", "2", "5"] },
    { "id": 1, "tasks": ["3", "4"] },
    { "id": 2, "tasks": ["6"] },
    { "id": 3, "tasks": ["7"] },
    { "id": 4, "tasks": ["8"] },
    { "id": 5, "tasks": ["9", "10"] },
    { "id": 6, "tasks": ["11"] },
    { "id": 7, "tasks": ["12"] },
    { "id": 8, "tasks": ["13"] }
  ]
}
```
