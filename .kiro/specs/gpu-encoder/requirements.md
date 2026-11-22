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

"Correct" means: per range block, the error of the GPU's chosen transform,
recomputed in f64 from the pixels, is within 1e-4 relative of the CPU's best
error. The oracle compares **errors, not chosen transforms**: the GPU may pick a
different domain than the CPU and still be correct (§5.6 Q4).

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
- **Candidate_Order**: `src/gpu/candidate.ts`, the (error, key) ordering.
- **Fit_Mirror**: `src/gpu/fitmirror.ts`, the centred-moment fit in f64 and f32.
- **Oracle**: `src/gpu/oracle.ts`, the GPU-vs-CPU verdict functions.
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
   count SHALL be identifiable as out-of-range.

### R4 — Workgroup memory and buffer sizing (pure)

**User story:** As the author, I want the shared-memory budget computed, not
guessed, so the search kernel stays under the default 16 KB limit (`gpu.md`).

#### Acceptance criteria
1. **[P]** FOR ANY range size in {4, 8, 16} and workgroup size in {64, 128, 256},
   `workgroupMemoryBytes` SHALL equal `8 · rangeSize² · 4 + workgroupSize · 12`, and
   SHALL be ≤ 16 384 for every such combination (so the default limit suffices).
2. THE Buffers module SHALL compute `requiredLimits(width, height, params)`
   covering workgroup invocations, workgroup size X, workgroup storage size,
   storage buffers per stage, and the largest storage buffer size.
3. **[P]** FOR ANY two image sizes where the first has no more pixels than the
   second (same params), every required limit for the first SHALL be ≤ the
   corresponding limit for the second.
4. THE GPU_Encoder SHALL perform exactly one `mapAsync` readback per encode, on a
   single staging buffer holding `rangeCount · 16` bytes.

### R5 — Parameter and record packing (pure)

**User story:** As the author, I want the host/shader byte layout proven, so a
packing mistake cannot corrupt results silently.

#### Acceptance criteria
1. **[P]** FOR ANY valid `Params` (image size, stride, quantisation, counts,
   dispatch width), `unpackParams(packParams(p))` SHALL equal p, and the packed
   byte length SHALL be a multiple of 16.
2. **[P]** FOR ANY valid record (domain index, iso 0–7, sQ, oQ within
   `2^bits − 1`, f32 error), `unpackRecord(packRecord(r))` SHALL equal r, and
   the (dx, dy) recovered through the domain grid SHALL equal the origin of that
   domain index.
3. THE Buffers module SHALL produce `Transform[]` from a readback `Uint32Array`
   with `rx`, `ry` on the 8×8 range grid in raster order, `size` 8, and `dx`, `dy`
   from the domain grid.
4. THE result record SHALL be 16 bytes: key, `sQ | oQ << 16`, f32 error bits, reserved.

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
   `gpuErr ≤ cpuErr · (1 + 1e-4) + ORACLE_ABS_TOL`, with `ORACLE_ABS_TOL` a named
   constant (proposed 1e-2 grey levels²; see design Open questions).
4. THE Oracle SHALL NOT require the GPU's chosen domain or isometry to equal the
   CPU's, except in the exact-tie cases of R9.4.
5. THE Selftest_Page SHALL report, per case, the worst `gpuErr / cpuErr` ratio and
   the number of blocks that needed the absolute allowance.
6. **[P]** FOR ANY image, any CPU encoding and any candidate encoding, THE Oracle
   SHALL pass the candidate when every block's error is within the R7.3 bound,
   SHALL pass the CPU encoding against itself, and SHALL fail a candidate in
   which at least one block's error exceeds the bound.
7. THE oracle cases SHALL cover images from 32×32 to 256×256 and the structured
   kinds: random noise, smooth plus noise, gradient, constant, tiled with period
   8, high-contrast, and near-flat.
8. THE GPU_Encoder SHALL fill `collageRms` of each transform from an f64
   recomputation at the chosen transform: `sqrt(E / 64)`.

### R8 — Fit fidelity: same quantisation as fit.ts

**User story:** As the author, I want the GPU to quantise exactly as the CPU
does, so errors are comparable at 1e-4.

#### Acceptance criteria
1. **[P]** FOR ANY 64-pixel blocks a and b in [0, 255], THE Fit_Mirror's
   centred-moment fit in f64 SHALL give the same error as `fit(momentsOf(a, b))`
   within 1e-9 relative plus 1e-6 absolute, and SHALL give the same `sQ` and `oQ`
   or, where they differ (a rounding boundary), an error within that same tolerance.
2. **[P]** FOR ANY a and b, THE Fit_Mirror's `Math.fround` emulation of the GPU
   arithmetic SHALL give an error within 1e-6 relative plus 1e-3 absolute of the
   f64 centred value. (Demonstrates the centred form meets the oracle precision
   where raw f32 moments do not.)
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
   the same winner as a sequential scan that keeps the first strict minimum.
3. WHEN an invocation scans domains, THE search kernel SHALL visit them in
   ascending domain index and isometries 0–7 and replace its running best only
   when the new candidate is better under R9.1.
4. WHEN the image is constant, THE GPU_Encoder SHALL choose domain index 0 and
   iso 0 for every range block; WHEN the image is tiled with period 8, THE
   GPU_Encoder SHALL choose domain index 0 for every range block (checked on
   `/selftest`).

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
   (halving pattern, who writes which slot) and the tie-break rule (lower key wins).
4. THE `search.wgsl` file SHALL contain a comment explaining why only the
   centred cross-sum Σa′b′ is in the inner loop, and why centred moments are
   used.
5. THE `search.wgsl` file SHALL contain comments explaining why the range block
   is stored 8 times and why shared-memory reads are broadcasts.
6. THE check for R12.1–R12.5 SHALL be an automated Vitest test that reads the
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
