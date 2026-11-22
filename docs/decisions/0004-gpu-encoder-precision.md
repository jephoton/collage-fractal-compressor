# 0004: GPU encoder precision: finalists re-ranked on the host

**Status:** Accepted

## Context

The GPU search kernel computes the per-block fit error in f32. The error
E = Σb² − … cancels large terms, so f32 loses precision. Measured on 20,000
random (domain, range) pairs, 8,454 differed from the f64 error by more than
1e-3 absolute, up to about 0.63 grey². The oracle requires per block
GPU error ≤ CPU best × (1 + 1e-4) (brief §9), so a plain f32 argmin can pick a
domain whose true error is worse than the CPU's best.

## Decision

1. **Centred moments (D3).** The kernel evaluates the error on mean-removed
   sums, which removes most of the cancellation.
2. **Top-4 finalists (D11).** Each workgroup reduces to the four best candidates
   by f32 estimate (32 bytes per range: 4 × key and error bits). Workgroup
   memory is 10,240 B, under the 16 KB default.
3. **Host exact refit.** For each finalist the host recomputes the moments in
   f64, in the CPU encoder's order, and fits with `fit()`. The best by the CPU's
   rule becomes the transform, so every returned transform matches `fit.ts`.
4. **ε completeness check.** The host computes a bound ε from f64 statistics. If
   est₄ − est₁ ≤ 2ε, the true best might lie outside the finalists; that block
   is "unresolved" and goes to the exact host scan (`exactScanBlock`).
5. **Assumption A1:** no s/o quantisation code flips outside the finalists.
   Not proved. No violation observed: 0 flips in 40,000 mirror pairs, 0 differing
   blocks on the GPU.
6. **Oracle bound unchanged (D6):** `ORACLE_REL_TOL = 1e-4`,
   `ORACLE_ABS_TOL = 1e-2` grey².

## Alternatives considered

- **Loosen the tolerance to about 2 grey².** Simple, but it would let the GPU
  return visibly worse transforms and weakens the oracle the project relies on.
- **Compensated arithmetic in the shader** (Kahan or double-float). Costs
  registers and instructions in the innermost loop, and still has no proof
  bound; the host re-rank gives an exact result by construction.

## Consequences

- Oracle (42 `/selftest` cases): worst gpuErr/cpuErr = 1, 0 blocks on the
  absolute allowance, 0 differing blocks. Exact-tie cases pick domain 0 (iso 0
  for constant).
- Speed (AMD RDNA 2, Chrome 157, Windows): 512×512 smooth-noise, 0 unresolved:
  GPU 315 ms (host part 131 ms) vs CPU 31.7 s. 256×256 noise: ~80 ms vs ~1.9 s.
  Real photos at 256×256: 0–4 % unresolved, 106–394 ms vs 1.6–2.2 s.
- **Weakness:** flat, gradient, tiled and near-flat images are 88–100 %
  unresolved. The host exact scan then costs ~1.5–2× the CPU encoder
  (constant-256: 3.45 s vs 1.8 s). Any benchmark must state the unresolved
  fraction. Fixing it needs exact-tie handling or a changed completeness rule.
- A1 is unproved; the oracle would show a violation as a differing block.
- Open: no default dispatch cap against the Windows GPU watchdog (not reachable
  at the current 512×512 limit).
