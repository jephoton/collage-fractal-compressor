# Design: gpu-encoder

Design-First spec (seed: `docs/kiro/spec-seeds.md` §3, milestone M3). The
algorithm and kernel shape are in the brief; this document cites them and
records only the decisions specific to implementing them.

- GPU encoder passes, kernel shape, scale check: brief §6.3.
- Least-squares fit and the "only Σab in the inner loop" trick: §5.2.
- Test strategy, GPU oracle, naga hook: §9. Risks (headless WebGPU on Windows,
  shader debugging): §12. Self-check Q4 (the GPU may pick a different domain
  than the CPU and still be correct): §5.6.
- GPU rules (default limits, deterministic ties, one staging buffer, debug at
  64×64): `.kiro/steering/gpu.md`.
- Ownership (`search.wgsl` is agent-written but must be explainable line by
  line; `decode.wgsl` is out of scope here): `.kiro/steering/collaboration.md`,
  `docs/learning/track.md` L3.
- CPU specification being matched: `src/core/encoder.ts` (`encodePlane`),
  `fit.ts`, `isometry.ts`, `image.ts`.

## Scope

Greyscale, fixed 8×8 range blocks, 16×16 domains shrunk 2× to 8×8, default
`EncodeParams` (`domainStride` 8, `DEFAULT_QUANT`). Quadtree and colour belong
to `colour-quadtree`. GPU decode belongs to `gpu-decoder`.

## Architecture

```mermaid
flowchart LR
  subgraph Node-testable pure modules
    L[layout.ts<br/>geometry, dispatch plan]
    B[buffers.ts<br/>sizes, limits, packing]
    C[candidate.ts<br/>order, reduction mirror]
    F[fitmirror.ts<br/>centred fit, f32 mirror]
    O[oracle.ts<br/>GPU vs CPU verdict]
  end
  subgraph Browser only
    D[device.ts<br/>adapter, device, limits, errors]
    E[encoder.ts<br/>passes, readback, encodeAuto]
    S[shaders/*.wgsl]
    P[src/app/selftest.ts<br/>+ selftest.html]
  end
  E --> L & B & D & S
  P --> E & O
  O --> core[(src/core)]
  C --> core
  F --> core
  E --> core
  PW[Playwright<br/>pnpm test:gpu] -->|headed Chrome| P
```

## Module map

```
src/gpu/
  layout.ts       domain grid <-> origin, range grid, 2D dispatch plan        [R3]   pure
  buffers.ts      workgroup/buffer sizes, required limits, checkLimits,
                  uniform + result-record pack/unpack                          [R1.4,R4,R5] pure
  candidate.ts    Candidate order (error, then key), reduction mirror          [R9]   pure
  fitmirror.ts    centred-moment fit (f64) + Math.fround f32 mirror            [R8]   pure
  oracle.ts       compare GPU vs CPU encodings by error; invariant checks      [R7,R8] pure
  device.ts       requestGpuDevice(), typed failure reasons, device-lost hook  [R1]
  encoder.ts      encodeGpu(), encodeAuto() (GPU, else CPU + reason), timings [R2,R6,R10]
  shaders/
    downsample.wgsl   full -> half image                                       [R6]
    stats.wgsl        entry points domain_stats, range_stats                   [R6]
    search.wgsl       the search kernel (explanatory comments required)        [R7,R9,R12]
src/app/
  index.html          placeholder landing page (product UI is a later spec)
  selftest.html, selftest.ts   the oracle page (served at /selftest)           [R13]
  selftest-cases.ts   seeded image generators and case list (pure)             [R13]
  selftest.spec.ts    Playwright driver for pnpm test:gpu                      [R13]
playwright.config.ts
```

`src/gpu` imports `src/core`; `src/core` never imports `src/gpu` or `src/app`.
Everything marked pure must import in Node without touching `navigator` or
`GPUDevice` values (types only), so Vitest can run it.

## Pass pipeline (brief §6.3)

```mermaid
sequenceDiagram
  participant H as Host (encoder.ts)
  participant G as GPU
  H->>G: upload image (f32), params, inverse-iso maps
  H->>G: pass 1 downsample: image -> half
  H->>G: pass 2a domain_stats: per domain (mean, Saa_c)
  H->>G: pass 2b range_stats: per range (mean, Sbb_c)
  H->>G: pass 3 search: 1 workgroup per range, 256 invocations
  G-->>H: copy results -> one staging buffer, one mapAsync
  H->>H: unpack records -> Transform[]; recompute collageRms in f64
```

One command encoder, one submit, one readback. Only the final result record
buffer is read back (`gpu.md`); intermediate buffers are read back only by the
`/selftest` stats cases, in a separate debug path.

## Key decisions

### D1. Domain addressing through the half image

The CPU shrinks each 16×16 domain at origin (dx, dy) by 2× box average. If dx
and dy are even, that equals the 8×8 window of the half image whose top-left
is (dx/2, dy/2), because the 2×2 averaging grid aligns. So the GPU downsamples
the whole image once and every domain is a window into it. Consequence: the GPU
path requires `domainStride` even (the default 8 is). Odd strides are
**unsupported on GPU** and fall back to the CPU with reason
`unsupported-params` (R2.3).

Domain index = raster order over (dy outer, dx inner), identical to
`buildDomainPool` in `encoder.ts`:
`cols = floor((W − 16)/stride) + 1`, `rows = floor((H − 16)/stride) + 1`,
`index = row·cols + col`, `dx = col·stride`, `dy = row·stride`. Zero domains
when W or H < 16.

### D2. The isometry is applied to the range copies, not the domain

CPU: `sab = Σᵢ shrunk[map[i]] · b[i]` with `map = forwardMap(iso, 8)`. Substituting
j = map[i] gives `sab = Σⱼ shrunk[j] · b[inv[j]]` with `inv = inverseMap(iso, 8)`.
So the kernel builds 8 permuted copies of the range block, one per iso, and
every domain pixel is read once and multiplied against all 8 copies (brief
§6.3). The 8 inverse maps come from `src/core/isometry.ts` (`inverseMap`) and are
uploaded as a 512-entry `u32` storage buffer. The shader has no hand-written
isometry formulas, so core stays the single source of truth for the symmetry
definitions and iso numbering (0–7).

### D3. Mean-centred moments (the one deliberate difference from fit.ts's arithmetic)

`fit.ts` evaluates E from raw moments: `E = s²Σa² + n·o² + Σb² + 2·s·o·Σa − 2·s·Σab − 2·o·Σb`.
Each term is up to ~4×10⁶ for 8×8 blocks of 0–255 pixels. In f32 (unit
roundoff 6×10⁻⁸) the cancellation leaves an absolute error around 0.5–1, which
is 10⁻³ relative for a typical block with E ≈ 10³. That is ten times the oracle
tolerance of 10⁻⁴, so a GPU that selects candidates by this f32 error would
pick candidates whose true error exceeds the CPU best by more than the
tolerance.

The mathematically identical centred form avoids the cancellation. Let
ā = Σa/n, b̄ = Σb/n, a′ = a − ā, b′ = b − b̄, `Saa_c = Σa′²`, `Sbb_c = Σb′²`,
`Sab_c = Σa′b′` (= Σa′b, because Σa′ = 0). Then:

```
s*     = Sab_c / Saa_c           (equals fit.ts closedForm s; flat domain Saa_c = 0 -> s* = 0)
sQ     = quantiseS(s*)           (clamp to ±sMax, round(t · sLevels), same as fit.ts)
o_g    = b̄ − s·ā  with s = dequantised sQ     (equals fit.ts "oGivenS")
oQ     = quantiseO(o_g)
δ      = s·ā + o − b̄            (o = dequantised oQ; the o-rounding residual)
E      = Sbb_c − 2·s·Sab_c + s²·Saa_c + n·δ²
```

This is algebraically equal to `errorAt(m, s, o)` at the quantised (s, o) (cross
terms vanish because Σa′ = Σb′ = 0). Same quantisation, same clamping, same
flat-domain rule, same rounding. The only change is the arithmetic order used
to evaluate E. Details that must match fit.ts:

- Flat domain (`Saa_c = 0`): s* = 0, which quantises to code 16 (s ≈ 0.032, not
  0). The GPU follows the same path and must not special-case s = 0.
- Rounding: after clamping, `t ≥ 0`, so `Math.round(t·levels)` equals
  `floor(t·levels + 0.5)`. The shader uses `floor(x + 0.5)`, not WGSL `round()`
  (round-half-to-even).
- A constant domain gives `Saa_c = 0` exactly in f32: the mean of n equal values
  is exact for n = 64, so every a′ is 0.

`fitmirror.ts` implements this form in f64 and in a `Math.fround` mirror, and
Vitest proves (a) it agrees with `fit()` and (b) the f32 mirror stays within a
stated bound of the f64 value, before any WGSL is written (R8).

The `docs/decisions/` entry for this (task 13) records that the GPU error is
evaluated in centred form, and why.

### D4. Search kernel layout

Workgroup size 256 (constant `WG_SIZE`, the default-limit maximum). One
workgroup per range block. `Params.rangeCount` and a 2D dispatch (R3.4) lift
the 65 535-per-dimension limit; a workgroup whose linear index is ≥ rangeCount
returns **before** any barrier, uniformly for the whole workgroup.

Workgroup memory (bytes, `workgroupMemoryBytes(8, 256)` = 5 120 of 16 384):

| Variable | Type | Size |
|---|---|---|
| `bCopies` | `array<f32, 512>`: 8 isos × 64 px, centred b′ | 2 048 |
| `redErr` | `array<f32, 256>` | 1 024 |
| `redKey` | `array<u32, 256>`: `domainIndex << 3 \| iso` | 1 024 |
| `redFit` | `array<u32, 256>`: `sQ \| oQ << 16` | 1 024 |

Bindings (group 0): `0` uniform `Params`; `1` `image` (storage, read);
`2` `half` (storage, read); `3` `domainStats` (`array<vec2<f32>>` = mean, Saa_c);
`4` `rangeStats` (`array<vec2<f32>>` = mean, Sbb_c); `5` `invMaps`
(`array<u32, 512>`); `6` `results` (`array<vec4<u32>>`, read_write). That is 6
storage buffers, under the default `maxStorageBuffersPerShaderStage` of 8.

Kernel in pseudocode (the real file carries the L3 comments, R12):

```pascal
ENTRY search(workgroup_id, local_invocation_index lid)
  r ← linear range index from workgroup_id and dispatchX
  IF r ≥ rangeCount THEN RETURN                       // uniform per workgroup, before barriers
  // load phase: 512 writes shared by 256 invocations (2 each)
  FOR idx IN {lid, lid+256} DO
    k ← idx / 64 ; j ← idx % 64
    bCopies[idx] ← image[range pixel invMaps[k·64 + j]] − rangeMean[r]
  END FOR
  workgroupBarrier()                                   // B1: copies complete before any read
  best ← (err = +INF, key = 0xFFFFFFFF, fit = 0)
  FOR d ← lid TO domainCount−1 STEP 256 DO             // ascending d per invocation
    acc[0..7] ← 0
    FOR j ← 0 TO 63 DO                                 // domain pixel read ONCE
      a ← half[window(d, j)] − domainMean[d]
      FOR k ← 0 TO 7 DO acc[k] += a · bCopies[k·64 + j] END FOR
    END FOR
    FOR k ← 0 TO 7 DO
      (sQ, oQ, E) ← centredFit(acc[k], domainStats[d], rangeStats[r])
      IF better((E, d·8+k), (best.err, best.key)) THEN best ← (E, d·8+k, sQ|oQ<<16) END IF
    END FOR
  END FOR
  redErr[lid], redKey[lid], redFit[lid] ← best
  workgroupBarrier()                                   // B2: all 256 partial winners written
  FOR s ← 128 DOWNTO 1 STEP /2 DO                      // tree reduction
    IF lid < s AND better(slot lid+s, slot lid) THEN slot lid ← slot lid+s END IF
    workgroupBarrier()                                 // B3: step done before next halving
  END FOR
  IF lid = 0 THEN results[r] ← (redKey[0], redFit[0], bitcast(redErr[0]), 0) END IF
```

`better(x, y)` is the strict order of D5. Barriers are in uniform control flow
(never inside the `IF lid < s`), which WGSL requires.

Reads of `bCopies[k·64 + j]` use the same address in every invocation at a given
step (a broadcast), so the shared-memory reads do not bank-conflict. This goes
in the comments.

### D5. Deterministic ties

Order on candidates: `(error, key)` compared lexicographically, `key = domainIndex·8 + iso`.
`better(x, y) = x.err < y.err || (x.err == y.err && x.key < y.key)`. This is a
strict total order on distinct keys, so the result of the tree reduction is
independent of reduction shape and equals a sequential scan keeping the first
strict minimum, which is exactly what `encodePlane` does (it replaces only on a
strictly smaller error while scanning domains ascending, isos 0–7).

Honest limit: the GPU compares f32 estimates, the CPU compares f64 values.
Near-ties that the CPU resolves by a 10⁻¹⁵ difference can resolve the other
way on GPU. Per brief §5.6 Q4 that is still correct, which is why the oracle
compares errors (D6). Exact ties are checked only where they are exact in f32 as
well: a constant image (all products are 0) and an image tiled with period 8
(all domains identical content, same arithmetic), where the expected winner has
domain index 0. Iso-ties between different permutations of the same copy may
differ in the last f32 bit because the summation order differs, so the page does
not assert on the iso of those; the comparator property covers it host-side.

### D6. The oracle compares errors, in f64, recomputed from pixels

For each range block the oracle takes the GPU's chosen
`(dx, dy, iso, sQ, oQ)`, rebuilds the shrunk domain from the **original** image
with `downsample2x`, applies `forwardMap(iso, 8)`, dequantises with
`dequantiseS/O`, and computes `Σ(s·a + o − b)²` directly in f64. It does the
same for the CPU's chosen transform (not the stored `collageRms`, to avoid the
sqrt round trip), and requires

```
gpuErr ≤ cpuErr · (1 + ORACLE_REL_TOL) + ORACLE_ABS_TOL
ORACLE_REL_TOL = 1e-4        (seed §3)
ORACLE_ABS_TOL = 1e-2        (grey levels², proposed; see Open questions)
```

The absolute term exists because for near-perfect fits (E ≈ 0) a relative-only
bound is unsatisfiable with f32 `o` (error ≈ 255 · 6×10⁻⁸ ≈ 1.5×10⁻⁵ in o,
times 2nδ ≈ 256, so ≈ 4×10⁻³ in E). The report gives the worst ratio and the
count of blocks that needed the absolute allowance, so the allowance cannot hide
a real regression.

The oracle never compares chosen domains or isos (brief §5.6 Q4), except in the
two exact-tie cases of D5.

### D7. collageRms is recomputed on the host

The record carries the GPU's f32 E, but `Transform.collageRms` is filled from an
f64 recomputation of E at the chosen transform (the same direct sum as D6). The
confidence value then does not inherit f32 noise, and equals what the CPU would
report for that transform. Cost: 4 096 blocks × 64 pixels for a 512×512 image.

### D8. Device, limits, errors

`requestGpuDevice(gpu = navigator.gpu)` takes the entry point as a parameter so
Node tests can pass fakes. It returns a discriminated union:

```ts
type FallbackCode =
  | "no-webgpu" | "no-adapter" | "device-request-failed"
  | "limit-insufficient" | "unsupported-params"
  | "device-lost" | "validation-error" | "readback-failed";
type GpuResult =
  | { ok: true; device: GPUDevice; adapter: AdapterSummary; limits: LimitSummary }
  | { ok: false; code: FallbackCode; message: string; details?: LimitShortfall[] };
```

The required limits come from `requiredLimits(width, height, params)` in
`buffers.ts` (pure): `maxComputeInvocationsPerWorkgroup ≥ 256`,
`maxComputeWorkgroupSizeX ≥ 256`, `maxComputeWorkgroupStorageSize ≥ workgroupMemoryBytes`,
`maxStorageBuffersPerShaderStage ≥ 6`, `maxStorageBufferBindingSize ≥ largest buffer`,
`maxBufferSize ≥ largest buffer`, `maxComputeWorkgroupsPerDimension` (used by the
dispatch plan rather than rejected). `checkLimits(required, actual)` returns
the list of shortfalls `{ limit, required, actual }`; the UI prints these.

Runtime errors: `device.lost` is observed once and stored; encode calls made
after loss return `device-lost`. Each encode wraps the passes in
`pushErrorScope("validation")` / `popErrorScope()` and an out-of-memory scope;
an error aborts the GPU encode and `encodeAuto` falls back with
`validation-error` plus the message.

### D9. Fallback and timing contract

```ts
interface EncodeTimings { gpuMs: number | null; cpuMs: number | null }
interface AutoEncodeResult {
  encoding: Encoding;
  backend: "gpu" | "cpu";
  fallback?: { code: FallbackCode; message: string };
  timings: EncodeTimings;      // never summed; the unused side is null
  environment: { adapter?: AdapterSummary; userAgent: string };
}
```

`gpuMs` is wall-clock from upload to unpacked `Transform[]` (includes the
`mapAsync` wait, includes the host f64 `collageRms` pass); `cpuMs` is wall-clock
of `encodeGrey`. `encodeAuto` fills only the side it ran. The `/selftest` page
runs both for every case and shows them in separate columns, together with
adapter info and `navigator.userAgent` (product honesty rule: benchmarks state
GPU and browser). No speed-up claim is computed or displayed beyond the two raw
numbers.

### D10. `/selftest` page and Playwright

Vite's root is `src/app`, so the page is `src/app/selftest.html`. A small Vite
plugin rewrites `/selftest` to `/selftest.html` in dev and preview, and
`build.rollupOptions.input` lists both pages. Vite's file-system allow list
defaults to the root, which would block importing `../gpu/**` and `?raw`
shaders, so `server.fs.allow` is set to the repository root.

The page runs the case list sequentially, renders a table
(`data-testid="selftest-table"`), and publishes
`window.__selftest = { status: "running" | "done", env, cases: CaseResult[] }`.
`CaseResult = { name, ok, detail, maxRatio, blocks, absAllowanceBlocks, gpuMs, cpuMs }`.

Playwright (`@playwright/test`, `channel: "chrome"`, `headless: false`,
`--enable-unsafe-webgpu`) opens `/selftest`, waits for `status === "done"`, and
asserts every case `ok`. If WebGPU is unavailable in that browser the test
**fails** with the fallback reason shown on the page (a skip would hide a dead
oracle). Brief §12 notes headless WebGPU on Windows is flaky, hence headed. The
webServer entry starts `pnpm dev` (reusing a running server).

The page accepts `?forceFallback=<code>` so the fallback path (R2) is exercised
by Playwright on a machine that does have WebGPU.

## Testing strategy

- **Vitest + fast-check (Node)**: one property per `[P]` criterion on the pure
  modules (list below). Generators stay small (images 16–64 px, blocks 8×8) and
  use `fc.float` with `noNaN`, values in [0, 255]. Device tests use fakes.
- **Example tests (Node)**: `requestGpuDevice` against fakes for each failure
  code; `search.wgsl` comment lint (every `workgroupBarrier()` is preceded by a
  comment naming why; required L3 section markers present); record size is 16 B.
- **GPU oracle (`/selftest`, `pnpm test:gpu`)**: stats-vs-CPU cases, then the
  encoder oracle on random and structured images (constant, tiled-8, gradient,
  high-contrast noise, near-flat), sizes 32 → 256, plus a 512 timing case.
  Seeded, so a failure reproduces.
- **Static**: `pnpm shaders:check` on every `.wgsl` (naga must be installed;
  `check-wgsl.mjs` exits 0 with a warning when naga is missing, so task 1 verifies
  `naga --version`).
- **Review**: `shader-reviewer` agent against `gpu.md` and the brief, before
  close-out.
- Debug order (`gpu.md`): 32×32, then 64×64, then larger.

## Performance and risk notes

- Scale (brief §6.3): 512×512, stride 8 gives 4 096 ranges × 3 969 domains × 8
  isos × 64 = 8.3×10⁹ multiply-adds. Each invocation handles about 16 domains.
- **Watchdog (Windows TDR):** one very long dispatch can be killed by the OS. The
  dispatch plan supports splitting into chunks (`maxRangesPerDispatch`); the default is one
  dispatch, and the chunk size is lowered only if the 512 case trips it.
- Optional later experiment (learning track L3): workgroup size 64/128/256 and
  stride. `WG_SIZE` is a single constant for that purpose.

## Boundaries and invariants (tested)

- `src/core` unchanged by this spec. If a core change looks necessary, stop and
  raise it.
- Every transform from the GPU encoder satisfies `|s| ≤ sMax < 1`, codes within
  `[0, 2^bits − 1]`, and the rectangle (rx, ry, 8) lies inside the image.
- Per-block GPU error ≤ CPU best × (1 + 1e-4) (+ the absolute allowance of D6).
- `decode.wgsl` is not touched or created here.

## Open questions

1. **ORACLE_ABS_TOL = 1e-2 grey²** is a proposal derived from f32 precision of `o`
   (D6). Needs the author's sign-off, since the seed states a purely relative
   1e-4.
2. **Centred-moment arithmetic (D3)** deviates from fit.ts's raw-moment
   arithmetic while keeping the same quantisation, clamping and (mathematically)
   the same error. The seed says "must match fit.ts exactly"; this reading
   matches the quantities exactly but not the floating-point evaluation order.
   Confirm, then record as a decision.
3. **URL form**: `/selftest` (rewritten) vs `/selftest.html`. Design assumes both work.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system, essentially a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

All properties run in Node under Vitest with fast-check, minimum 100 runs each.
Tag format: **Feature: gpu-encoder, Property N: <title>**. Properties for
criteria that need a real GPU (R6, R7.3, R9.4, R10, R13) are not listed here;
they are `/selftest` cases.

### Property 1: Domain grid matches the CPU pool

For any image size, range size 8 and even stride ≥ 2, `originOf(0..count−1)`
equals the (dy outer, dx inner) enumeration of origins used by `buildDomainPool`,
`domainCount` equals its length (0 when width or height < 16), and
`indexOf(originOf(i)) = i` for every valid i.

**Validates: Requirements 3.1, 3.2, 3.3**

### Property 2: Dispatch plan covers every range once

For any range count, dispatch-dimension limit and per-dispatch cap, the plan's
dispatches cover exactly the indices `0..count−1`, each once, with every
dimension ≤ the limit and no dispatch covering more than the cap.

**Validates: Requirements 3.4**

### Property 3: Workgroup coordinates round-trip

For any range count and dispatch width, mapping (x, y) to the linear range index
and back round-trips, and every index ≥ count is identified as out of range.

**Validates: Requirements 3.5**

### Property 4: Workgroup memory formula and budget

For any range size in {4, 8, 16} and workgroup size in {64, 128, 256},
`workgroupMemoryBytes = 8·rangeSize²·4 + workgroupSize·12` and is ≤ 16 384.

**Validates: Requirements 4.1**

### Property 5: Required limits are monotone in image size

For any two image sizes with pixel counts p₁ ≤ p₂ and the same params, every
required limit for the first is ≤ the same limit for the second.

**Validates: Requirements 4.3**

### Property 6: checkLimits reports exactly the shortfalls

For any required-limits map and actual-limits map, the returned list contains
exactly the limits with actual < required (with both values), and is empty iff
all requirements are met.

**Validates: Requirements 1.4**

### Property 7: Parameter block round-trip

For any valid `Params`, `unpackParams(packParams(p))` equals p and the packed
length is a multiple of 16 bytes.

**Validates: Requirements 5.1**

### Property 8: Result record round-trip

For any valid record (domain index, iso, sQ, oQ within range, f32 error),
`unpackRecord(packRecord(r))` equals r, and the (dx, dy) recovered via the domain
grid equals the origin of that index.

**Validates: Requirements 5.2, 5.3, 5.4**

### Property 9: Candidate order is a strict total order with the lower-key tie-break

For any candidates with distinct keys, exactly one of `better(x, y)`, `better(y, x)`
holds; `better` is transitive; and when errors are equal the lower key (lower
domain index, then lower iso) is better.

**Validates: Requirements 9.1**

### Property 10: Reduction shape does not change the winner

For any list of candidates with distinct keys and any binary-tree reduction order,
including the GPU halving pattern over a power-of-two workgroup padded with +∞
sentinels, the winner equals the sequential first-strict-minimum scan.

**Validates: Requirements 9.2, 9.3**

### Property 11: Centred fit equals fit.ts

For any 64-pixel blocks a and b in [0, 255] (including constant a), the f64
centred-moment fit gives the same error as `fit(momentsOf(a, b))` within
1e-9 relative plus 1e-6 absolute, and the same `sQ`, `oQ` or, at a rounding
boundary, an error within that tolerance. A constant a gives s code 16.

**Validates: Requirements 8.1, 8.3**

### Property 12: f32 centred arithmetic meets the oracle precision

For any blocks a and b in [0, 255], the `Math.fround` emulation of the GPU
arithmetic gives an error within 1e-6 relative plus 1e-3 absolute of the f64
centred value.

**Validates: Requirements 8.2**

### Property 13: Oracle verdict is determined by errors and the bound

For any image, any CPU encoding and any candidate encoding, the oracle passes the
CPU encoding against itself, passes a candidate when every block's error is
within `cpuErr·(1 + 1e-4) + ORACLE_ABS_TOL`, and fails a candidate with at least
one block above that bound; the verdict does not depend on the chosen domains
or isos when errors are equal.

**Validates: Requirements 7.2, 7.4, 7.6**

### Property 14: Invariant checker detects violations

For any encoding, the checker reports a violation for each transform with a code
out of range, an iso outside 0–7 or a rectangle outside the image, and reports
none when all transforms satisfy the invariants (including `|s| ≤ sMax < 1`).

**Validates: Requirements 8.5, 8.6**

### Property 15: Selftest images are deterministic and in range

For any case kind, size and seed, the generator returns identical pixels on
repeated calls, and every pixel is in [0, 255].

**Validates: Requirements 13.6, 7.7**

### Example-based and GPU checks (not properties)

`requestGpuDevice` failure codes against fakes (R1.1–R1.3, R1.5–R1.8);
`encodeAuto` fallback and `?forceFallback` (R2); stats passes vs CPU (R6); GPU
oracle cases and exact-tie cases (R7, R9.4); timings and environment (R10);
`search.wgsl` comment lint (R12); Playwright driver (R13).
