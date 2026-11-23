# Requirements: gpu-decoder

Seed: `docs/kiro/spec-seeds.md` §4. Milestone M4. Brief:
`docs/briefs/fractal-webgpu.md` (cited as §n; GPU decoder §6.4, convergence §5.1).
Product direction: `docs/decisions/0005-living-photo-pivot.md`. GPU rules:
`.kiro/steering/gpu.md`. Ownership: `.kiro/steering/collaboration.md`, learning
exercise L4 in `docs/learning/track.md`. Depends on `core-codec` (the author's
`decode()` is the specification) and `gpu-encoder` (device, limits, `/selftest`).

## Introduction

Decode on the GPU: one invocation per output pixel per iteration, at any integer
zoom k ≥ 1, from any start image, for any mix of range block sizes, with real-valued
s and o read from a buffer the host can rewrite (so the dream slider re-decodes
without re-encoding), warm start (continue from the current image), and capture of
chosen iterates for the "how it works" scrubber.

"Correct" means: for the same transforms, start image, zoom and iteration count,
the GPU image differs from the CPU reference by at most 1 grey level at every pixel
(seed §4). The CPU reference for quantised codes is the author's `decode()`. Because
`decode()` takes only quantised codes and its body is author-owned, an
agent-written real-valued reference `decodeReal` is added and proven equal to
`decode()` when s and o are the dequantised codes (design D1, flagged for the
author). The GPU is then compared with `decodeReal`.

Ownership shapes the work. `src/gpu/shaders/decode.wgsl` is author-owned
(exercise L4): this spec creates it once with bindings, the entry-point signature,
a comment block and an **empty body**, and builds everything around it. Until the
author writes the body, the GPU decode cases are reported as "waiting for author"
and do not fail `pnpm test:gpu`; they switch on automatically once the body
exists (design D10). `src/core/decoder.ts` is not touched.

Requirements marked **[P]** are required fast-check property tests that run in Node
(`pnpm test`). Requirements verified on the `/selftest` page are driven by
Playwright (`pnpm test:gpu`) and are not run by `pnpm test`. Requirements that
only the author's shader can satisfy are marked **[AUTHOR]**.

## Glossary

- **Real_Decoder**: `src/core/realdecode.ts` (`RealTransform`, `toRealTransforms`,
  `enlarge`, `decodeRealFrom`, `decodeReal`).
- **Author_Decoder**: `decode()` in `src/core/decoder.ts` (author-owned).
- **Synthetic_Encoder**: `src/core/synthetic.ts` (`syntheticEncoding`), seeded
  encodings with mixed block sizes, test support.
- **Decode_Layout**: `src/gpu/decodelayout.ts`, pure host helpers (range map,
  packing, isometry coordinates, params, limits, capture plan).
- **GPU_Decoder**: `src/gpu/decoder.ts` (`GpuDecoder`, `decodeGpu`,
  `probeDecodeShader`, `decodeBindGroupLayoutEntries`).
- **Decode_Shader**: `src/gpu/shaders/decode.wgsl` (author-owned body).
- **Selftest_Page**: `src/app/selftest.html` and `selftest.ts`, served at `/selftest`.
- **RealTransform**: a range block's geometry (`rx`, `ry`, `size`, `dx`, `dy`, `iso`)
  with real-valued `s` and `o`.
- **Canvas**: the decoded image, (encoding width × k) by (encoding height × k).
- **Range_Map**: a `u32` per canvas pixel holding the index of the transform whose
  range block covers that pixel at zoom k.
- **Iterate**: the image after j decode iterations counted from the last reset;
  iterate 0 is the start image at canvas size.
- **Warm_Start**: continuing iterations from the current image after a parameter
  change instead of resetting to the start image.
- **DECODE_TOL**: `1` grey level, the GPU-vs-CPU bound (named constant).
- **Unwritten_Sentinel**: the value `−1` the host pre-fills into the `next` buffer
  so an empty or partial shader body is detectable (design D10).
- **Waiting_Case**: a Selftest_Page case reported `ok` with `waiting` set because
  the Decode_Shader body is not implemented yet.
- **Fallback_Code**: as defined in `src/gpu/device.ts`.

## Requirements

### R1 — Real-valued CPU reference (src/core)

**User story:** As the author, I want a real-valued CPU decode proven equal to my
decoder, so that the GPU can be tested for inputs my decoder cannot take, and my
`decode()` stays the specification.

#### Acceptance criteria
1. THE Real_Decoder SHALL provide `toRealTransforms(encoding, channel = 0)` that
   returns one RealTransform per transform with `s = dequantiseS(sQ, quant)` and
   `o = dequantiseO(oQ, quant)` from `src/core/fit.ts`, preserving transform order.
2. THE Real_Decoder SHALL provide `decodeReal(width, height, transforms, start,
   zoom, iterations)` returning a Plane of size (width·zoom) × (height·zoom), where
   each iteration reads the previous image and writes every canvas pixel by looking
   up the pixel's transform, mapping the pixel through the isometry into the
   shrunk domain, averaging the 2×2 source pixels of the previous image (rounded to
   f32), computing `s·v + o` in f64 and clamping to [0, 255].
3. THE Real_Decoder SHALL provide `decodeRealFrom(canvas, transforms, zoom,
   iterations)` that continues from a Plane already at canvas size, and
   `decodeReal` SHALL equal `decodeRealFrom(enlarge(start, zoom), …)` where
   `enlarge` repeats each start pixel k × k times.
4. **[P]** FOR ANY synthetic encoding (mixed block sizes), any start Plane of the
   encoding's size, any integer zoom 1 to 4 and any iteration count 0 to 5,
   `decodeReal` on `toRealTransforms(encoding)` SHALL equal the Author_Decoder's
   `decode(encoding, start, zoom, iterations)` with a maximum absolute difference
   of 0. (This is the seed's [P] item. It runs once the Author_Decoder is
   implemented and is skipped, with a visible status test, while it is a stub.)
5. **[P]** FOR ANY transforms, canvas, zoom and iteration counts a and b,
   `decodeRealFrom(decodeRealFrom(c, ts, k, a), ts, k, b)` SHALL equal
   `decodeRealFrom(c, ts, k, a + b)` with a maximum absolute difference of 0
   (the CPU semantics of Warm_Start).
6. **[P]** FOR ANY transforms with real s and o, any canvas and any iteration count,
   every output pixel SHALL lie in [0, 255]; WHEN iterations is 0 THE Real_Decoder
   SHALL return `enlarge(start, zoom)` unchanged.
7. **[P]** FOR ANY transforms with |s| ≤ sMax < 1 and any two canvases f and g,
   one iteration SHALL satisfy `‖W(f) − W(g)‖∞ ≤ sMax · ‖f − g‖∞ + 1e-3` (brief §5.1),
   also when s values are real-valued and pushed towards sMax (the dream case).
8. IF zoom is not an integer ≥ 1, iterations is not a non-negative integer, the
   start size differs from (width, height), transforms do not tile the canvas, a
   domain rectangle leaves the image, `iso` is outside 0–7, or s or o is not finite,
   THEN THE Real_Decoder SHALL throw a RangeError whose message names the problem.

### R2 — Mixed block sizes and synthetic test input

**User story:** As the author, I want mixed-size encodings available before the
adaptive encoder exists, so that "adaptive blocks need no decoder change" is tested now.

#### Acceptance criteria
1. THE Synthetic_Encoder SHALL provide `syntheticEncoding(width, height, seed,
   options?)` returning an Encoding whose channel-0 transforms use sizes from
   {4, 8, 16}, every domain rectangle (edge 2·size) lying inside the image,
   `iso` in 0–7, `sQ` in [0, 2^sBits − 1] and `oQ` in [0, 2^oBits − 1].
2. **[P]** FOR ANY seed and any size that is a multiple of 16 (16 to 48), the
   Synthetic_Encoder's transforms SHALL tile the image exactly (every pixel in
   exactly one range block), SHALL be identical on repeated calls with the same
   arguments, and SHALL contain more than one distinct block size when the image
   has at least 2 × 2 sixteen-pixel cells and the option `forceMixed` is set.
3. THE Real_Decoder, THE Range_Map builder and THE GPU_Decoder SHALL accept
   transforms of different sizes in one encoding with no per-size configuration.

### R3 — Range map and transform packing (pure host helpers)

**User story:** As the author, I want the host/shader data layout proven, so that a
packing mistake cannot corrupt a decode silently.

#### Acceptance criteria
1. THE Decode_Layout SHALL provide `canvasSize(width, height, zoom)` returning
   (width·zoom, height·zoom) and SHALL throw a RangeError for a zoom that is not an
   integer ≥ 1.
2. **[P]** FOR ANY synthetic encoding and zoom 1 to 4, `buildRangeMap` SHALL return
   a `Uint32Array` of length W·H in which every entry is a valid transform index and
   the pixel lies inside that transform's range rectangle scaled by the zoom
   (`rx·k ≤ x < (rx + size)·k`, same for y), covering every canvas pixel exactly once.
3. IF transforms leave a canvas pixel uncovered or cover one twice, THEN
   `buildRangeMap` SHALL throw a RangeError naming the first offending pixel.
4. THE Decode_Layout SHALL provide `packTransforms` / `unpackTransforms` using 6
   `u32` words per transform in the order `rx, ry, size, dx, dy, iso` in original
   image units, and `packSO` / `unpackSO` using 2 `f32` words per transform in the
   order `s, o`.
5. **[P]** FOR ANY list of valid transforms, `unpackTransforms(packTransforms(ts))`
   SHALL equal the geometry of ts, the packed byte length SHALL be 24 per
   transform, `unpackSO(packSO(ts))` SHALL equal `Math.fround(s)` and `Math.fround(o)`
   for each transform, and the packed `so` byte length SHALL be 8 per transform.
6. THE Decode_Layout SHALL provide `soFromCodes(encoding)` whose result equals
   `packSO(toRealTransforms(encoding))`.
7. WHEN only s and o change, THE GPU_Decoder SHALL rewrite only the `so` buffer
   and SHALL NOT rebuild the Range_Map or rewrite the geometry buffer.

### R4 — Isometry coordinates

**User story:** As the author writing the shader, I want the isometry coordinate
formulas available and proven on the host, so that I can check my shader's maths
against a tested mirror.

#### Acceptance criteria
1. THE Decode_Layout SHALL provide `isoSourceCoord(iso, x, y, n)` returning the
   source coordinate (sx, sy) in the n×n shrunk domain read by output pixel (x, y)
   of an n×n range block.
2. **[P]** FOR ANY iso 0–7, any n from 1 to 64 and every (x, y) in the block,
   `sy·n + sx` SHALL equal `forwardMap(iso, n)[y·n + x]` from `src/core/isometry.ts`.
3. THE Decode_Layout SHALL compute the source index with the n of the zoomed block
   (n = size·zoom), so the same formulas serve every size and zoom.

### R5 — Params and limits

**User story:** As a user of the app, I want a clear message when a zoom does not
fit on my GPU.

#### Acceptance criteria
1. THE Decode_Layout SHALL provide `packDecodeParams` / `unpackDecodeParams` for a
   16-byte uniform with words `canvasW, canvasH, zoom, transformCount`.
2. **[P]** FOR ANY valid params, `unpackDecodeParams(packDecodeParams(p))` SHALL
   equal p and the packed length SHALL be a multiple of 16 bytes.
3. THE Decode_Layout SHALL provide `requiredDecodeLimits(canvasW, canvasH, count)`
   covering `maxStorageBuffersPerShaderStage ≥ 5`, `maxStorageBufferBindingSize`,
   `maxBufferSize` (each ≥ the largest buffer), `maxComputeInvocationsPerWorkgroup ≥ 64`
   and `maxComputeWorkgroupsPerDimension ≥ ceil(max(W, H) / 8)`.
4. **[P]** FOR ANY two canvases with w₁ ≤ w₂ and h₁ ≤ h₂ and counts c₁ ≤ c₂, every
   required limit for the first SHALL be ≤ the corresponding limit for the second.
5. IF `checkLimits` reports a shortfall for the requested canvas, THEN THE
   GPU_Decoder SHALL return a failure with code `limit-insufficient` whose message
   names each limit with its required and actual value, and SHALL NOT allocate canvas buffers.

### R6 — Iteration capture plan (pure)

**User story:** As the author of the "how it works" view, I want selected iterates
returned from one readback.

#### Acceptance criteria
1. THE Decode_Layout SHALL provide `planCaptures(iterations, bytesPerImage)` that
   sorts and de-duplicates the requested iterate numbers, rejects negative or
   non-integer entries with a RangeError, and returns for each kept iterate its
   byte offset in one staging buffer.
2. **[P]** FOR ANY list of non-negative integers, the plan SHALL contain each
   requested number exactly once in ascending order, offsets SHALL be
   `index · bytesPerImage` (disjoint, contiguous, covering `kept · bytesPerImage`
   bytes) and the total SHALL equal `kept · bytesPerImage`.

### R7 — decode.wgsl stub (created once; body is author-owned)

**User story:** As the author, I want the bindings, the entry point and a clear
description of the exercise in place, so that I only write the body.

#### Acceptance criteria
1. THE Decode_Shader SHALL be created exactly once by this spec with: the
   `DecodeParams` uniform at binding 0; read-only storage bindings 1 (`rangeMap`,
   `array<u32>`), 2 (`transforms`, array of a 6-`u32` struct), 3 (`so`,
   `array<vec2<f32>>`), 4 (`prev`, `array<f32>`); read-write storage binding 5
   (`next`, `array<f32>`); an entry point `decode_step` with
   `@compute @workgroup_size(8, 8, 1)` and `@builtin(global_invocation_id)`; and an
   empty function body.
2. THE Decode_Shader SHALL contain a comment block that states what each binding is
   (type, units, who writes it, who reads it, byte layout), what one invocation
   does, the steps the author implements in order (find the transform through the
   range map, map the pixel through the isometry into the domain, average the 2×2
   source pixels from `prev`, multiply by s and add o, clamp to [0, 255], store in
   `next`), the units rule (geometry in original-image units, scale by zoom), and
   the concepts of learning exercise L4 (`@builtin(global_invocation_id)`, bounds
   check for partial workgroups, storage buffers, ping-pong bind groups). THE
   comment block SHALL NOT contain the body, a line-by-line solution or the
   8-way isometry formulas.
3. WHEN `pnpm shaders:check` runs with naga installed, THE check SHALL validate
   `decode.wgsl` together with the other shaders and exit 0 only if all are valid
   (the empty stub validates).
4. THE project SHALL provide a Vitest contract lint that reads `decode.wgsl` and
   fails when the entry-point name, the `@workgroup_size(8, 8, 1)` attribute, or any
   binding index, type or access mode differs from the table in design D3. WHILE the
   body is empty, THE lint SHALL also check that the comment block contains the
   markers of R7.2; once the body is non-empty the comment check SHALL be skipped.
5. THE agent SHALL NOT edit `decode.wgsl` after creating it; a later fix needs the
   author (the `guard-author-owned` hook blocks it).

### R8 — GPU decoder host (src/gpu/decoder.ts)

**User story:** As a developer of the live viewer, I want a decoder object that keeps
its GPU resources between frames, so that sliders and zoom do not re-create buffers.

#### Acceptance criteria
1. THE GPU_Decoder SHALL provide `createGpuDecoder(gpu, { width, height, transforms,
   zoom, start })` returning `{ ok: true, decoder }` or a `GpuFailure`, creating the
   uniform, `rangeMap`, `transforms`, `so`, and two canvas-sized image buffers,
   uploading the start image enlarged by pixel repeat into the first image buffer,
   and filling the second with the Unwritten_Sentinel.
2. THE GPU_Decoder SHALL create the bind group layout explicitly from
   `decodeBindGroupLayoutEntries()` (not `layout: "auto"`) so that creation
   succeeds while the Decode_Shader body is empty, and SHALL expose that function
   so a Node test can compare it with the binding table of design D3.
3. THE GPU_Decoder SHALL create two bind groups that swap `prev` and `next`, and
   `step(n)` SHALL record n iterations, one compute pass per iteration, alternating
   the bind groups, in one command encoder and one submit, dispatching
   `ceil(W/8) × ceil(H/8)` workgroups per iteration.
4. THE GPU_Decoder SHALL track which image buffer holds the current image, and
   `readback()` SHALL return the current image as a Plane through one staging
   buffer and one `mapAsync`.
5. THE GPU_Decoder SHALL provide `updateSO(so)` (R3.7), `setTransforms(transforms)`
   (new geometry and s/o at the same canvas size; rebuilds the Range_Map),
   `setZoom(k)` (reallocates canvas-sized buffers, rebuilds the Range_Map, resets
   the current image from the stored start), `reset(start?)` (cold start) and
   `destroy()` (releases every buffer).
6. THE GPU_Decoder SHALL provide a one-shot `decodeGpu(gpu, encoding, start, zoom,
   iterations, options?)` that uses the quantised codes of `encoding` through
   `toRealTransforms` and returns the decoded Plane (and captured iterates when requested).
7. WHEN a validation or out-of-memory error scope reports an error during creation,
   `step` or readback, THE GPU_Decoder SHALL return a failure with code
   `validation-error` and the message; WHEN the device was lost, every later call
   SHALL return `device-lost` with the recorded reason; IF `mapAsync` rejects, THEN
   THE GPU_Decoder SHALL return `readback-failed` with the rejection message.
8. IF zoom is not an integer ≥ 1, the start size differs from the encoding size,
   transforms do not tile the canvas (R3.3), a domain rectangle leaves the image,
   or an `so` array has the wrong length, THEN THE GPU_Decoder SHALL throw a
   RangeError (invalid input is not a fallback, as in `encodeGpu`).
9. THE GPU_Decoder SHALL import in Node without touching `navigator` or WebGPU globals
   at module load (types only), so its pure exports and fake-device tests run under Vitest.

### R9 — Waiting-for-author detection and Playwright behaviour

**User story:** As the author, I want `pnpm test:gpu` to stay green until I write
the shader, and to start checking my shader the moment it exists.

#### Acceptance criteria
1. THE GPU_Decoder SHALL provide `probeDecodeShader(gpu)` that decodes a 16×16 flat
   image for one iteration and returns `{ implemented: true }` only if every pixel of
   the result is finite and in [0, 255], otherwise `{ implemented: false, reason }`
   with the reason `decode.wgsl body is empty or incomplete`.
2. WHILE `probeDecodeShader` reports `implemented: false`, THE Selftest_Page SHALL
   report every GPU decode case as a Waiting_Case: `ok: true`, `waiting: true`, and
   the detail `waiting for author (decode.wgsl body empty)`, and SHALL NOT run the case.
3. WHILE `probeDecodeShader` reports `implemented: true`, THE Selftest_Page SHALL run
   every GPU decode case for real; a failing case SHALL report `ok: false`.
4. THE Selftest_Page SHALL publish `env.decodeShader` as `"implemented"` or
   `"waiting-for-author"` and SHALL show the status in the page.
5. THE Playwright spec SHALL pass when the status is `waiting-for-author` and all
   non-decode cases are ok, SHALL print the waiting cases, and SHALL fail if any case
   is waiting while `env.decodeShader` is `"implemented"`.
6. THE CPU-only decode cases of the page (the `decodeReal` vs Author_Decoder
   cross-check, when the Author_Decoder is implemented) SHALL always run.

### R10 — GPU vs CPU decode cases (the oracle)

**User story:** As the author, I want to see my shader pass against the CPU, so I
know it is right at every zoom and block size.

#### Acceptance criteria
1. FOR EACH case, THE Selftest_Page SHALL decode on the GPU and with the Real_Decoder
   (same transforms, start, zoom, iterations) and require the maximum absolute
   pixel difference ≤ `DECODE_TOL = 1` grey level, a named constant that SHALL NOT
   be loosened to make a case pass.
2. THE Selftest_Page SHALL report per case the maximum and mean absolute difference,
   canvas size, zoom, iterations, block sizes present, and GPU time.
3. THE case list SHALL cover: a fixed-8×8 encoding of a seeded image at zoom 1, 2 and 4
   (32×32); a synthetic mixed-size (4/8/16) encoding at zoom 1, 2 and 4 (64×64);
   a non-square image (48×32) at zoom 2; start images mid-grey, black, white and
   noise; and a 16×16 case at zoom 1 first (debug order of `gpu.md`).
4. THE case list SHALL include a real-valued s and o case ("dream-like"): every |s|
   pushed towards sMax and o adjusted, with values that no quantised code
   represents, compared against the Real_Decoder.
5. WHEN the Author_Decoder is implemented, THE Selftest_Page SHALL for the
   quantised cases also compare the Real_Decoder with `decode()` (≤ DECODE_TOL,
   expected 0) so that a disagreement between the references is visible next to a
   GPU failure.
6. THE Selftest_Page SHALL show the adapter summary and `navigator.userAgent` with
   the decode timings (product honesty rule), and SHALL NOT sum GPU and CPU times.
7. **[AUTHOR]** THE Decode_Shader body SHALL make every case of R10.3 and R10.4
   pass.

### R11 — Warm start

**User story:** As a user moving a slider, I want the picture to follow the change
in a few rounds instead of restarting.

#### Acceptance criteria
1. THE GPU_Decoder SHALL continue from the current image on `step(n)` after
   `updateSO` or `setTransforms` (no reset), so a slider handler is `updateSO` then
   `step(m)`.
2. THE Selftest_Page SHALL include a warm-start case: decode N iterations with
   parameters A, `updateSO` to parameters B, `step(m)`, and compare with the
   Real_Decoder performing the same sequence (`decodeRealFrom` N then m) within
   DECODE_TOL.
3. THE warm-start case SHALL also report, as measurements and not as pass/fail
   conditions, the maximum difference between the warm result after m rounds and the
   cold decode of B after many rounds, and the same for a cold decode of B after m
   rounds, so that the benefit of warm start is stated with numbers.
4. THE spec SHALL NOT claim a guaranteed accuracy for warm start; the contraction
   bound `sMax^m` is a worst case (design D8).

### R12 — Iteration capture

**User story:** As the author of the "how it works" drawer, I want chosen iterates
from the GPU decode.

#### Acceptance criteria
1. THE GPU_Decoder SHALL provide `capture(plan)` that returns a map from each
   requested iterate number (counted from the last reset, 0 allowed) to a Plane,
   using one staging buffer, one command encoder and one `mapAsync`, with copies
   recorded after the requested iterations (R6).
2. THE Selftest_Page SHALL include a capture case requesting iterates 0, 1, 2, 4 and
   8 and compare each with the Real_Decoder's iterate of the same number within DECODE_TOL.
3. WHEN iterate 0 is requested, THE GPU_Decoder SHALL return the start image
   enlarged to canvas size (exact, no shader involved), so this part of the case
   passes even while the Decode_Shader body is empty.

### R13 — Timing and live-slider smoke check

**User story:** As the author, I want honest numbers for the video and README.

#### Acceptance criteria
1. THE GPU_Decoder SHALL report, per `step(n)`, the wall-clock milliseconds from
   submit to `queue.onSubmittedWorkDone`, as a number separate from readback time.
2. WHEN the author's shader exists, THE live-slider smoke check SHALL run a dev page
   (`/selftest?live=<photo>`; not part of `pnpm test:gpu`) that decodes a 512×512
   greyscale photo with a λ slider (a throwaway mean-preserving dream mapping,
   replaced by `effects`), calling `updateSO` and `step(m)` per input event, and
   SHALL record median and worst frame time over a scripted slider sweep, with the
   adapter, browser, image, zoom, m, and the unresolved/waiting status.
3. THE smoke check SHALL state whether the median update meets 30 updates per second
   (a hypothesis, not a gate); a miss SHALL be recorded in `docs/current-state.md`,
   not hidden.
4. THE smoke check SHALL be keyboard-operable (the slider is a native range input
   with a visible label), as required by the product quality bar.

### R14 — Scope, ownership and boundaries

**User story:** As the maintainer, I want the spec's edges explicit.

#### Acceptance criteria
1. THE spec SHALL NOT modify `src/core/decoder.ts`; WHEN a change there looks
   necessary, THE task SHALL stop and report it.
2. THE spec SHALL create `src/gpu/shaders/decode.wgsl` once, with an empty body, and
   SHALL NOT edit it afterwards. THE author's task SHALL be the only task that
   changes its body.
3. THE spec SHALL add to `src/core` only `realdecode.ts` and `synthetic.ts` (and
   their tests), and `src/core` SHALL NOT import from `src/gpu` or `src/app`.
4. THE spec SHALL support greyscale decode (channel 0) only; colour, adaptive
   encoding, overlapped grids, the dream mapping, a zoom viewport and product UI
   SHALL be out of scope.
5. THE pure modules SHALL be importable in Node without WebGPU globals.
6. WHEN the stub, host code and selftest cases are done, THE close-out of the pre-author
   tasks SHALL update `docs/learning/track.md` L4 from "blocked on `gpu-decoder`" to
   "unblocked" and `docs/current-state.md` with the next step "author writes
   `decode.wgsl`".

## Out of scope

Colour (YCbCr planes), the quadtree and the adaptive GPU search (M5), overlapped
grids, the dream mapping and slider UI (`effects`, M6), a zoom viewport / infinite
zoom (`effects`), rendering to a canvas element and product UI (M7), GPU timestamp
queries, the optional L4 experiment on workgroup size.
