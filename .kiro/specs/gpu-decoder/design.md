# Design: gpu-decoder

Design-First spec (seed: `docs/kiro/spec-seeds.md` §4, milestone M4, revised by
decision 0005). The decode maths and the GPU shape are in the brief; this
document cites them and records only the decisions specific to implementing them.

- Why decoding converges from any start (contraction, Banach): brief §5.1.
- GPU decoder shape (range-map texture, one invocation per output pixel, ping-pong,
  zoom k): brief §6.4. Data model (`Transform`, `Encoding`): §6.2.
- Product need for real-valued, editable s and o (dream slider), warm start,
  zoom: `docs/decisions/0005-living-photo-pivot.md`, `.kiro/steering/product.md`.
- GPU rules (default limits, `decode.wgsl` is author-owned, debug at 64×64,
  one staging buffer per readback): `.kiro/steering/gpu.md`.
- Ownership (`src/core/decoder.ts` body and `decode.wgsl` body are the author's):
  `.kiro/steering/collaboration.md`; exercise L4 in `docs/learning/track.md`.
- Patterns reused from `gpu-encoder`: `device.ts` (`requestGpuDevice`,
  `withErrorScopes`, `gpuLossFailure`, `FallbackCode`), `buffers.ts` (`Limits`,
  `checkLimits`), the `/selftest` page and `CaseResult`.
- CPU specification: `src/core/decoder.ts` (author-owned `decode()`),
  `fit.ts` (`dequantiseS/O`), `isometry.ts` (`forwardMap`, `sourceCoord`),
  `image.ts` (`downsample2x`, `clamp255`).

## Scope

Greyscale (channel 0), any integer zoom k ≥ 1, any start image, any mix of range
block sizes (4, 8, 16, or any size the encoding carries), real-valued s and o in a
host-rewritable buffer, warm start, iteration capture. Out of scope: colour,
adaptive encoding (M5), overlapped grids, the dream mapping itself and the
infinite-zoom viewport (`effects`, M6), product UI (M7).

## Architecture

```mermaid
flowchart LR
  subgraph core [src/core, pure, agent-written, Node-testable]
    RD[realdecode.ts<br/>RealTransform, toRealTransforms,<br/>decodeReal, decodeRealFrom]
    SY[synthetic.ts<br/>seeded mixed-size encodings<br/>test support]
    DEC[decoder.ts decode<br/>AUTHOR-OWNED, the specification]
  end
  subgraph pure [src/gpu, pure host helpers]
    DL[decodelayout.ts<br/>range map, packing, iso coords,<br/>params, limits, capture plan]
  end
  subgraph browser [Browser only]
    GD[decoder.ts<br/>GpuDecoder, decodeGpu, probe]
    SH[shaders/decode.wgsl<br/>AUTHOR-OWNED body]
    DV[device.ts<br/>reused]
    ST[src/app/selftest.ts<br/>decode cases]
  end
  RD -. proven equal on dequantised codes .-> DEC
  DL --> RD
  GD --> DL & DV & SH
  ST --> GD & RD & SY & DEC
  SY --> RD
  PW[Playwright<br/>pnpm test:gpu] --> ST
```

`src/core` never imports `src/gpu` or `src/app`. `decodelayout.ts` imports core
types and `isometry.ts` only. Everything marked pure imports in Node without
WebGPU globals.

## Module map

```
src/core/
  realdecode.ts   RealTransform, toRealTransforms(encoding), enlarge(start, k),
                  decodeRealFrom(canvas, transforms, k, iterations),
                  decodeReal(width, height, transforms, start, k, iterations)   [R1]     pure
  synthetic.ts    syntheticEncoding(width, height, seed, options): Encoding with
                  mixed 4/8/16 blocks tiling the image exactly (test support)   [R2]     pure
src/gpu/
  decodelayout.ts canvasSize, buildRangeMap, validateTransforms, packTransforms,
                  packSO, isoSourceCoord, packDecodeParams, requiredDecodeLimits,
                  planCaptures                                                  [R3-R6]  pure
  shaders/decode.wgsl   bindings + entry point + comment block + EMPTY body      [R7]
                        (AUTHOR-OWNED from the moment it exists)
  decoder.ts      GpuDecoder (create, setTransforms, updateSO, setZoom, reset,
                  step, readback, capture, destroy), decodeGpu (one shot),
                  probeDecodeShader, decodeBindGroupLayoutEntries                [R8-R12]
src/app/
  selftest.ts           decode cases + "waiting for author" reporting             [R9, R10]
  selftest-cases.ts     unchanged generators reused for start images
  selftest.spec.ts      asserts waiting cases switch on once the body exists       [R9]
```

## Pass pipeline (brief §6.4)

```mermaid
sequenceDiagram
  participant H as Host (GpuDecoder)
  participant G as GPU
  H->>G: create: params, rangeMap, transforms, so, imgA (start, zoomed), imgB (sentinel)
  loop each live frame
    H->>G: updateSO(s,o of every transform)   // writeBuffer, no re-encode, no rangeMap rebuild
    H->>G: step(n): n compute passes, A->B, B->A, ... (ping-pong)
    G-->>H: onSubmittedWorkDone (timing) / readback current image (one staging buffer)
  end
  H->>G: capture([0,1,2,4,8]): copy chosen iterates into one staging buffer, one mapAsync
```

One iteration is one compute pass with one dispatch of `ceil(W/8) × ceil(H/8)`
workgroups, where W×H is the canvas (encoding size × k). The next iteration is a
new pass so its reads see the previous pass's writes. `step(n)` records n passes
into one command encoder and one submit.

## Key decisions

### D1. A second, real-valued CPU reference; the author's `decode()` stays the specification

Problem. The dream slider needs real-valued s and o (decision 0005). The author's
`decode()` takes an `Encoding` and always dequantises `sQ`/`oQ`, and its body is
author-owned, so agents may not extend it. But the repository rule is "every
feature exists in `src/core` first; GPU code is tested against it"
(`structure.md`).

Decision (proposed, flagged for the author in Open questions, recorded as
`docs/decisions/0006-real-valued-decode-reference.md`). Add an agent-written
`src/core/realdecode.ts` with `RealTransform` (geometry + real `s`, `o`),
`toRealTransforms(encoding)` (dequantises through `dequantiseS/O`) and
`decodeReal`. It is written **per pixel in the same shape as the shader**
(look up the pixel's transform, map through the isometry, average 2×2 from the
previous image, `s·v + o`, clamp), not per block. Property 1 proves it equals the
author's block-oriented `decode()` **exactly** (maximum absolute difference 0) when s and o are
the dequantised codes, for any zoom, any start, mixed block sizes. Consequences:

- The author's `decode()` remains the specification of quantised decoding; the
  property is the bridge that lets GPU tests use `decodeReal` for inputs
  `decode()` cannot take (real s and o).
- The per-pixel formulation is also a CPU model of the algorithm the author
  writes in `decode.wgsl`, so Property 1 tests the algorithm the shader uses, not
  only a copy of `decode()`.
- Arithmetic is mirrored on purpose: the 2×2 average is rounded with
  `Math.fround` (the author's version stores it in a `Float32Array`), `s·v + o`
  is evaluated in f64, clamped with `clamp255`, and stored in a `Float32Array`.
  That is why exact equality is achievable. If the author later changes those rounding
  points the property reports it as a finding.
- Alternative rejected: ask the author to give `decode()` a real-valued overload.
  It would remove the second reference, but it changes an author-owned file the
  author has finished (L2 done). Left as an open question; the cost of switching later is
  deleting `realdecode.ts` and repointing tests.

`decodeRealFrom(canvas, …)` takes an image already at canvas size (W·k × H·k) so a
warm start can continue from the current image; `decodeReal` enlarges the start
by pixel repeat (`start[⌊y/k⌋][⌊x/k⌋]`, as `decode()` does) and calls it.

### D2. Per-pixel gather with a range map

The author's L2 decoder scatters: for each transform it writes its range block.
The GPU decoder gathers: one invocation per output pixel finds "its" transform.
Finding it by search would need a data structure per block size; a **range map**
(`u32` transform index per canvas pixel, built on the host) makes the lookup one
load, handles mixed block sizes with no shader change (adaptive blocks, M5), and
needs no per-size code. Cost: 4 bytes per canvas pixel, rebuilt on the host when
the zoom or the transform *geometry* changes, **not** when only s and o change
(the slider path). Brief §6.4 calls this the "range-map texture"; a storage
buffer is used instead of a texture (D5).

`buildRangeMap` validates that the transforms tile the canvas exactly (no gap, no
overlap) and throws a `RangeError` naming the first offending pixel; this is also
the check that makes `NEXT` fully written every iteration, as in the author's
decoder doc comment ("every pixel of NEXT is written each iteration").

### D3. Buffer layouts (std430-friendly, 4-byte aligned)

All scalars are 4 bytes; no `vec3`, no padding surprises. Host and shader share
these tables; Properties 7 and 9 round-trip them.

`DecodeParams` (uniform, 16 B):

| word | field | meaning |
|---|---|---|
| 0 | `canvasW` | encoding width × zoom |
| 1 | `canvasH` | encoding height × zoom |
| 2 | `zoom` | integer k ≥ 1 |
| 3 | `transformCount` | number of transforms (for the host/bounds sanity; the shader may ignore it) |

`Transform` (storage, read, 24 B per element, array stride 24; all in
**original-image units**, so a zoom change needs no rewrite of this buffer):

| word | field | notes |
|---|---|---|
| 0 | `rx` | range origin x |
| 1 | `ry` | range origin y |
| 2 | `size` | range edge; domain edge = 2·size; at zoom k both × k |
| 3 | `dx` | domain origin x |
| 4 | `dy` | domain origin y |
| 5 | `iso` | 0–7, numbering of `src/core/isometry.ts` |

`so` (storage, read, `array<vec2<f32>>`, 8 B per element; x = s, y = o): kept apart
from the geometry so the dream slider rewrites **one small contiguous buffer** with
a single `writeBuffer` and never touches the range map or the geometry.

`rangeMap` (storage, read, `array<u32>`, canvas row-major): transform index.
`prev` (storage, read, `array<f32>`) and `next` (storage, read_write,
`array<f32>`), canvas row-major, values in [0, 255].

Bindings (group 0): `0` uniform `DecodeParams`; `1` `rangeMap`; `2` `transforms`;
`3` `so`; `4` `prev`; `5` `next`. Five storage buffers per stage, under the
default `maxStorageBuffersPerShaderStage` of 8.

Worked example (author-facing, goes in the stub comment): transform `t` covers the
canvas rectangle `(t.rx·k, t.ry·k)` with edge `t.size·k`; its domain is the
rectangle at `(t.dx·k, t.dy·k)` with edge `2·t.size·k`.

### D4. Isometry: closed-form source coordinates, not index tables

Two options for "map the pixel through the isometry into the domain":

- **Closed form (chosen).** For local range pixel (x, y) in an n×n block
  (n = size·k) the source pixel in the shrunk domain is one of eight small
  expressions in x, y and n−1 (a `switch` on `iso`). It needs no memory, works for
  every n including every k, and is the same formula `forwardMap` is built from in
  `src/core/isometry.ts` (`sourceCoord`). `decodelayout.ts` exports a tested
  mirror `isoSourceCoord(iso, x, y, n)` and Property 8 proves it equals
  `forwardMap(iso, n)` for every iso and every n. The author writes the 8-way
  `switch` in the shader reading `sourceCoord`; the helper and its test give an
  immediate answer key without being a shader solution.
- **Index tables.** An 8 × n² table per block size and zoom (the way
  `gpu-encoder` uploads `invMaps`). With zoom this means a table per (size, k),
  rebuilt on every zoom change, and a table lookup instead of arithmetic. More
  memory and more host code, and it teaches less (L4 wants the author to meet the
  coordinate maths).

Direction. `forwardMap` gives `out[i] = src[map[i]]`: the *output* pixel reads the
source. That is exactly the gather the shader does, so no inverse is needed here
(the encoder needed inverse maps for a different reason, D2 of gpu-encoder).

### D5. Ping-pong storage buffers, one pass per iteration, explicit bind group layout

- **Buffers, not storage textures.** `r32float` storage textures need a feature or
  read-write restrictions for read-then-write use; plain `array<f32>` buffers are
  available everywhere on the default limits and match the encoder's style. L4
  mentions `textureLoad`/`textureStore` "or storage buffers"; buffers are chosen.
  Display of the result (canvas) is `product-ui`'s concern and can copy or sample
  later.
- **Two bind groups.** A = (`prev` = imgA, `next` = imgB), B = (`prev` = imgB,
  `next` = imgA). `GpuDecoder` tracks which buffer holds the current image
  (`current ∈ {0, 1}`) and flips it per iteration.
- **One compute pass per iteration.** Within a pass, using one buffer as both
  `read` and `read_write` is a usage conflict; across passes the previous pass's
  writes are visible. `gpu-encoder` does the same ("each in its own compute pass").
- **Explicit `GPUBindGroupLayout`, never `layout: "auto"`.** With `"auto"` a
  binding that the entry point does not statically use is dropped from the layout.
  The stub's body is empty, so `createBindGroup` with all six entries would fail
  validation before the author has written a line. The explicit layout makes the
  host identical for the stub and the finished shader. `decodeBindGroupLayoutEntries()`
  is exported and unit-tested against the binding table of D3.

### D6. Workgroup size 8×8

64 invocations, 2D, matching `downsample.wgsl`. There is no workgroup memory and
no barrier in this kernel (each invocation reads its own domain pixels and writes
one output pixel), so size affects only occupancy and memory coalescing: 8×8 gives
row segments of 8 contiguous f32 per quad row, a good fit for a row-major canvas,
and keeps partial-workgroup waste small at the right and bottom edges (the
bounds check, a named L4 concept). 16×16 (256 invocations) is the allowed maximum
and a possible optional L4 experiment; the host passes the workgroup size as one
constant (`DECODE_WG = 8`) used for dispatch counts and for the contract lint.

### D7. Precision and tolerance

GPU arithmetic is f32; the CPU references evaluate `s·v + o` in f64 and store f32.
Per iteration the difference is a few f32 ulps at magnitude ≤ 255 (about 1e-5).
Because every |s| ≤ sMax < 1 and clamping is 1-Lipschitz, differences do not
amplify across iterations (brief §5.1): the accumulated difference stays below
about ulp/(1 − sMax) ≈ 256 ulp ≈ 1e-3 for sMax = 255/256. The seed's bound is
**≤ 1 grey level** (`DECODE_TOL = 1`, a named constant, not loosened to make a
case pass); the page also reports the measured maximum difference so headroom is
visible. Real-valued s, o in the tests keep |s| ≤ sMax.

### D8. Warm start and the slider path

Warm start is "do not reset": `GpuDecoder` owns the current image across calls.

- `updateSO(so: Float32Array)`: `writeBuffer` of 2·count floats. The current image
  is untouched.
- `step(n)`: n iterations from the current image. A slider handler calls
  `updateSO` then `step(m)` with a small m. Why this works: a small change to the
  map moves its fixed point a little, so the current image is already near the
  new one (decision 0005). The contraction bound `‖W^m(x) − x*‖∞ ≤ sMax^m ‖x − x*‖∞`
  is a worst case and is very weak for m = 8 (0.996⁸ ≈ 0.97), so the spec does
  **not** claim a guaranteed accuracy; it records the measured warm-vs-cold error
  (Requirement R11.3) and the CPU semantics (Property 2: iterations compose).
- `reset(start?)` re-uploads the start image (cold start). `setZoom(k)` reallocates
  the canvas-sized buffers, rebuilds the range map and resets the image from
  the stored start. `setTransforms(ts)` rewrites geometry and s/o and rebuilds the
  range map; it is the path for a new encoding at the same canvas size.

### D9. Iteration capture for the "how it works" scrubber

`capture(plan)` takes the iteration numbers to keep, counted from the last reset
(0 = the start image at canvas size). `planCaptures` (pure) sorts and dedupes the
plan and gives each kept iterate its byte offset in **one** staging buffer. The
host records all iterations in one command encoder, with a
`copyBufferToBuffer` from the current image into the staging buffer's slot after
each requested iteration, then one submit and one `mapAsync` (`gpu.md`: one mapped
staging buffer per pass). Result: `Map<number, Plane>`. Iterations are counted as
absolute decode rounds since reset, so a scrubber UI can request `[0, 1, 2, 3, 5, 8]`.
Cost note: the staging buffer is `kept × W × H × 4` bytes; for 512×512 and 8
captures that is 8 MB.

### D10. "Waiting for author" detection from the host, with a sentinel

Until the author writes the body, `decode.wgsl` has an empty entry point, so a
dispatch writes nothing. The host makes that observable without any code in the
shader: at creation `GpuDecoder` fills the `next` buffer with the sentinel `−1`
(`UNWRITTEN = −1`, outside the valid range [0, 255] because every decoded pixel is
clamped). `probeDecodeShader(gpu)` builds a 16×16 flat decoder, runs one step
and reads the current image; it reports `implemented: true` only if **every** pixel
is in [0, 255] (none equals the sentinel, no NaN), otherwise
`{ implemented: false, reason: "decode.wgsl body is empty or incomplete" }`.

Why the host and not the stub: the stub must be empty and is frozen by the hook
the moment it exists, so it cannot carry a sentinel write. A partial body that
leaves some pixels unwritten is also reported as "waiting", which is the useful
behaviour while the author is mid-exercise. The `/selftest` page runs the probe
once; if not implemented every decode case is reported **waiting** (`ok: true`,
`waiting: true`, detail `waiting for author (decode.wgsl body empty)`), so
`pnpm test:gpu` stays green; when the body exists the probe passes and the same
cases run for real and can fail. The page publishes
`env.decodeShader = "implemented" | "waiting-for-author"`, and the Playwright spec
asserts that no case is waiting when the shader is implemented (so the wait state
cannot hide a regression after the body exists). This is the GPU analogue of
`decoderImplemented()` in `decoder.test.ts`.

### D11. Limits and zoom memory

Per canvas of W×H: `rangeMap`, `prev`, `next` are each 4·W·H bytes. 512×512 at
k = 8 is a 4096×4096 canvas: 64 MiB per buffer, within the default
`maxStorageBufferBindingSize` of 128 MiB, 192 MiB total plus a 64 MiB staging
buffer on readback. k = 16 at 512×512 is 256 MiB per buffer and exceeds the
default binding size. `requiredDecodeLimits(canvasW, canvasH, count)` returns the
limits (`maxStorageBuffersPerShaderStage ≥ 5`, `maxStorageBufferBindingSize`,
`maxBufferSize`, `maxComputeWorkgroupsPerDimension ≥ ceil(max(W,H)/8)`,
`maxComputeInvocationsPerWorkgroup ≥ 64`) and `checkLimits` (reused from
`buffers.ts`) turns a shortfall into `limit-insufficient` with the numbers. A zoom
that does not fit is an error the caller can show, not a crash. Decoding only a
viewport of a very deep zoom (needed for "infinite" zoom) is **not** built here:
it needs an origin offset in `DecodeParams` and a smaller canvas, and belongs to
`effects`. The params block has no spare word on purpose (YAGNI); adding one is a
backward-compatible change of the 16-byte block to 32.

### D12. Mixed block sizes need no decoder change; the test input is synthetic

Block size is a per-transform field, so the shader reads `size` from the
transform and nothing assumes 8. The encoders do not yet produce 4 or 16 blocks
(M5), so `src/core/synthetic.ts` builds seeded `Encoding`s whose transforms tile
the image with 16, 8 and 4 blocks (cell-wise quadtree split chosen by a seeded
PRNG), random valid domains (rectangle of edge 2·size inside the image), random
isometry 0–7, random `sQ`, `oQ` codes. These are valid inputs to the author's
`decode()` (it uses `t.size`), to `decodeReal`, to `buildRangeMap` and to the GPU
decoder. They prove "adaptive blocks need no decoder change" before M5 exists.
Image dimensions are multiples of 16.

### D13. Host error handling

Failures reuse `FallbackCode` and `GpuFailure` from `device.ts`: `limit-insufficient`
(D11), `device-lost` (via `gpuLossFailure`), `validation-error` (via
`withErrorScopes` around creation, `step` and readback) and `readback-failed`
(`mapAsync` rejection). Invalid input is a thrown `RangeError`, not a fallback
(as in `encodeGpu`): zoom not an integer ≥ 1, start size ≠ encoding size,
transforms that do not tile the canvas, a domain rectangle outside the image,
`iso` outside 0–7, s or o not finite, `|s| > 1`. `|s| ≤ sMax` is **not** enforced
by the decoder (a caller may want to see a divergent decode); `GpuDecoder` reports
`maxAbsS` so UIs can warn, and the dream mapping (M6) clamps to sMax.

## Testing strategy

- **Vitest + fast-check (Node)** for every pure module and every `[P]` property
  in the list below; generators small (images 16 to 48 px, multiples of 16, zoom
  1 to 4, iterations 0 to 5). Minimum 100 runs each.
- **Example tests (Node)**: `decodeBindGroupLayoutEntries` equals the D3 binding
  table; `GpuDecoder.create` with fake devices for each failure code
  (`limit-insufficient`, `device-lost`); invalid zoom, bad tiling and bad domain
  throw `RangeError`; contract lint of `decode.wgsl` (entry point name, `@compute
  @workgroup_size(8, 8, 1)`, bindings 0 to 5 with the D3 types and access modes);
  while the body is empty, the stub's comment block contains the required L4
  markers (the lint switches off the comment check once the body is non-empty, like
  `decoder.test.ts`); `decode()` stub detection helper for the property skip.
- **GPU oracle (`/selftest`, `pnpm test:gpu`)**: decode cases against `decodeReal`
  (and against the author's `decode()` for quantised inputs when it is
  implemented), tolerance `DECODE_TOL = 1`, seeded images. Cases report waiting
  until the body exists (D10).
- **Static**: `pnpm shaders:check` validates the stub and later the body with naga.
- **Review**: `shader-reviewer` after the author's task.
- Debug order (`gpu.md`): 16×16, 32×32, 64×64 before larger.

## Performance and risk notes

- Work per iteration at 512×512, k = 1: 262 144 invocations, each 4 reads of
  `prev`, 1 of `rangeMap`, 2 of `transforms`, 1 of `so`, 1 write; memory-bound,
  expected well under a millisecond on a laptop GPU. This is an expectation, not a
  measurement; the live-slider task measures and records it with the adapter and
  browser (honesty rules in `product.md`).
- At k = 8 the canvas is 64× larger; 8 iterations are 8 dispatches of 262 144
  workgroups. The watchdog concern of decision 0004 does not apply at these
  sizes; the host splits nothing. Revisit with `effects`.
- Frame time reported by `step` is wall clock around `submit` and
  `onSubmittedWorkDone`; GPU timestamp queries are out of scope.
- Risk: the author's first shader may differ from `decodeReal` by more than
  1 grey level through an off-by-one in the isometry or domain offset. The page
  therefore includes 16×16/32×32 cases at zoom 1 and an identity-only
  case before the mixed ones, so the failing case names the bug class.
- Risk: exact equality in Property 1 depends on the author's rounding points (D1).

## Boundaries and invariants (tested)

- `src/core/decoder.ts` is not modified. `decode.wgsl` is created exactly once by
  this spec with an empty body and never edited afterwards by an agent.
- `src/core/realdecode.ts` equals `decode()` on dequantised codes (Property 1).
- Range map: every canvas pixel maps to exactly one transform whose scaled
  rectangle contains it (Property 6).
- Every GPU decode of the page agrees with the CPU reference within 1 grey level
  once the body exists.
- No colour, no adaptive encoding, no product UI in this spec.

## Open questions (for the author)

1. **Second CPU reference (D1, decision 0006).** Do you accept `realdecode.ts` as
   an agent-written, property-proven twin of your `decode()`? Alternative: you add
   a real-valued overload to `decode()` yourself and `realdecode.ts` is deleted.
2. **Isometry in the shader (D4).** Closed-form `switch` (recommended, matches
   `sourceCoord`) or index tables? The host can supply tables later without changing
   the bindings of D3 if you want to experiment.
3. **Buffers vs storage textures (D5)** and **workgroup 8×8 vs 16×16 (D6)**: both
   are defaults you can change as your L4 experiment; the host reads `DECODE_WG`.
4. **Exact equality in Property 1 (D1).** It relies on `Math.fround` of the 2×2
   average matching your `Float32Array` store. Accept exact equality, or allow
   `REAL_DECODE_TOL` > 0?
5. **Zoom memory (D11).** Full-canvas decode caps zoom at about 8× for a 512×512
   photo on default limits. "Infinite zoom" will need a viewport (origin offset)
   and is left to `effects`. Agree?
6. **Dream mapping location.** The decoder only takes (s, o). The mean-preserving
   mapping λ → (s′, o′) is built in `effects`; the live-slider smoke task uses a
   throwaway version on the dev page. Agree?
7. **Structure steering.** New files (`realdecode.ts`, `synthetic.ts`,
   `decodelayout.ts`) are listed in `docs/architecture.md` at close-out;
   `.kiro/steering/structure.md` is left unchanged unless you ask.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system, essentially a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

All properties run in Node under Vitest with fast-check, minimum 100 runs each.
Tag format: **Feature: gpu-decoder, Property N: <title>**. Criteria that need a real
GPU (R8 lifecycle, R9, R10, R11.2, R12, R13) are `/selftest` cases, not properties.
Properties 1 to 4 are about `src/core/realdecode.ts`; Property 1 needs the author's
`decode()` implemented and is skipped, with a visible status test, while it is a stub
(as in `decoder.test.ts`).

### Property 1: The real-valued decode equals the author's decode on dequantised codes

For any synthetic encoding (mixed block sizes 4, 8, 16), any start Plane of the
encoding's size, any integer zoom 1 to 4 and any iteration count 0 to 5,
`decodeReal(w, h, toRealTransforms(enc), start, zoom, iterations)` equals
`decode(enc, start, zoom, iterations)` with a maximum absolute pixel difference of 0.

**Validates: Requirements 1.4, 1.2, 2.3**

### Property 2: Iterations compose (warm start on the CPU)

For any transforms, canvas, zoom and iteration counts a and b ≥ 0,
`decodeRealFrom(decodeRealFrom(c, ts, k, a), ts, k, b)` equals
`decodeRealFrom(c, ts, k, a + b)` exactly.

**Validates: Requirements 1.5, 11.1**

### Property 3: Output range, zero-iteration identity and the enlarge relation

For any transforms with real s and o (including |s| > sMax) and any canvas in [0, 255],
every output pixel of `decodeRealFrom` lies in [0, 255]; with 0 iterations the
result equals the input canvas; and `decodeReal(…, start, k, n)` equals
`decodeRealFrom(enlarge(start, k), …, k, n)`, where `enlarge(start, k)[y][x] =
start[⌊y/k⌋][⌊x/k⌋]`.

**Validates: Requirements 1.2, 1.3, 1.6**

### Property 4: One real-valued iteration is a contraction

For any transforms with every |s| ≤ sMax < 1 (real values, including values pushed
towards sMax) and any two canvases f and g in [0, 255], one iteration satisfies
`‖W(f) − W(g)‖∞ ≤ sMax · ‖f − g‖∞ + 1e-3` (brief §5.1).

**Validates: Requirements 1.7**

### Property 5: Synthetic encodings are valid, tile the image and are deterministic

For any seed and any width and height that are multiples of 16 (16 to 48), the
transforms of `syntheticEncoding` tile the image exactly (each pixel in exactly one
range block), every size is in {4, 8, 16}, every domain rectangle of edge 2·size
lies inside the image, `iso` is in 0–7, `sQ` and `oQ` are within their code ranges,
repeated calls give identical encodings, and with `forceMixed` and at least 2 × 2
sixteen-pixel cells more than one block size occurs.

**Validates: Requirements 2.1, 2.2**

### Property 6: The range map covers every pixel with a containing transform

For any synthetic encoding and zoom 1 to 4, `buildRangeMap` returns an array of
length W·H whose entries are valid transform indices, and each pixel (x, y) lies in
the scaled range rectangle of the transform it names (`rx·k ≤ x < (rx + size)·k`,
same for y); the scaled rectangles partition the canvas.

**Validates: Requirements 3.2**

### Property 7: Transform and s/o packing round-trips

For any list of valid transforms, `unpackTransforms(packTransforms(ts))` equals the
geometry (`rx, ry, size, dx, dy, iso`), the packed length is 24 bytes per transform,
`unpackSO(packSO(ts))` equals `Math.fround(s)` and `Math.fround(o)` for each
transform at 8 bytes per transform, and for any encoding `soFromCodes(enc)` equals
`packSO(toRealTransforms(enc))`.

**Validates: Requirements 3.4, 3.5, 3.6**

### Property 8: The isometry coordinate helper equals the core index map

For any iso in 0–7, any n from 1 to 64 and every (x, y) in the n×n block,
`isoSourceCoord(iso, x, y, n)` gives (sx, sy) with `sy·n + sx = forwardMap(iso, n)[y·n + x]`.

**Validates: Requirements 4.1, 4.2, 4.3**

### Property 9: Decode params round-trip

For any valid params (canvas width and height ≥ 1, integer zoom ≥ 1, transform count
≥ 1), `unpackDecodeParams(packDecodeParams(p))` equals p and the packed length is a
multiple of 16 bytes.

**Validates: Requirements 5.1, 5.2**

### Property 10: Required decode limits are monotone

For any canvases with w₁ ≤ w₂ and h₁ ≤ h₂ and counts c₁ ≤ c₂, every required limit for
the first is ≤ the same limit for the second.

**Validates: Requirements 5.3, 5.4**

### Property 11: Capture plan is sorted, unique and contiguous

For any list of non-negative integers and any positive `bytesPerImage`, `planCaptures`
returns each distinct requested number exactly once in ascending order, with offsets
`i · bytesPerImage` for the i-th kept iterate, and a total of `kept · bytesPerImage` bytes.

**Validates: Requirements 6.1, 6.2**

### Example-based and GPU checks (not properties)

Error cases (R1.8, R3.3, R8.8: RangeErrors); layout entries equal the D3 table
(R8.2); fake-device failure codes (R5.5, R8.7); `updateSO` writes only `so` (R3.7);
Node import smoke (R8.9, R14.5); `decode.wgsl` contract lint and stub comment lint
(R7.1, R7.2, R7.4); naga (R7.3); GPU vs CPU cases, waiting detection, warm start,
capture and the live-slider smoke check (R9 to R13).
