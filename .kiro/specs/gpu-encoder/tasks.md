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

Ordering: pure helpers first (2–5), then the device (6), then the passes (7),
then the search (8), which is the first end-to-end path: a 32×32 and 64×64
image encoded on the GPU and checked against the CPU. Breadth (11) comes after.

- [ ] 1. Scaffold `/selftest` and `pnpm test:gpu`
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

- [ ] 2. Domain and dispatch geometry (`src/gpu/layout.ts`)
  - `domainGrid(width, height, stride)`, `domainCount`, `originOf(i)`, `indexOf(dx, dy)`,
    `rangeGrid`, `planDispatches(count, limit, cap)`, workgroup (x, y) ↔ linear
    index helpers. Pure; no WebGPU globals.
  - **[P]** Property 1: grid matches the `buildDomainPool` enumeration (re-enumerate
    with the same double loop in the test), count, round-trip.
  - **[P]** Property 2: dispatch plan covers every range exactly once within limits.
  - **[P]** Property 3: workgroup coordinates round-trip; out-of-range detection.
  - _Requirements: R3.1, R3.2, R3.3, R3.4, R3.5, R14.4_

- [ ] 3. Sizes, limits and packing (`src/gpu/buffers.ts`)
  - `workgroupMemoryBytes`, `requiredLimits(width, height, params)`,
    `checkLimits(required, actual)` returning shortfalls, `packParams` /
    `unpackParams` (16-byte multiple), 16-byte result record `packRecord` /
    `unpackRecord`, `recordsToTransforms(u32, width, height, params)` (range
    raster order, (dx, dy) via `layout.ts`), `buildInverseMaps()` (512 `u32` from
    `inverseMap` in `src/core/isometry.ts`).
  - **[P]** Property 4: workgroup memory formula and ≤ 16 384.
  - **[P]** Property 5: required limits monotone in image size.
  - **[P]** Property 6: `checkLimits` returns exactly the shortfalls.
  - **[P]** Property 7: params round-trip, 16-byte multiple.
  - **[P]** Property 8: record round-trip incl. (dx, dy) via the grid.
  - Unit tests: `recordsToTransforms` raster order on a 16×16 example; inverse
    maps equal `inverseMap(iso, 8)` for all 8 isos.
  - _Requirements: R1.4, R4.1, R4.2, R4.3, R5.1, R5.2, R5.3, R5.4_

- [ ] 4. Candidate order and the centred fit mirror (`candidate.ts`, `fitmirror.ts`)
  - `candidate.ts`: `better(x, y)` on `(err, key)`, `key = domainIndex·8 + iso`,
    `reduceSequential`, `reduceHalving(workgroupSize, sentinel = +∞)`, and a
    random-tree reducer for tests.
  - `fitmirror.ts`: centred-moment fit in f64 (`s*`, `sQ`, `o`, `oQ`, `δ`, `E`) using
    `quantiseS/O`, `dequantiseS/O` from `src/core/fit.ts`; and an f32 mirror with
    `Math.fround` at every operation, using `floor(x + 0.5)` for rounding.
  - **[P]** Property 9: candidate order is strict total with the lower-key tie-break.
  - **[P]** Property 10: any reduction shape, including halving over a padded
    power-of-two workgroup, equals the sequential first-strict-minimum scan.
  - **[P]** Property 11: centred fit equals `fit(momentsOf(a, b))` (constant `a`
    included; s code 16 for flat domains).
  - **[P]** Property 12: f32 emulation within 1e-6 relative + 1e-3 absolute of f64.
  - Unit test: show with a fixed block pair that raw f32 moments (emulated with
    `Math.fround`) miss the 1e-4 relative bound while the centred f32 form meets it
    (documents why D3 exists).
  - _Requirements: R8.1, R8.2, R8.3, R9.1, R9.2, R9.3_

- [ ] 5. Oracle and selftest case generators (`src/gpu/oracle.ts`, `src/app/selftest-cases.ts`)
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

- [ ] 6. Device acquisition (`src/gpu/device.ts`)
  - `requestGpuDevice(gpu = navigator.gpu)` returning the `GpuResult` union of
    design D8; `AdapterSummary` from `adapter.info`; typed `FallbackCode`;
    `device.lost` observer storing the reason; helper to wrap passes in
    validation and out-of-memory error scopes.
  - Selftest page: show adapter summary, limits, and the failure code and message.
  - Example tests with fakes (Node): no `navigator.gpu`, null adapter,
    `requestDevice` rejects, limit shortfall message naming each limit, device-lost
    recorded, success shape.
  - _Requirements: R1.1, R1.2, R1.3, R1.5, R1.6, R1.7_

- [ ] 7. Downsample and statistics passes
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

- [ ] 8. Search kernel and first end-to-end encode (`shaders/search.wgsl`, `encodeGpu`)
  - `search.wgsl` per design D4: `WG_SIZE = 256`, `bCopies` (8 centred copies from
    `invMaps`), strided domain walk reading each domain pixel once into 8
    accumulators, centred fit per (domain, iso) with clamp, `floor(x + 0.5)`
    quantisation and re-solved `o`, halving tree reduction with `better`, thread 0
    writes the 16-byte record. Early return before any barrier for out-of-range
    workgroups. Write the explanatory comments required by R12 as the code is written.
  - `encodeGpu(plane, params)` in `encoder.ts`: validate inputs (throw the CPU's
    `RangeError`s), `unsupported-params` for odd stride, `requiredLimits` check,
    one command encoder, one submit, one staging buffer and one `mapAsync`, unpack,
    recompute `collageRms` in f64, error scopes.
  - `/selftest`: cases `tiny-32` (random 32×32) and `random-64` (random 64×64) run
    `encodeGpu` and the CPU `encodeGrey`, and check them with the oracle and
    invariant checker. This is the first point where the GPU result is compared to
    the CPU. Debug here, at 32×32 then 64×64 (`gpu.md`), before anything larger.
  - `pnpm shaders:check` passes; `pnpm test:gpu` passes both cases.
  - _Requirements: R4.4, R5.3, R7.1, R7.2, R7.3, R7.5, R7.8, R8.3, R8.4, R8.5, R9.3, R2.4, R12.1–R12.5_

- [ ] 9. Shader comment lint and validation
  - Vitest example test reading `src/gpu/shaders/search.wgsl`: required markers
    present (workgroup size, memory table and total, reduction, tie-break, why only
    the centred cross-sum is in the inner loop, why 8 copies, broadcast reads) and
    every `workgroupBarrier()` is immediately preceded by a comment line naming what
    it protects. Fix the shader comments if the lint finds gaps.
  - Run `pnpm shaders:check` with naga installed and confirm it prints one ✓ per
    shader (a missing-naga warning does not count). Confirm the `wgsl-validate`
    hook fires on saving a shader.
  - _Requirements: R11.1, R11.3, R12.1–R12.6_

- [ ] 10. Fallback, `encodeAuto` and timings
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

- [ ] 11. Oracle breadth, exact ties and the 512 timing case
  - Add `/selftest` cases: seeded random images at 32, 64, 128 and 256 (several
    seeds each), plus smooth + noise, gradient, high-contrast and near-flat kinds;
    `constant-tie` (every block must choose domain 0, iso 0) and `tiled8-tie` (every
    block must choose domain index 0).
  - Add a `timing-512` case: encode a seeded 512×512 image on GPU and CPU, record
    both times separately and the oracle verdict. If the dispatch trips the
    Windows watchdog, set `maxRangesPerDispatch` (design performance notes) and
    note it.
  - Report per case: worst ratio, blocks needing the absolute allowance, `gpuMs`,
    `cpuMs`. Playwright asserts every case `ok` and prints the table.
  - If a case fails: reproduce from the seed, reduce to 64×64, and fix the kernel or
    the tolerance with the author (open question 1); never silence a failing case.
  - _Requirements: R7.3, R7.5, R7.7, R9.4, R10.2, R10.4, R13.4, R13.6_

- [ ] 12. Shader review
  - Invoke the `shader-reviewer` agent (start `pnpm dev` first so it can open
    `/selftest` through the Playwright MCP). It checks `src/gpu/**` against
    `gpu.md` and the brief, runs `pnpm shaders:check`, reads the oracle table, and
    reports findings by severity.
  - Fix every high and medium finding; record any finding left open in
    `docs/current-state.md` known issues. Re-run `pnpm test`, `pnpm typecheck`,
    `pnpm shaders:check`, `pnpm test:gpu` until all pass.
  - _Requirements: R7.3, R11.1, R12.1–R12.6_

- [ ] 13. Close-out
  - Update `docs/current-state.md` (status, GPU timings with adapter and browser,
    next step, known issues) and the Commands section of `docs/architecture.md`
    (`pnpm test:gpu` verified; `pnpm dev`, `pnpm build`, `pnpm shaders:check` verified
    or noted).
  - Add `docs/kiro/usage-journal.md` entries for notable events (the
    `wgsl-validate` hook catching something, a property test finding a bug in the
    mirror, the Playwright MCP / shader-reviewer run).
  - Write a decision in `docs/decisions/` (next free number after 0003) recording
    the centred-moment error evaluation (D3) and the oracle's absolute allowance
    (D6), once the author has confirmed both.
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
10, 11; `encoder.ts`: 7, 8, 10).

```json
{
  "waves": [
    { "id": 0, "tasks": ["1", "2", "4", "5"] },
    { "id": 1, "tasks": ["3"] },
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
