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
    C[candidate.ts<br/>order, top-K merge, reduction mirror]
    F[fitmirror.ts<br/>centred fit, f32 mirror, epsilon bound]
    R[refit.ts<br/>exact moments, f64 re-rank, completeness, exact scan]
    O[oracle.ts<br/>GPU vs CPU verdict]
  end
  subgraph Browser only
    D[device.ts<br/>adapter, device, limits, errors]
    E[encoder.ts<br/>passes, readback, encodeAuto]
    S[shaders/*.wgsl]
    P[src/app/selftest.ts<br/>+ selftest.html]
  end
  E --> L & B & D & S & R
  P --> E & O
  O --> core[(src/core)]
  C --> core
  F --> core
  R --> C & F & L & core
  E --> core
  PW[Playwright<br/>pnpm test:gpu] -->|headed Chrome| P
```

## Module map

```
src/gpu/
  layout.ts       domain grid <-> origin, range grid, 2D dispatch plan        [R3]   pure
  buffers.ts      workgroup/buffer sizes, required limits, checkLimits,
                  uniform + result-record pack/unpack                          [R1.4,R4,R5] pure
  candidate.ts    Candidate order (error, then key), top-K merge, reduction
                  mirrors (sequential, halving, top-4)                         [R9]   pure
  fitmirror.ts    centred-moment fit (f64) + Math.fround f32 mirror, and the
                  error bound epsilonBound (D11)                               [R8]   pure
  refit.ts        exact moments per (range, domain, iso), f64 re-rank of
                  finalists, completeness check, exact per-block scan          [R15]  pure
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
  H->>G: pass 3 search: 1 workgroup per range, 256 invocations, top-4 finalists
  G-->>H: copy results -> one staging buffer, one mapAsync
  H->>H: unpack finalists; exact f64 refit of each (fit.ts); pick best (CPU tie rule)
  H->>H: completeness check against epsilon; unresolved blocks -> exact host scan
  H->>H: Transform[] with sQ, oQ, collageRms from the exact fit
```

One command encoder, one submit, one readback. Only the final result record
buffer is read back (`gpu.md`); intermediate buffers are read back only by the
`/selftest` stats cases, in a separate debug path. The host work after the
readback is pure TypeScript (`refit.ts`) and runs in Node tests.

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

The mathematically identical centred form reduces the cancellation. (Task 4
measured that it does not remove it: the f32 estimate is still off by up to
about 0.63 grey² on textured blocks, which is why the GPU returns finalists and
the host re-ranks them in f64, D11. Centred moments stay because they keep the
error bound ε of D11 small, and so keep unresolved blocks rare: the raw form
has terms of about 4×10⁶ that the bound would have to cover.) Let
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
Vitest proves (a) it agrees with `fit()` and (b) the f32 mirror stays within the
derived bound ε₀ + ρ·E of the f64 value (D11), before any WGSL is written (R8).

The `docs/decisions/` entry for this (task 13) records the centred-moment
evaluation, the host re-rank and the completeness check together (D11).

### D4. Search kernel layout

Workgroup size 256 (constant `WG_SIZE`, the default-limit maximum). One
workgroup per range block. `Params.rangeCount` and a 2D dispatch (R3.4) lift
the 65 535-per-dimension limit. Each dispatch has `offset` and `count` in a small
per-dispatch uniform (R3.6); the linear range index is
`r = offset + y·dispatchX + x`, and a workgroup with `r ≥ offset + count`
(the dispatch end, not only `rangeCount`) returns **before** any barrier,
uniformly for the whole workgroup. Using only `rangeCount` would let a
workgroup past the end of a shorter dispatch write into the next dispatch's
range.

Each invocation keeps a local **sorted top-4** (`TOPK = 4`) of (err, key) pairs
under `better` (D5) during its strided domain walk; the workgroup reduction
merges these lists. The kernel no longer quantises for the output: it still
computes sQ, oQ internally because the f32 error E is evaluated at the
quantised codes, but it returns only (key, err) per finalist. The host
recomputes the codes exactly (D11).

Workgroup memory (bytes, `workgroupMemoryBytes(8, 256)` = 10 240 of 16 384):

| Variable | Type | Size |
|---|---|---|
| `bCopies` | `array<f32, 512>`: 8 isos × 64 px, centred b′ | 2 048 |
| `redErr` | `array<f32, 1024>`: 256 slots × 4 finalists | 4 096 |
| `redKey` | `array<u32, 1024>`: `domainIndex << 3 \| iso`, same layout | 4 096 |

Formula: `8·rangeSize²·4 + workgroupSize·TOPK·8`. `redFit` is gone (the s/o codes
are not needed from the GPU). The worst case in the tested grid, range 16 with
workgroup 256, is exactly 16 384, which still fits the default limit; the
default configuration leaves about 6 KB spare.

Bindings (group 0): `0` uniform `Params`; `1` `image` (storage, read);
`2` `half` (storage, read); `3` `domainStats` (`array<vec2<f32>>` = mean, Saa_c);
`4` `rangeStats` (`array<vec2<f32>>` = mean, Sbb_c); `5` `invMaps`
(`array<u32, 512>`); `6` `results` (`array<vec4<u32>>`, read_write, two vec4 per
range = 32 B); `7` uniform `Dispatch` (`offset`, `count`). That is 6 storage
buffers, under the default `maxStorageBuffersPerShaderStage` of 8.

Kernel in pseudocode (the real file carries the L3 comments, R12):

```pascal
ENTRY search(workgroup_id, local_invocation_index lid)
  r ← dispatch.offset + workgroup_id.y · dispatchX + workgroup_id.x
  IF r ≥ dispatch.offset + dispatch.count THEN RETURN // dispatch end; uniform, before barriers
  // load phase: 512 writes shared by 256 invocations (2 each)
  FOR idx IN {lid, lid+256} DO
    k ← idx / 64 ; j ← idx % 64
    bCopies[idx] ← image[range pixel invMaps[k·64 + j]] − rangeMean[r]
  END FOR
  workgroupBarrier()                                   // B1: copies complete before any read
  top[0..3] ← sentinel (err = +INF, key = 0xFFFFFFFF)  // sorted best first under better
  FOR d ← lid TO domainCount−1 STEP 256 DO             // ascending d per invocation
    acc[0..7] ← 0
    FOR j ← 0 TO 63 DO                                 // domain pixel read ONCE
      a ← half[window(d, j)] − domainMean[d]
      FOR k ← 0 TO 7 DO acc[k] += a · bCopies[k·64 + j] END FOR
    END FOR
    FOR k ← 0 TO 7 DO
      E ← centredErrorF32(acc[k], domainStats[d], rangeStats[r])  // at the quantised codes
      insert (E, d·8+k) into top under better       // drop if not better than top[3]
    END FOR
  END FOR
  write top[0..3] into redErr/redKey slots 4·lid .. 4·lid+3
  workgroupBarrier()                                   // B2: all 256 partial top-4 lists written
  FOR s ← 128 DOWNTO 1 STEP /2 DO                      // tree reduction of top-4 lists
    IF lid < s THEN
      merge slot lid's list with slot lid+s's list      // two sorted 4-lists, keep best 4
    END IF
    workgroupBarrier()                                 // B3: step done before next halving
  END FOR
  IF lid = 0 THEN results[2r], results[2r+1] ← 4 × (key, bitcast(err)) from slot 0 END IF
```

`better(x, y)` is the strict order of D5. The merge walks the two sorted lists
with two cursors and takes the better head four times; with distinct keys the
result is exactly the first 4 of the sorted union (Property 16). Barriers are in
uniform control flow (never inside the `IF lid < s`), which WGSL requires. The
same-step read of slot `lid+s` and write of slot `lid` never overlap because
`lid < s` implies the written slots (4·lid..4·lid+3) are disjoint from the read
slots (4·(lid+s)..), and the next step reads only after B3.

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

The same strict order drives the per-invocation top-4 insertion, the top-4
merge and the host re-rank, where it is applied to the exact f64 errors of the
finalists with the CPU's rule (strictly smaller error wins; ties go to the lower
key). The top-4 of the reduction equals the sequential top-4 under `better`
(Properties 10, 16).

Honest limit: the kernel ranks f32 estimates and the CPU ranks f64 values, so
the kernel's order is only reliable to within ε (D11). The final choice is made
on the host in f64 among the finalists, so near-ties between finalists resolve
as on the CPU; candidates the kernel mis-ranks outside the top 4 are caught by
the completeness check. Exact ties are checked on `/selftest` where they are
exact in f32 as well: a constant image (all products are 0) and an image tiled
with period 8 (all domains identical content, same arithmetic), where the
expected winner has domain index 0. Iso-ties between different permutations of
the same copy may differ in the last f32 bit because the summation order
differs, so the finalists can be any 4 of the tied candidates; the host re-rank
then picks the lowest key among the finalists, which on a constant image is
(0, 0) because keys 0–3 are always finalists there.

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
ORACLE_ABS_TOL = 1e-2        (grey levels², accepted by the author)
```

The absolute term exists because for near-perfect fits (E ≈ 0) a relative-only
bound is unsatisfiable with f32 `o` (error ≈ 255 · 6×10⁻⁸ ≈ 1.5×10⁻⁵ in o,
times 2nδ ≈ 256, so ≈ 4×10⁻³ in E). The report gives the worst ratio and the
count of blocks that needed the absolute allowance, so the allowance cannot hide
a real regression.

The oracle never compares chosen domains or isos (brief §5.6 Q4), except in the
two exact-tie cases of D5.

With the host exact refit and the completeness check (D11) the f32 `o` noise that
motivated the absolute term no longer reaches the result, so the bound is kept
as headroom, not as an expected allowance: both constants stay at their values
and are not loosened. The oracle additionally reports `differingBlocks`, the
number of blocks where the GPU result's exact f64 error differs from the CPU's at
all (R7.5, R7.9). Expected value: 0 for all blocks except exact-tie cases that
resolve to an equal-error pair; any other nonzero count is a finding even when
the bound passes.

### D7. (superseded by D11) collageRms and codes come from the exact refit

Before D11 the host recomputed only `collageRms` from the f32 winner's codes.
Now `sQ`, `oQ` and `collageRms = sqrt(E/64)` all come from `fit()` on exact f64
moments of the chosen (domain, iso) (R15.1, R7.8), so they equal what the CPU
reports for that pair. Cost: finalists 4 per block, plus a full scan for
unresolved blocks only.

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
`CaseResult = { name, ok, detail, maxRatio, blocks, absAllowanceBlocks, differingBlocks, unresolvedBlocks, gpuMs, cpuMs }`.

Playwright (`@playwright/test`, `channel: "chrome"`, `headless: false`,
`--enable-unsafe-webgpu`) opens `/selftest`, waits for `status === "done"`, and
asserts every case `ok`. If WebGPU is unavailable in that browser the test
**fails** with the fallback reason shown on the page (a skip would hide a dead
oracle). Brief §12 notes headless WebGPU on Windows is flaky, hence headed. The
webServer entry starts `pnpm dev` (reusing a running server).

The page accepts `?forceFallback=<code>` so the fallback path (R2) is exercised
by Playwright on a machine that does have WebGPU.

### D11. Top-4 finalists, host exact re-rank, completeness check

**Problem (task 4, Property 12 measurement).** The centred f32 error
`E = Sbb_c − 2·s·Sab_c + s²·Saa_c + n·δ²` still cancels terms of about 1e5 on
textured blocks. Of 20 000 random pairs, 8 454 had an f32 error more than 1e-3
absolute from the f64 value, up to about 0.63 grey². A kernel that returns only
its f32 argmin can pick a candidate whose exact error exceeds the CPU best by
about twice that, which fails the oracle bound (1e-4 relative + 1e-2 absolute)
on blocks with small E.

**Decision (author).** The GPU returns finalists; the host decides.

1. **Top-4 kernel.** Each invocation keeps a sorted top-4 under `better` (D5);
   the workgroup reduction merges sorted 4-lists in a halving tree. Output: per
   range 4 × (key u32, f32 error bits) = 32 B, best first, sentinel
   `(0xFFFFFFFF, +∞)` in unused slots. No s/o codes, no ε in the record.
   Workgroup memory 10 240 B (D4).
2. **Host exact refit** (`refit.ts`). For each finalist the host recomputes
   Σa, Σb, Σa², Σb², Σab from the original pixels exactly as `encodePlane`
   (shrunk domain by `downsample2x`, `forwardMap(iso, 8)` pairing, same
   accumulation order) and calls `fit()`. The finalist's error is then the
   CPU's value for that pair. The host picks the best with the CPU's rule
   (strictly smaller error; ties to the lower (domain index, iso)). `sQ`, `oQ`,
   `collageRms` come from that fit.
3. **Completeness check.** Let est₁ ≤ … ≤ est₄ be the finalists' f32 estimates
   and ε the bound below, computed on the host from f64 statistics (not from
   the record). If `est₄ − est₁ ≤ 2ε`, the true best might lie outside the
   finalists, and the block is **unresolved**: the host scans every (domain,
   iso) for that range with the exact moments and the CPU's rule (the loop body
   of `encodePlane` for one block, re-implemented in `refit.ts` because
   `src/core` is unchanged, R14.3). Unresolved counts are reported (R15.4).

   *Why it is complete.* Suppose every candidate's estimate satisfies
   `|est − exact| ≤ ε`. A candidate c outside the finalists has `est_c ≥ est₄`
   under the order, so `exact_c ≥ est₄ − ε`. The best finalist has
   `exact ≤ est₁ + ε`. If `est₄ − est₁ > 2ε` then `exact_c >` best finalist's
   exact error, strictly, so c is neither better nor tied, and the best
   finalist is the CPU's best (Property 17).

**The bound ε (derived).** Notation: u = 2⁻²⁴; γₖ = k·u / (1 − k·u); n = 64;
sMax, `h = 2·sMax/31` (s step), `δ̂ = oAbsMax/127` (half the o step, about 2.008,
the largest |δ| when o is not clamped); `A` = Saa_max, the largest Saa_c over all
domains of the image (candidates differ in Saa_c, ε must cover every one);
`B` = this block's Sbb_c; both computed in f64 on the host.

Statistics errors (f32 passes, first-order, worst case):

```
μ   = γ_{n+1} · 255                       // error of an f32 mean of 64 pixels
ΔS  = γ_{n+2} · √(A·B) + n·μ²             // Sab_c: Σ|a'b'| ≤ √(Saa_c·Sbb_c) (Cauchy-Schwarz)
ΔA  = γ_{n+2} · A      + n·μ²             // Saa_c
ΔB  = γ_{n+2} · B      + n·μ²             // Sbb_c
Δδ  = (1 + sMax) · μ + 4u · 510           // δ = s·ā + o − b̄ in f32
```

The n·μ² terms appear because a mean error m shifts Σ(x − x̄ − m)² by n·m²
(the first-order term vanishes since Σx′ = 0).

Evaluation of E at the codes the f32 path chose (|s| ≤ sMax, `|S| ≤ √(A·B)`):

```
ε₀ = SAFETY · [ ΔB + 2·sMax·ΔS + sMax²·ΔA        // propagated statistics error
              + γ₆ · (B + 2·sMax·√(A·B) + sMax²·A + n·δ̂²)   // rounding of the 4-term sum
              + 2·n·δ̂·Δδ ]                       // rounding of δ inside n·δ²
ρ  = SAFETY · γ₆                                  // relative term for clamped o (|δ| > δ̂),
                                                  // where n·δ² ≤ E bounds that term by E itself
ε  = ε₀ + ρ · est₄
```

`SAFETY = 2` is a named constant. For the worst case (A = B ≈ 10⁶) ε₀ is about
35 grey² with these constants; for typical photo blocks with A, B around 10⁵ it
is a few grey². The relative term makes ε monotone in est, so `est_c ≥ est₄`
gives `est_c(1 − ρ) − ε₀ ≥ est₄(1 − ρ) − ε₀`, and the rule
`est₄ − est₁ ≤ 2ε` is sufficient for the argument above.

**Assumption A1 (stated, not proved).** The bound covers the f32 evaluation
error *at the codes the f32 path chose*. It does not cover a **code flip**: when
s* (or o) is within the f32 error of a rounding boundary, the f32 and f64 paths
pick adjacent codes, and the two errors then differ by up to `n·δ̂² ≈ 258` grey²
(the o-rounding residual is not continuous across an s-code change). A bound
that covered flips soundly would make ε about 260 and nearly every textured
block unresolved. We instead assume that a flipped candidate that is also within
2ε of the best does not occur outside the finalists, and make a violation
visible: a flipped finalist is repaired by the exact refit; a flipped
non-finalist would need est within about 260 of the best and then shows up as an
oracle failure or as differing blocks with zero unresolved (R15.8). Task 4
measures the flip rate and magnitude on random and structured pairs and reports
it (a measurement, not a proof). If the measurement or a `/selftest` case
contradicts A1, the fallback is an ambiguity penalty in the kernel (rank
candidates whose s or o is within a margin of a rounding boundary as if lowered
by `n·δ̂²`, so they always become finalists); that is not built unless needed.

**Consequences.**
- R8.2 / Property 12 become the ε statement; the old 1e-6 relative + 1e-3
  absolute claim is withdrawn (it is false, task 4).
- `search.wgsl` loses `redFit`; the record is 32 B per range.
- Exact result: with the refit and the completeness check, a resolved block's
  chosen error equals the CPU's best, so the oracle bound is met with the
  reported difference count expected to be 0, ties aside.
- Cost: 4 exact refits per block (4 096 × 4 × 64 pixel pairs at 512×512) plus
  unresolved scans (each about 4 000 domains × 8 isos × 64 pixels, so it
  matters if more than a few percent of blocks are unresolved; the count is
  reported, and the 512 case records it).
- The `docs/decisions/` entry (task 13) records D3 and D11 together.

## Testing strategy

- **Vitest + fast-check (Node)**: one property per `[P]` criterion on the pure
  modules (list below). Generators stay small (images 16–64 px, blocks 8×8) and
  use `fc.float` with `noNaN`, values in [0, 255]. Device tests use fakes.
- **Example tests (Node)**: `requestGpuDevice` against fakes for each failure
  code; `search.wgsl` comment lint (every `workgroupBarrier()` is preceded by a
  comment naming why; required L3 section markers present, including the top-4
  merge and the "why finalists" comment); per-range record size is 32 B; a
  synthetic 4-or-fewer-candidate list is never unresolved; a flip-rate
  measurement for A1 (reported, not asserted).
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
- Per-block GPU error ≤ CPU best × (1 + 1e-4) (+ the absolute allowance of D6);
  with D11 the exact error is expected to equal the CPU's, and the page counts
  every block where it does not.
- Every returned transform's `sQ`, `oQ`, `collageRms` equal `fit()` on the exact
  moments of its (domain, iso) (R15.1).
- `decode.wgsl` is not touched or created here.

## Open questions

1. **RESOLVED (accepted by the author):** ORACLE_ABS_TOL = 1e-2 grey² (D6) stays
   unchanged; with D11 it is headroom rather than an expected allowance. The
   oracle reported 0 blocks on the allowance. See decision 0004.
2. **RESOLVED (accepted by the author):** centred-moment arithmetic (D3) is kept
   for the kernel's estimate; the final error comes from `fit()` on exact
   moments (D11), so every returned transform matches `fit.ts`. Recorded in
   decision 0004.
3. **RESOLVED:** `/selftest` (rewritten) and `/selftest.html` both work.
4. **OPEN:** unresolved-block rate on flat images. Measured: 0–4 % on real
   photos at 256×256, but 88–100 % on flat, gradient, tiled and near-flat
   images, where the host exact scan is ~1.5–2× the CPU encoder. Needs a design
   change (exact-tie handling or a changed completeness rule). Levers (a)–(c)
   from the earlier text (sharper one-sided rule, K = 8 finalists at workgroup
   128, per-candidate ε) remain untried. State the unresolved fraction beside
   any benchmark.
5. **OPEN:** assumption A1 (code flips) is not proved (D11). No violation was
   observed: 0 flips in 40,000 mirror pairs and 0 differing blocks on the GPU.
6. **OPEN:** no default dispatch cap against the Windows GPU watchdog. Not
   reachable today (limits allow ≤ 512×512; timing-512 device part ~172 ms).
   Decide before raising the size limit.
7. **ε is computed on the host** from f64 `A = Saa_max` and `B = Sbb_c`, not
   returned by the kernel, so the record stays 32 B and the formula lives in one
   tested TypeScript function.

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
and back round-trips, and every index ≥ count is identified as out of range. For
any dispatch plan with several dispatches, the out-of-range test of a workgroup
uses `offset + count` of its own dispatch: the workgroups judged in range over
all dispatches are exactly `0..count−1`, each once.

**Validates: Requirements 3.5, 3.6**

### Property 4: Workgroup memory formula and budget

For any range size in {4, 8, 16} and workgroup size in {64, 128, 256},
`workgroupMemoryBytes = 8·rangeSize²·4 + workgroupSize·TOPK·8` with `TOPK = 4`
and is ≤ 16 384 (equal to 16 384 at range 16, workgroup 256).

**Validates: Requirements 4.1**

### Property 5: Required limits are monotone in image size

For any two image sizes with w₁ ≤ w₂ and h₁ ≤ h₂ and the same params, every
required limit for the first is ≤ the same limit for the second.

*Amended in task 13:* the earlier wording used pixel counts p₁ ≤ p₂, which is
false (16×1000 has 124 domains, 100×100 has 121). Monotonicity holds per
dimension only.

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

### Property 8: Finalist record round-trip

For any valid finalist list of one range block (1 to 4 candidates sorted best
first, each with domain index, iso and f32 error; unused slots hold the
sentinel), `unpackFinalists(packFinalists(l))` equals l, the packed length is 32
bytes, and the (dx, dy) recovered via the domain grid equals the origin of each
index.

**Validates: Requirements 5.2, 5.3, 5.4**

### Property 9: Candidate order is a strict total order with the lower-key tie-break

For any candidates with distinct keys, exactly one of `better(x, y)`, `better(y, x)`
holds; `better` is transitive; and when errors are equal the lower key (lower
domain index, then lower iso) is better.

**Validates: Requirements 9.1**

### Property 10: Reduction shape does not change the result

For any list of candidates with distinct keys and any binary-tree reduction order,
including the GPU halving pattern over a power-of-two workgroup padded with +∞
sentinels, the winner equals the sequential first-strict-minimum scan. The same
holds for the top-4 variant: the halving reduction in which each invocation keeps
a sorted top-4 over its strided share and each step merges two sorted 4-lists
returns exactly the sequential top-4 under `better`.

**Validates: Requirements 9.2, 9.3**

### Property 11: Centred fit equals fit.ts

For any 64-pixel blocks a and b in [0, 255] (including constant a), the f64
centred-moment fit gives the same error as `fit(momentsOf(a, b))` within
1e-9 relative plus 1e-6 absolute, and the same `sQ`, `oQ` or, at a rounding
boundary, an error within that tolerance. A constant a gives s code 16.

**Validates: Requirements 8.1, 8.3**

### Property 12: f32 centred error stays within the derived bound ε

For any blocks a and b in [0, 255] (including constant, near-flat, high-contrast
and clamped-o cases), let E_f32 be the `Math.fround` emulation's error at the
codes it chose and E_f64 the f64 centred error at those same codes. Then
`|E_f32 − E_f64| ≤ ε₀(Saa_c, Sbb_c) + ρ · E_f32`, with ε₀ and ρ as defined in D11.
The property also asserts `ε₀(A, B)` is non-decreasing in A and B (so the image
maximum A is a valid bound for every domain). This replaces the withdrawn
1e-6 relative + 1e-3 absolute claim. Code flips (assumption A1) are excluded
from this property and measured separately.

**Validates: Requirements 8.2**

### Property 13: Oracle verdict is determined by errors and the bound
(the comparison also reports `differingBlocks`, the number of blocks whose f64
errors differ at all, which is 0 when a candidate equals the CPU encoding)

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

### Property 16: Merging sorted top-4 lists gives the top-4 of the union

For any two lists, each sorted under `better`, with at most 4 candidates and
distinct keys across both (padded with sentinels), the merge returns the first 4
elements of the sorted union.

**Validates: Requirements 9.5**

### Property 17: Completeness rule

For any list of candidates with exact errors and f32 estimates, and any ε ≥ 0
such that `|est − exact| ≤ ε` for every candidate (noise injected by the
generator, bounded by ε, including the case ε = 0), if the four best estimates
under `better` satisfy `est₄ − est₁ > 2ε`, then the candidate with the smallest
exact error (ties by lower key) is among those four.

**Validates: Requirements 15.3, 15.6**

### Property 18: Host refit equals the CPU encoder

For any small image (16 to 32 pixels per side, noise, smooth, flat and tiled
kinds) and any range block, the exact scan of `refit.ts` over all (domain, iso)
returns the same `dx`, `dy`, `iso`, `sQ`, `oQ` and `collageRms` as the
corresponding transform of `encodePlane`, and for any single (domain, iso) the
`fit()` error from the host moments equals the CPU's error for that pair
(identical accumulation order, so exact equality).

**Validates: Requirements 15.1, 15.2, 15.4, 15.7, 7.8**

### Example-based and GPU checks (not properties)

`requestGpuDevice` failure codes against fakes (R1.1–R1.3, R1.5–R1.8);
`encodeAuto` fallback and `?forceFallback` (R2); stats passes vs CPU (R6); GPU
oracle cases, exact-tie cases and the differing/unresolved block counts (R7,
R9.4, R15.4, R15.8); timings and environment (R10); `search.wgsl` comment lint
(R12); Playwright driver (R13); the flip-rate measurement for assumption A1 (D11).
