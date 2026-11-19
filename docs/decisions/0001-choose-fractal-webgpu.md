# 0001: Build fractal image compression on WebGPU (Collage)

**Status:** Accepted

## Context

Two candidate Resurrection-category projects were briefed:
[fractal-webgpu.md](../briefs/fractal-webgpu.md) and
[setun-bitnet.md](../briefs/setun-bitnet.md). Time left before the
4 December 2026, 2:00 PM PT deadline is short, and the project is also meant to
be a learning vehicle.

## Decision

Build **Collage**, fractal image compression revived with WebGPU.

## Rationale

- **Scope fits the time.** The codec has one new field (GPU compute) on top of
  a small amount of maths. A CPU reference produces visible results early, and
  the cut line (M0–M4) is still a valid submission.
- **Learning goal.** Graphics/GPU/media is on the author's self-learning list
  and rarely gets a dedicated hackathon. The GPU techniques used here (shared
  memory, tiling, parallel reductions) carry over to efficient-ML kernels, the
  author's main direction.
- **Showcase.** Visual demos (fast encode, convergence from an arbitrary image,
  zoom) suit a three-minute video better than an emulator trace.
- **Setun later.** Systems/compilers/efficient-ML work suits self-paced study,
  so Setun-K stays as a post-hackathon project; its brief is kept.

## Consequences

- Stack: TypeScript + WGSL in the browser; no Rust or Python.
- The CPU reference in `src/core` is the specification; GPU code is tested
  against it.
- The author implements the learning-critical parts (see
  [architecture.md](../architecture.md#ownership)); agents build the rest.
