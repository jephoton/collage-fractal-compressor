---
inclusion: fileMatch
fileMatchPattern: ["src/gpu/**", "**/*.wgsl"]
---

# GPU rules

- Target WebGPU **default limits**: workgroup memory ≤ 16 KB, ≤ 256
  invocations per workgroup. Check `device.limits` at startup; fail clearly.
- Search kernel (brief §6.3): one workgroup per range block; the range block is
  loaded into workgroup memory once per inverse isometry (8 copies); each
  invocation reads a domain once and accumulates 8 dot products; a tree
  reduction in workgroup memory picks the best.
- **Deterministic ties:** equal error → lower (domain index, iso) wins, in CPU and GPU code.
- Only Σab is computed in the inner loop; Σa, Σa² and Σb, Σb² are precomputed.
- `decode.wgsl` is **author-owned** (see collaboration.md). Build host code,
  bindings and tests around it; never fill in its body.
- Every shader change must pass `pnpm shaders:check` (naga) and the `/selftest`
  oracle. Debug with 64×64 images first.
- Read back only what's needed, one mapped staging buffer per pass.

Design detail: brief §6.3–6.4 in `docs/briefs/fractal-webgpu.md`.
