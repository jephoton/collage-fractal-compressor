# Tasks: gpu-decoder

Design-First. Each task maps to requirements in `requirements.md`. Property
tests marked **[P]** are required, run in Node, and ship in the same task as the
code they cover. Do not modify `src/core/decoder.ts`. `src/gpu/shaders/decode.wgsl`
is created **once** in task 3 and never edited by an agent afterwards (the
`guard-author-owned` hook blocks it; do not work around a block).

Ownership: tasks 1 to 6 are agent tasks and come **before** the author task.
Task 7 is the **[AUTHOR]** task (learning exercise L4): when running all tasks of
this spec, skip it and list it as "waiting for author". Tasks 8 to 10 need the
author's shader and stay blocked until task 7 is done.

Prerequisites: `naga` on PATH, Google Chrome installed, `gpu-encoder` done. Tasks
that need a browser (5, 8, 9) need a desktop session with a GPU; the dev server
(`pnpm dev`) is started by the user, not by the agent.

Ordering: everything the author needs exists before task 7: the CPU reference and
its property (1), the pure host helpers (2), the shader stub with its comment
block (3), the host decoder (4), the self-test cases with waiting-for-author
detection (5), and the docs that unblock L4 (6).

## Before the author task (agent)

- [~] 1. Real-valued CPU reference and synthetic encodings (`src/core/realdecode.ts`, `src/core/synthetic.ts`)
  - `realdecode.ts`: `RealTransform` (`rx, ry, size, dx, dy, iso, s, o`),
    `toRealTransforms(encoding, channel = 0)` via `dequantiseS/O`, `enlarge(start, k)`
    (pixel repeat), `decodeRealFrom(canvas, transforms, k, iterations)` and
    `decodeReal(width, height, transforms, start, k, iterations)` written **per
    pixel** (build a transform-index lookup, map through the isometry with
    `forwardMap` indices, 2×2 average of the previous image rounded with
    `Math.fround`, `s·v + o` in f64, `clamp255`, store in a `Float32Array`). Throw
    RangeErrors for the cases of R1.8. Do not import or copy the body of
    `decoder.ts`; use only `fit.ts`, `isometry.ts`, `image.ts`.
  - `synthetic.ts`: `syntheticEncoding(width, height, seed, { forceMixed? })`:
    seeded (reuse the mulberry32 idea locally; `src/core` must not import from
    `src/app`), 16-pixel cells split into one 16 block, four 8 blocks, or eight
    8/4 blocks, random valid domains, iso, `sQ`, `oQ`. Header comment: test support
    for mixed block sizes before the adaptive encoder (M5).
  - **Decision record:** write `docs/decisions/0006-real-valued-decode-reference.md`
    (status Proposed): the second reference, why the author's `decode()` stays the
    specification, the alternative (author adds a real-valued overload), consequence
    for ownership. Flag it for the author in the final report.
  - **[P]** Property 1: `decodeReal` equals `decode()` on dequantised codes,
    exact (maximum absolute difference 0), synthetic mixed encodings, zoom 1 to 4,
    iterations 0 to 5, random starts. Guard like `decoder.test.ts`
    (`decoderImplemented()` detection; skipped with a visible status test if the
    stub throws).
  - **[P]** Property 2: iterations compose.
  - **[P]** Property 3: output range, zero-iteration identity, `decodeReal` equals
    `decodeRealFrom(enlarge(…))`.
  - **[P]** Property 4: real-valued contraction with s pushed towards sMax.
  - **[P]** Property 5: synthetic encodings valid, tiling, deterministic, mixed.
  - Unit tests: `toRealTransforms` values and order; every RangeError case of R1.8.
  - If Property 1 fails, stop and report the rounding point that differs (design
    D1); do not weaken the property and do not touch `decoder.ts`.
  - _Requirements: R1.1–R1.8, R2.1–R2.3, R14.1, R14.3_

- [ ] 2. Pure host helpers (`src/gpu/decodelayout.ts`)
  - `DECODE_WG = 8`, `DECODE_TOL = 1`, `UNWRITTEN = -1`, `canvasSize`,
    `validateTransforms(width, height, transforms)` (domain rectangle inside the
    image, iso 0–7, finite s and o, `|s| ≤ 1`), `buildRangeMap(width, height,
    transforms, k)` (throws on gaps or overlaps, naming the first pixel),
    `packTransforms` / `unpackTransforms` (6 u32 per transform, 24 B),
    `packSO` / `unpackSO` (2 f32 per transform, 8 B), `soFromCodes(encoding)`,
    `isoSourceCoord(iso, x, y, n)` (mirror of `sourceCoord` in `isometry.ts`; it is
    private there, so re-derive it and test it, do not edit core),
    `packDecodeParams` / `unpackDecodeParams` (16 B), `requiredDecodeLimits`,
    `planCaptures`. Pure; no WebGPU globals; imports `src/core` only.
  - **[P]** Property 6: range map covers every pixel with a containing transform.
  - **[P]** Property 7: transform and s/o packing round-trip, `soFromCodes`.
  - **[P]** Property 8: `isoSourceCoord` equals `forwardMap` for all iso, n ≤ 64.
  - **[P]** Property 9: decode params round-trip.
  - **[P]** Property 10: required limits monotone.
  - **[P]** Property 11: capture plan.
  - Unit tests: `canvasSize` and invalid zoom; range map rejects a gap and an
    overlap (mutate a synthetic encoding); `validateTransforms` rejects a domain
    outside the image; limits for 512×512 at zoom 8 stay under the default 128 MiB
    binding size and zoom 16 does not.
  - _Requirements: R3.1–R3.6, R4.1–R4.3, R5.1–R5.4, R6.1–R6.2, R14.5_

- [ ] 3. `decode.wgsl` stub: bindings, entry point, comment block, empty body (CREATE ONCE)
  - **This file is frozen the moment it exists** (author-owned; the hook blocks
    later agent edits). Draft the whole file, re-read it against R7.1 and R7.2 and
    design D3, then write it in a single `fs_write`. If something is wrong after
    creation, report it and wait for the author (or the author's
    `.kiro/allow-author-edits` escape hatch); do not work around the hook.
  - Contents: `DecodeParams` struct and uniform at binding 0 (`canvasW, canvasH,
    zoom, transformCount`); `Transform` struct (`rx, ry, size, dx, dy, iso`, all
    `u32`); `@group(0)` bindings 1 `rangeMap` (`array<u32>`, read), 2 `transforms`
    (`array<Transform>`, read), 3 `so` (`array<vec2<f32>>`, read, x = s, y = o),
    4 `prev` (`array<f32>`, read), 5 `next` (`array<f32>`, read_write); entry point
    `@compute @workgroup_size(8, 8, 1) fn decode_step(@builtin(global_invocation_id)
    gid: vec3<u32>)` with an **empty body**.
  - Comment block, at the level of the L4 exercise text and in the style of
    `downsample.wgsl`: what each binding is (type, units, byte layout, who writes
    it, who reads it); one invocation = one output pixel of one iteration;
    geometry is in original-image units, multiply by `zoom` (range block edge at
    zoom k is `size·zoom`, domain edge is `2·size·zoom`); the ordered steps (find
    the transform through the range map → map the pixel through the isometry into
    the domain → average the 2×2 source pixels from `prev` → `s·v + o` → clamp to
    [0, 255] → store in `next`); a pointer to `sourceCoord` in
    `src/core/isometry.ts` and to `isoSourceCoord` in `decodelayout.ts` for the
    coordinate maths; every pixel of `next` must be written (the host pre-fills `next`
    with −1 to detect an incomplete body); L4 concepts (`global_invocation_id`,
    bounds check for partial workgroups, storage buffers, ping-pong, no barriers
    needed); how the author checks progress (`pnpm shaders:check`, then
    `pnpm test:gpu`). **No body, no pseudo-code solution, no 8-way isometry
    formulas.**
  - `src/gpu/shaders/decode-contract.test.ts` (Vitest example test): entry-point
    name, `@workgroup_size(8, 8, 1)`, binding indices, address spaces and access modes
    against the D3 table; while the body is empty, the stub comment markers of
    R7.2 are present; the marker check is skipped once the body is non-empty.
  - Verify `pnpm shaders:check` prints a ✓ for `decode.wgsl` (naga installed; a
    missing-naga warning does not count) and `pnpm test` passes.
  - _Requirements: R7.1, R7.2, R7.3, R7.4, R7.5, R14.2_

- [ ] 4. Host decoder (`src/gpu/decoder.ts`)
  - `decodeBindGroupLayoutEntries()` (D3 table; explicit `GPUBindGroupLayout`, not
    `layout: "auto"`), shader module from `decode.wgsl?raw`, pipeline with an
    explicit pipeline layout.
  - `createGpuDecoder(gpu, init)` → `{ ok, decoder } | GpuFailure`: limit check with
    `requiredDecodeLimits` + `checkLimits` (`limit-insufficient`, no canvas
    allocation on failure), buffers per D3 (uniform, `rangeMap`, `transforms`, `so`,
    two image buffers; start enlarged by pixel repeat into image 0; image 1 filled
    with `UNWRITTEN`), two bind groups (A: prev = 0, next = 1; B swapped), all calls
    wrapped with `withErrorScopes` and `gpuLossFailure` from `device.ts`.
  - `GpuDecoder`: `updateSO(so)` (one `writeBuffer`, nothing else), `setTransforms`,
    `setZoom`, `reset(start?)`, `step(n)` (n passes, one per iteration, one encoder,
    one submit, alternating bind groups, flips `current`; returns the wall-clock
    milliseconds to `onSubmittedWorkDone`), `readback()` (one staging buffer, one
    `mapAsync`, `readback-failed` on rejection), `capture(plan)` (`planCaptures`,
    copies recorded after the requested iterations, one staging buffer; iterate 0
    is the enlarged start, produced on the host without the shader), `destroy()`.
  - `decodeGpu(gpu, encoding, start, zoom, iterations, { capture? })` one-shot
    through `toRealTransforms`.
  - `probeDecodeShader(gpu)`: 16×16 flat image, one step, `{ implemented }` per
    R9.1 (every pixel finite and in [0, 255]).
  - Node tests (fake device, no WebGPU): `decodeBindGroupLayoutEntries` equals the
    D3 table; `limit-insufficient` message names limits and allocates nothing;
    `device-lost` after loss; `validation-error` from a fake scope; invalid zoom,
    start-size mismatch, bad tiling, wrong `so` length throw RangeError;
    `updateSO` records exactly one `writeBuffer` of 8·count bytes; module imports in
    Node without WebGPU globals.
  - Debug note: until task 7, a `step` runs the empty entry point and the image
    stays at the sentinel; that is expected.
  - `pnpm typecheck` and `pnpm build` clean.
  - _Requirements: R3.7, R5.5, R8.1–R8.9, R9.1, R11.1, R12.1, R12.3, R13.1, R14.5_

- [ ] 5. `/selftest` decode cases with waiting-for-author detection (`src/app/selftest.ts`, `selftest.html`, `selftest.spec.ts`)
  - Extend `CaseResult` with `waiting: boolean | null` (null for non-decode cases)
    and `SelftestEnv` with `decodeShader: "implemented" | "waiting-for-author"`.
    Run `probeDecodeShader` once after the existing cases' setup, show the status
    on the page, publish it in `window.__selftest.env`.
  - Cases (debug order of `gpu.md`: 16×16 first), each decoded on the GPU and with
    `decodeReal`, tolerance `DECODE_TOL`, report max and mean difference, canvas
    size, zoom, iterations, block sizes, GPU time:
    `decode-16-z1-identity` (16×16, zoom 1); `decode-fixed8-z1/z2/z4` (32×32
    encoded with `encodeGrey`); `decode-mixed-z1/z2/z4` (64×64
    `syntheticEncoding` with `forceMixed`); `decode-nonsquare-z2` (48×32);
    `decode-starts` (mid-grey, black, white, noise starts on one encoding);
    `decode-real-so` (every |s| pushed towards sMax by λ = 0.8, o adjusted, values
    no code represents); `decode-warm-start` (N = 8 iterations with A,
    `updateSO(B)`, `step(m = 4)`, compare with `decodeRealFrom` N then m; report as
    measurements, not conditions: warm-after-m vs cold-B-after-many and cold-B-after-m);
    `decode-capture` (iterates 0, 1, 2, 4, 8 against the CPU's iterates).
  - Waiting detection (D10): when the probe says not implemented, every GPU decode
    case is reported `ok: true`, `waiting: true`, detail `waiting for author
    (decode.wgsl body empty)`, and is not run, **except** the iterate-0 part of
    `decode-capture` (exact, no shader) and the CPU-only cross-check
    `decode-ref-crosscheck` (`decodeReal` vs `decode()` on the quantised cases, runs
    whenever the Author_Decoder is implemented). The table shows `WAITING`.
  - `selftest.spec.ts`: print waiting cases; pass when waiting; fail if any case is
    waiting while `env.decodeShader` is `"implemented"`; the existing encoder cases
    and the `?forceFallback` test stay unchanged and green.
  - Run `pnpm test:gpu` with the stub: all green, decode cases WAITING. Run
    `pnpm typecheck`, `pnpm test`, `pnpm build`.
  - _Requirements: R9.1–R9.6, R10.1–R10.6, R11.2, R11.3, R12.2, R12.3_

- [ ] 6. Unblock learning exercise L4 (docs)
  - `docs/learning/track.md`: L4 row in the progress table from "blocked on
    `gpu-decoder`" to "unblocked", with a note: where the stub is, which checks run
    (`pnpm shaders:check`, `pnpm test:gpu` decode cases switch from WAITING to real),
    `isoSourceCoord` as the answer key for the coordinate maths, and the sentinel
    behaviour (an incomplete body keeps the cases WAITING).
  - `docs/current-state.md`: status of M4 (everything except the shader is done),
    next step "author writes `decode.wgsl` (L4)", known issues (decision 0006 awaiting
    the author's answer; open questions of the design).
  - `docs/kiro/handoff.md`: note that task 7 is author-owned and tasks 8 to 10 are
    blocked on it.
  - _Requirements: R14.6_

## Author task

- [ ] 7. **[AUTHOR] Write the body of `src/gpu/shaders/decode.wgsl` (learning exercise L4). Waiting for author.**
  - Not an agent task: agents never edit this file; skip it and list it as "waiting
    for author" in any summary. The author may use the `gpu-tutor` agent for hints
    and checking (never answers).
  - Done when: `pnpm shaders:check` passes for `decode.wgsl`, `pnpm test:gpu` shows
    `env.decodeShader = implemented` and every decode case of R10.3 and R10.4 passes
    (GPU vs CPU ≤ 1 grey level), the warm-start and capture cases pass, and
    `pnpm test` still passes.
  - Then the author updates `docs/learning/track.md` L4 row to "done" with notes.
  - _Requirements: R10.7, R7.3_

## After the author task (blocked until task 7 is done)

- [ ] 8. Shader review
  - Invoke the `shader-reviewer` agent (start `pnpm dev` first so it can open
    `/selftest` through the Playwright MCP). It checks `decode.wgsl` and
    `src/gpu/decoder.ts` against `gpu.md` and the brief, runs `pnpm shaders:check`,
    reads the decode table and reports findings by severity. The agent reports; it
    does not edit `decode.wgsl`. Findings in the shader go to the author.
  - Fix every high and medium finding in agent-owned code; list shader findings for
    the author in `docs/current-state.md`. Re-run `pnpm test`, `pnpm typecheck`,
    `pnpm shaders:check`, `pnpm test:gpu` until all pass.
  - _Requirements: R10.1, R7.3, R8.3_

- [ ] 9. Live-slider smoke check (`/selftest?live=<photo>`, dev only)
  - Dev page mode in `src/app/selftest.ts` (not part of `pnpm test:gpu`, like
    `?photos=`): load a test photo as a 512×512 greyscale plane, encode on the GPU
    (`encodeAuto`), build a `GpuDecoder` at zoom 1, and add a native range input
    (labelled "dream λ", keyboard-operable, visible focus) that on each input event
    computes `s′ = s + λ·(sign(s)·sMax − s)` with `o′` chosen to keep each block's
    mean (a **throwaway** mapping, comment says it is replaced by `effects`), calls
    `updateSO` then `step(m)` (m = 8, warm start) and draws the result to a canvas.
  - Scripted sweep (0 → 1 → 0 in 100 steps): record median and worst frame time
    (`step` milliseconds and total input-to-draw time) with the adapter, browser,
    photo, m, canvas size; also record the maximum difference between the warm
    result and a cold decode of the final λ after many rounds (finding, not gate).
    Report whether the median meets 30 updates per second (hypothesis, R13.3).
  - Record the numbers (with GPU and browser) in `docs/current-state.md`.
  - _Requirements: R13.1, R13.2, R13.3, R13.4, R11.3_

- [ ] 10. Close-out
  - Update `docs/current-state.md` (M4 status, GPU decode timings with adapter and
    browser, next step `adaptive-blocks`, known issues, answers to the open
    questions of the design), the Commands section of `docs/architecture.md`
    (new modules `realdecode.ts`, `synthetic.ts`, `decodelayout.ts`, `decoder.ts`,
    `decode.wgsl`; `pnpm test:gpu` decode cases) and `docs/kiro/handoff.md`.
  - Set decision 0006 to Accepted or Superseded according to the author's answer.
  - Add `docs/kiro/usage-journal.md` entries for notable events (the
    `guard-author-owned` hook behaviour with the stub, the property that found a
    bug in the references, the waiting-for-author detection, the `shader-reviewer`
    run).
  - _Requirements: all_

## Notes

- Property tests are required and live beside the code they cover; `pnpm test`
  runs them in Node. GPU cases run only under `pnpm test:gpu`.
- Until task 7, the GPU decode cases are WAITING and do not fail the run; after it
  they fail if the shader is wrong. The host detects the state (design D10); nothing
  in the stub needs to change.
- The CPU reference for GPU comparison is `decodeReal`; Property 1 ties it to the
  author's `decode()`.
- Each task is a coherent unit: do not start task N+1 inside task N.
- No commits unless the author asks; leave the working tree for review.

## Task Dependency Graph

Tasks in this spec are flat (no decimal sub-tasks), matching `gpu-encoder`, so the
graph lists the numbered tasks. Tasks that write the same file are in different waves
(`selftest.ts`: 5, 9; `docs/current-state.md`: 6, 8, 9, 10; `decoder.ts` host: 4 only).
Task 2 imports types from task 1; task 4 imports the helpers of task 2 and the shader
of task 3. Task 7 is the author's and gates 8 to 10.

```json
{
  "waves": [
    { "id": 0, "tasks": ["1", "3"] },
    { "id": 1, "tasks": ["2"] },
    { "id": 2, "tasks": ["4"] },
    { "id": 3, "tasks": ["5"] },
    { "id": 4, "tasks": ["6"] },
    { "id": 5, "tasks": ["7"] },
    { "id": 6, "tasks": ["8"] },
    { "id": 7, "tasks": ["9"] },
    { "id": 8, "tasks": ["10"] }
  ]
}
```
