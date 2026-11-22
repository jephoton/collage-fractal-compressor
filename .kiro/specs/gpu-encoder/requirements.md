# Requirements: gpu-encoder

Seed: `docs/kiro/spec-seeds.md` §3. Milestone M3. Brief:
`docs/briefs/fractal-webgpu.md` (cited as §n). GPU rules:
`.kiro/steering/gpu.md`. Depends on `core-codec` (CPU encoder is the
specification). Runs after the `confidence-study` decision (handoff §2).

## Introduction

Move the encoder's search onto the GPU: downsample, domain and range statistics,
and a search kernel with one workgroup per 8×8 range block (§6.3). Scope is
greyscale, fixed 8×8 ranges, default `EncodeParams`, matching `encodePlane` in
`src/core/encoder.ts`. Quadtree and colour come later (`colour-quadtree`); the
decoder is `gpu-decoder` (`decode.wgsl` is author-owned and not part of this
spec).

"Correct" means: per range block, the error of the GPU encoder's chosen
transform, recomputed in f64 from the pixels, is within 1e-4 relative of the
CPU's best error. The oracle compares **errors, not chosen transforms**: the GPU
may pick a different domain than the CPU and still be correct (§5.6 Q4).

Because an f32 error estimate still cancels terms of about 1e5 on textured
blocks (off by up to about 0.63 grey² in the task 4 measurement), the kernel
does not pick the winner. It returns its 4 best candidates ("finalists") per
range block by f32 estimate; the host re-fits each finalist in f64 with
`fit()` from `src/core/fit.ts`, picks the best with the CPU's rule, and checks
a bound ε on the f32 error to detect blocks where the true best might lie
outside the finalists. Those **unresolved** blocks are searched exactly on the
host (design D11).

`search.wgsl` is written by agents but the author must be able to explain it line
by line (learning track L3), so explanatory comments are a requirement (R12).

Requirements marked **[P]** are required fast-check property tests that run in
Node (`pnpm test`). Requirements verified on the `/selftest` page are driven by
Playwright (`pnpm test:gpu`) and are not run by `pnpm test`.

## Glossary

- **GPU_Encoder**: the module `src/gpu/encoder.ts` (`encodeGpu`, `encodeAuto`).
- **Device_Module**: `src/gpu/device.ts` (`requestGpuDevice`).
- **Layout**: `src/gpu/layout.ts`, pure geometry and dispatch helpers.
- **Buffers**: `src/gpu/buffers.ts`, pure size, limit and packing helpers.
- **Candidate_Order**: `src/gpu/candidate.ts`, the (error, key) ordering, the
  top-K merge and the reduction mirrors.
- **Fit_Mirror**: `src/gpu/fitmirror.ts`, the centred-moment fit in f64 and f32,
  and the error bound ε.
- **Refit**: `src/gpu/refit.ts`, pure host code: exact moments for a
  (range, domain, iso), the f64 re-rank of finalists, the completeness check and
  the exact per-block scan.
- **Oracle**: `src/gpu/oracle.ts`, the GPU-vs-CPU verdict functions.
- **Finalist**: one of the K = 4 best (domain, iso) candidates of a range block
  by f32 estimate, as returned by the search kernel (`TOPK = 4`).
- **ε**: the per-block bound on |E_f32 − E_exact| defined in design D11.
- **Unresolved block**: a range block for which the completeness check cannot
  show that the exact best candidate is among its finalists.
- **Selftest_Page**: `src/app/selftest.html` and `selftest.ts`, served at `/selftest`.
- **Key**: `domainIndex · 8 + iso`, the tie-break value of a candidate.
- **Fallback_Code**: one of `no-webgpu`, `no-adapter`, `device-request-failed`,
  `limit-insufficient`, `unsupported-params`, `device-lost`, `validation-error`,
  `readback-failed`.

## Requirements

### R1 — Device acquisition, limits and error surfacing

**User story:** As a user of the app, I want a clear reason when the GPU path
cannot run, so I know why the CPU path is being used.

#### Acceptance criteria
1. WHEN `requestGpuDevice` succeeds, THE Device_Module SHALL return the device,
   an adapter summary (vendor, architecture, device, description as available)
   and the device limits.
2. IF `navigator.gpu` is undefined, THEN THE Device_Module SHALL return a failure
   with code `no-webgpu` and a message that tells the user to use a
   WebGPU-capable browser.
3. IF `requestAdapter` returns null, THEN THE Device_Module SHALL return a failure
   with code `no-adapter`; IF `requestDevice` rejects, THEN THE Device_Module
   SHALL return `device-request-failed` with the rejection message.
4. **[P]** FOR ANY required-limits map and ANY actual-limits map, `checkLimits`
   SHALL return exactly the limits for which actual < required, each with its
   required and actual value, and SHALL return an empty list if and only if every
   required limit is met.
5. IF `checkLimits` reports a shortfall, THEN THE Device_Module SHALL return
   `limit-insufficient` whose message names each limit with its required and
   actual value.
6. WHEN the device is lost after acquisition, THE Device_Module SHALL record the
   loss reason, and every later encode request SHALL return `device-lost` with that reason.
7. IF a validation or out-of-memory error scope reports an error during an
   encode, THEN THE GPU_Encoder SHALL abort that encode and report
   `validation-error` with the error message.
8. IF the readback `mapAsync` rejects, THEN THE GPU_Encoder SHALL report
   `readback-failed` with the rejection message.

### R2 — Fallback to the CPU encoder

**User story:** As a user, I want the app to still encode when WebGPU is
unavailable, with the reason visible.

#### Acceptance criteria
1. WHEN the GPU path fails with any Fallback_Code, THE GPU_Encoder (`encodeAuto`)
   SHALL run `encodeGrey` on the CPU and return its encoding together with
   `backend: "cpu"` and `fallback: { code, message }`.
2. WHEN the GPU path succeeds, THE GPU_Encoder SHALL return `backend: "gpu"` and
   no `fallback` field.
3. IF `domainStride` is odd or less than 2, THEN THE GPU_Encoder SHALL report
   `unsupported-params` and fall back to the CPU (the half-image domain mapping
   requires even domain origins).
4. IF the image width or height is not a multiple of 8, or no 16×16 domain fits,
   THEN THE GPU_Encoder SHALL throw the same `RangeError` the CPU encoder throws
   (invalid input is not a reason to fall back).
5. WHEN the Selftest_Page is opened with `?forceFallback=<code>`, THE
   GPU_Encoder SHALL behave as though that Fallback_Code occurred, so the
   fallback path is exercised on a machine with working WebGPU.
6. THE GPU_Encoder SHALL expose the fallback reason as data (code and message)
   so the app can surface it without parsing strings.

### R3 — Host geometry and dispatch helpers (pure)

**User story:** As the author, I want the index arithmetic shared by host and
shader to be proven, so a wrong offset cannot hide in a shader.

#### Acceptance criteria
1. **[P]** FOR ANY image size, range size 8 and even stride ≥ 2, domain index
   ↔ origin conversion SHALL round-trip: `indexOf(originOf(i)) = i` for every
   valid i, and `originOf` SHALL return multiples of the stride that lie inside
   the image with room for a 16×16 domain.
2. **[P]** FOR ANY image size and stride, the sequence `originOf(0..count−1)`
   SHALL equal the (dy outer, dx inner) raster enumeration used by
   `buildDomainPool` in `src/core/encoder.ts`, so domain indices agree with the CPU.
3. **[P]** FOR ANY image size and stride, `domainCount` SHALL equal the length of
   that enumeration, and SHALL be 0 when width < 16 or height < 16.
4. **[P]** FOR ANY range count, dispatch limit L and chunk cap, `planDispatches`
   SHALL produce dispatches whose covered range indices are exactly
   `0..count−1`, each once, with every dispatch dimension ≤ L and no dispatch
   covering more than the cap.
5. **[P]** FOR ANY range count, mapping a workgroup (x, y) to the linear range
   index `offset + y·dispatchX + x` and back SHALL round-trip, and indices ≥
   count SHALL be identifiable as out-of-range. FOR ANY dispatch plan with more
   than one dispatch, the out-of-range test SHALL use the dispatch end
   (`offset + count` of that dispatch), so a workgroup of a later dispatch is
   never skipped and a workgroup past the end of its own dispatch never writes.
6. THE GPU_Encoder SHALL pass each dispatch's `offset` and `count` to the search
   kernel in a small per-dispatch uniform buffer.

### R4 — Workgroup memory and buffer sizing (pure)

**User story:** As the author, I want the shared-memory budget computed, not
guessed, so the search kernel stays under the default 16 KB limit (`gpu.md`).

#### Acceptance criteria
1. **[P]** FOR ANY range size in {4, 8, 16} and workgroup size in {64, 128, 256},
   `workgroupMemoryBytes` SHALL equal
   `8 · rangeSize² · 4 + workgroupSize · TOPK · 8` with `TOPK = 4` (each slot
   holds an f32 error and a u32 key per finalist), and SHALL be ≤ 16 384 for
   every such combination (so the default limit suffices; range 16 with
   workgroup 256 is exactly 16 384, and the default 8 and 256 is 10 240).
2. THE Buffers module SHALL compute `requiredLimits(width, height, params)`
   covering workgroup invocations, workgroup size X, workgroup storage size,
   storage buffers per stage, and the largest storage buffer size.
3. **[P]** FOR ANY two image sizes where the first is no wider and no taller
   than the second (w₁ ≤ w₂ and h₁ ≤ h₂, same params), every required limit for
   the first SHALL be ≤ the corresponding limit for the second. (Amended in task
   13: the earlier "no more pixels" wording is false, because 16×1000 has 124
   domains and 100×100 has 121; property 5 found this.)
4. THE GPU_Encoder SHALL perform exactly one `mapAsync` readback per encode, on a
   single staging buffer holding `rangeCount · 32` bytes (4 finalist records of
   8 bytes per range block).

### R5 — Parameter and record packing (pure)

**User story:** As the author, I want the host/shader byte layout proven, so a
packing mistake cannot corrupt results silently.

#### Acceptance criteria
1. **[P]** FOR ANY valid `Params` (image size, stride, quantisation, counts,
   dispatch width), `unpackParams(packParams(p))` SHALL equal p, and the packed
   byte length SHALL be a multiple of 16.
2. **[P]** FOR ANY valid finalist list of one range block (1 to 4 candidates,
   each with domain index, iso 0–7 and f32 error, sorted best first under the
   Candidate_Order, remaining slots holding the sentinel), `unpackFinalists(packFinalists(l))`
   SHALL equal l, and the (dx, dy) recovered through the domain grid SHALL equal
   the origin of each domain index.
3. THE Buffers module SHALL produce, from a readback `Uint32Array`, the finalist
   lists of every range block in raster order of the 8×8 range grid; the Refit
   module SHALL turn finalists into `Transform[]` with `rx`, `ry` on that grid,
   `size` 8, and `dx`, `dy` from the domain grid.
4. THE per-range result SHALL be 32 bytes: 4 finalist records of 8 bytes each,
   sorted best first, each being `key` (u32, `domainIndex · 8 + iso`) followed by
   the f32 error bits; an unused slot SHALL hold key `0xFFFFFFFF` and error
   `+∞`. THE record SHALL NOT carry s or o codes (the host recomputes them
   exactly, R15.1) and SHALL NOT carry ε (the host computes it, R15.3).

### R6 — Pre-search passes: downsample and statistics

**User story:** As the author, I want each pass checkable on its own against the
CPU, so a search failure can be told apart from a statistics failure.

#### Acceptance criteria
1. WHEN the downsample pass runs on an image, THE GPU_Encoder SHALL produce a
   half-size image whose every pixel is within 1e-4 grey levels of
   `downsample2x` from `src/core/image.ts` (checked on `/selftest`).
2. WHEN the domain statistics pass runs, THE GPU_Encoder SHALL produce for each
   domain the mean and the centred sum of squares Saa_c, each within 1e-4
   absolute plus 1e-5 relative of the f64 values computed from the CPU's shrunk
   domain, in the CPU's domain order (checked on `/selftest`).
3. WHEN the range statistics pass runs, THE GPU_Encoder SHALL produce for each
   range block its mean and centred sum of squares Sbb_c, with the same
   tolerances as R6.2 (checked on `/selftest`).
4. WHEN a domain is constant, THE domain statistics pass SHALL produce
   Saa_c exactly 0.

### R7 — Search correctness against the CPU oracle

**User story:** As the author, I want proof that the GPU result is as good as
the CPU's, so the GPU encoder can replace it.

#### Acceptance criteria
1. WHEN an image is encoded on the GPU, THE GPU_Encoder SHALL produce one
   `Transform` per range block, in the CPU's raster order, with the same
   `rx`, `ry`, `size` as the CPU encoding.
2. FOR EACH range block, THE Oracle SHALL compute the error of the GPU's
   transform as Σ(s·a + o − b)² in f64, directly from the original pixels and
   the dequantised s and o, and likewise for the CPU's transform.
3. FOR EACH range block on each `/selftest` image, THE GPU_Encoder SHALL satisfy
   `gpuErr ≤ cpuErr · (1 + ORACLE_REL_TOL) + ORACLE_ABS_TOL`, with
   `ORACLE_REL_TOL = 1e-4` and `ORACLE_ABS_TOL = 1e-2` grey levels² as named
   constants. These bounds SHALL NOT be loosened to make a case pass.
4. THE Oracle SHALL NOT require the GPU's chosen domain or isometry to equal the
   CPU's, except in the exact-tie cases of R9.4.
5. THE Selftest_Page SHALL report, per case, the worst `gpuErr / cpuErr` ratio,
   the number of blocks that needed the absolute allowance, the number of blocks
   whose exact error differs from the CPU's at all (`gpuErr ≠ cpuErr` in f64),
   and the number of unresolved blocks (R15.4).
6. **[P]** FOR ANY image, any CPU encoding and any candidate encoding, THE Oracle
   SHALL pass the candidate when every block's error is within the R7.3 bound,
   SHALL pass the CPU encoding against itself, and SHALL fail a candidate in
   which at least one block's error exceeds the bound.
7. THE oracle cases SHALL cover images from 32×32 to 256×256 and the structured
   kinds: random noise, smooth plus noise, gradient, constant, tiled with period
   8, high-contrast, and near-flat.
8. THE GPU_Encoder SHALL take `sQ`, `oQ` and `collageRms = sqrt(E / 64)` of each
   transform from the host's exact f64 `fit()` of the chosen (domain, iso)
   (R15.1), so they equal what the CPU computes for that pair.
9. WHEN the oracle runs on any `/selftest` case, THE GPU_Encoder SHALL give, for
   every block, an exact error equal to the CPU's best error except where the
   chosen (domain, iso) differs from the CPU's with an identical f64 error; THE
   Selftest_Page SHALL count blocks with any difference (R7.5) so a regression
   is visible even when it is within the R7.3 bound.

### R8 — Fit fidelity: same quantisation as fit.ts

**User story:** As the author, I want the GPU to quantise exactly as the CPU
does, so errors are comparable at 1e-4.

#### Acceptance criteria
1. **[P]** FOR ANY 64-pixel blocks a and b in [0, 255], THE Fit_Mirror's
   centred-moment fit in f64 SHALL give the same error as `fit(momentsOf(a, b))`
   within 1e-9 relative plus 1e-6 absolute, and SHALL give the same `sQ` and `oQ`
   or, where they differ (a rounding boundary), an error within that same tolerance.
2. **[P]** FOR ANY a and b, THE Fit_Mirror's `Math.fround` emulation of the GPU
   arithmetic SHALL give an error E_f32 with
   `|E_f32 − E_f64| ≤ ε₀(Saa_c, Sbb_c) + ρ · E_f32`, where E_f64 is the f64
   centred error at the same codes the f32 path chose, and `ε₀`, `ρ` are the
   derived bound of design D11. (The bound is what the completeness check of
   R15.3 relies on; centred moments keep it small.)
3. WHEN a domain is flat (Saa_c = 0), THE GPU_Encoder SHALL use s* = 0, which
   quantises to code 16, as `fit.ts` does, and SHALL NOT special-case s = 0.
4. THE search kernel SHALL clamp s* to ±sMax before quantising, round with
   `floor(x + 0.5)`, and re-solve o for the quantised s, as `fit.ts` does.
5. FOR EACH transform produced on `/selftest`, THE Oracle SHALL verify
   `|s| ≤ sMax < 1`, `sQ` and `oQ` within `[0, 2^bits − 1]`, iso in 0–7, and the
   range and domain rectangles lie inside the image.
6. **[P]** FOR ANY encoding, the invariant checker SHALL report a violation for
   any transform whose codes are out of range, whose iso is outside 0–7, or
   whose rectangle leaves the image, and SHALL report none when all hold.

### R9 — Deterministic ties

**User story:** As the author, I want ties resolved the same way everywhere, so
results are reproducible and match the CPU's rule.

#### Acceptance criteria
1. **[P]** FOR ANY candidates x, y with distinct keys, exactly one of
   `better(x, y)` and `better(y, x)` SHALL hold; `better` SHALL be transitive;
   and equal errors SHALL be ordered by the lower key (lower domain index, then
   lower iso).
2. **[P]** FOR ANY list of candidates with distinct keys and ANY binary-tree
   reduction order, including the GPU's halving pattern over a power-of-two
   workgroup padded with +∞ sentinels, THE Candidate_Order reduction SHALL return
   the same winner as a sequential scan that keeps the first strict minimum, and
   the top-4 variant (per-invocation sorted top-4, halving merges of two sorted
   4-lists) SHALL return the same sorted 4 candidates as the sequential top-4
   under `better`.
3. WHEN an invocation scans domains, THE search kernel SHALL visit them in
   ascending domain index and isometries 0–7 and insert each candidate into its
   running sorted top-4 under R9.1 (a candidate that is not better than the
   current fourth is dropped).
5. **[P]** FOR ANY two lists, each sorted under `better` and holding at most 4
   candidates with distinct keys (padded with sentinels), THE Candidate_Order
   merge SHALL return the first 4 elements of the sorted union.
4. WHEN the image is constant, THE GPU_Encoder SHALL choose domain index 0 and
   iso 0 for every range block; WHEN the image is tiled with period 8, THE
   GPU_Encoder SHALL choose domain index 0 for every range block (checked on
   `/selftest`). The host re-rank applies the CPU's rule to the finalists
   (strictly smaller exact error wins, ties go to the lower (domain index, iso)),
   so exact ties resolve as on the CPU.

### R10 — Timing and environment reporting

**User story:** As the author, I want honest benchmark numbers, so the video and
README can state them with the GPU and browser.

#### Acceptance criteria
1. THE GPU_Encoder SHALL report `gpuMs` (wall-clock from upload to unpacked
   transforms, including the readback wait) and `cpuMs` (wall-clock of
   `encodeGrey`) as separate fields, and SHALL set the side that did not run to null.
2. THE Selftest_Page SHALL display GPU and CPU times in separate columns for
   each case, and SHALL NOT add them together.
3. THE Selftest_Page SHALL display the adapter summary and `navigator.userAgent`
   alongside the timings.
4. WHEN the 512×512 timing case runs, THE Selftest_Page SHALL record both times
   and the oracle verdict for that image.

### R11 — Shader validation

**User story:** As the author, I want every shader checked statically on every
change.

#### Acceptance criteria
1. WHEN `pnpm shaders:check` runs with naga installed, THE check SHALL validate
   `downsample.wgsl`, `stats.wgsl` and `search.wgsl` and exit 0 only if all are valid.
2. WHEN naga is not installed, THE close-out task SHALL NOT be marked done (the
   script exits 0 with a warning, which is not a pass).
3. THE `wgsl-validate` hook SHALL run on each shader save (existing hook,
   exercised for the first time by this spec).

### R12 — Explanatory comments in search.wgsl (learning track L3)

**User story:** As the author, I want to explain `search.wgsl` line by line in
the video, so the comments must carry the reasoning.

#### Acceptance criteria
1. THE `search.wgsl` file SHALL contain comments, near the declarations, stating
   the workgroup size and why 256, and the contents and byte size of each
   workgroup variable with the total against the 16 KB limit.
2. EACH `workgroupBarrier()` call in `search.wgsl` SHALL be immediately preceded
   by a comment that names what must be complete before it and what goes wrong
   without it.
3. THE `search.wgsl` file SHALL contain comments explaining the tree reduction
   (halving pattern, who writes which slot), the top-4 merge (two sorted
   4-lists merged, best 4 kept under `better`, why each step needs a barrier)
   and the tie-break rule (lower key wins).
7. THE `search.wgsl` file SHALL contain a comment explaining why the kernel
   returns 4 finalists instead of one winner: the f32 error cancels terms of
   about 1e5, so its ranking is only reliable to within ε, and the host
   re-ranks the finalists in f64 and checks completeness against ε (design D11).
4. THE `search.wgsl` file SHALL contain a comment explaining why only the
   centred cross-sum Σa′b′ is in the inner loop, and why centred moments are
   used.
5. THE `search.wgsl` file SHALL contain comments explaining why the range block
   is stored 8 times and why shared-memory reads are broadcasts.
6. THE check for R12.1–R12.5 and R12.7 SHALL be an automated Vitest test that reads the
   shader file and fails when a required marker is missing or a barrier lacks its
   preceding comment.

### R13 — The `/selftest` page and `pnpm test:gpu`

**User story:** As the author, I want one command that runs the GPU oracle in a
real browser.

#### Acceptance criteria
1. THE project SHALL provide `pnpm test:gpu`, which runs Playwright against
   `/selftest` using the installed Google Chrome in headed mode.
2. THE Selftest_Page SHALL run all cases sequentially, render a results table, and
   publish `window.__selftest` with `status` and per-case results.
3. WHEN WebGPU is unavailable in the test browser, THE Playwright test SHALL fail
   and print the fallback code and message shown by the page.
4. THE Playwright test SHALL pass only if every case reports `ok`.
5. WHEN `/selftest` is requested, THE dev server SHALL serve `selftest.html`
   (path rewrite), and the production build SHALL include the page.
6. **[P]** FOR ANY case kind, size and seed, THE `selftest-cases` generator SHALL
   return identical pixels on repeated calls and pixel values in [0, 255], so a
   failure reproduces from the case name and seed shown in the table.

### R15 — Host exact re-rank and completeness check

**User story:** As the author, I want the final choice made in f64 and a proof
that no better candidate was missed, so the GPU encoder matches the CPU
encoder's errors instead of approximating them.

#### Acceptance criteria
1. FOR EACH finalist (domain, iso) of a range block, THE Refit module SHALL
   compute Σa, Σb, Σa², Σb², Σab from the original pixels exactly as
   `encodePlane` does (domain shrunk by `downsample2x`, pairing
   `shrunk[forwardMap(iso, 8)[i]]` with `b[i]`, sums accumulated in the same
   order) and call `fit()` from `src/core/fit.ts`.
2. THE Refit module SHALL choose, among the finalists, the one with the strictly
   smallest exact error, ties going to the lower (domain index, iso), and SHALL
   take `sQ`, `oQ` and `collageRms` from that fit.
3. THE Fit_Mirror SHALL provide `epsilonBound(Saa_max, Sbb_c, E_ref)` (design
   D11) and THE Refit module SHALL mark a block **unresolved** when the block
   has 4 finalists and `est₄ − est₁ ≤ 2 · ε`, where est₁ ≤ est₄ are the f32 estimates of the best and
   fourth finalist and ε = `epsilonBound(Saa_max, Sbb_c, est₄)`; `Saa_max` is the
   largest Saa_c over all domains of the image (f64, host) and `Sbb_c` is the
   block's centred sum of squares (f64, host).
4. WHEN a block is unresolved, THE Refit module SHALL scan every domain and
   isometry for that range block with the exact moments of R15.1 and the CPU's
   tie rule, and SHALL use that result; THE GPU_Encoder SHALL return the number
   of unresolved blocks, and THE Selftest_Page SHALL show it per case, including
   the 512×512 timing case.
5. WHEN a block has 4 or fewer candidates in total (some finalist slots hold the
   sentinel), THE Refit module SHALL treat all candidates as finalists and
   SHALL NOT mark the block unresolved. (With at least one domain there are at
   least 8 candidates, so this is a defensive rule; it is tested with a
   synthetic list, and the smallest legal image, 16×16, has 8 candidates per block.)
6. **[P]** FOR ANY candidate list in which every candidate's estimate is within
   ε of its exact error, IF `est₄ − est₁ > 2 · ε`, THEN the candidate with the
   smallest exact error (ties by key) SHALL be among the finalists.
7. **[P]** FOR ANY small image and range block, THE Refit module's exact scan
   over all (domain, iso) SHALL return the same transform fields (`dx`, `dy`,
   `iso`, `sQ`, `oQ`) and `collageRms` as the corresponding block of
   `encodePlane`, and the exact `fit()` error of any single (domain, iso) SHALL
   equal the error `encodePlane` computes for that pair.
8. THE completeness check SHALL rest on one stated assumption (design D11, A1):
   no non-finalist candidate has an exact error more than ε below its f32
   estimate through an s or o code flip between the f32 and f64 paths. THE
   Selftest_Page SHALL make a violation visible (R7.3 failure or a nonzero
   differing-block count with zero unresolved blocks).

### R14 — Scope and boundaries

**User story:** As the maintainer, I want the spec's edges explicit.

#### Acceptance criteria
1. THE GPU_Encoder SHALL support greyscale images with 8×8 range blocks only;
   quadtree splitting and colour SHALL be out of scope.
2. THE spec SHALL NOT create or modify `src/gpu/shaders/decode.wgsl` or
   `src/core/decoder.ts`.
3. THE spec SHALL NOT change files in `src/core`; IF a core change appears
   necessary, THEN the task SHALL stop and report it.
4. THE `src/gpu` modules marked pure SHALL be importable in Node without
   WebGPU globals.

## Out of scope

Quadtree and colour, GPU decode, product UI beyond the self-test page, saving
`.frk` files, timestamp queries, optimising workgroup size (optional L3
experiment), and the in-browser AI upscaler.
