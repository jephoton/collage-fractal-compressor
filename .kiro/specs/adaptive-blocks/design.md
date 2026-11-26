# Design: adaptive-blocks (M5)

Seed: `docs/kiro/spec-seeds.md` §5. Product direction and prototype numbers:
`docs/decisions/0005-living-photo-pivot.md`. Precision and oracle bound:
`docs/decisions/0004-gpu-encoder-precision.md`. Downstream consumer: spec `effects`
(seed §6). GPU rules: `.kiro/steering/gpu.md`. Brief §6.3 (search passes), §6.4
(decoder), §9 (oracle) are cited, not restated.

Notation: **D*n*** is a design decision, **Q*n*** an open question (answered by
the default stated; the author may overrule). Notation style: TypeScript, because
the repository is TypeScript (strict, ES modules) and the existing specs use it.

## 1. Overview

Two quality features, built CPU first and then on the GPU, in the order the
product needs them:

1. **Quadtree range blocks (16/8/4).** A range block of size s is encoded as
   today (best domain, isometry, quantised s and o). If its collage RMS exceeds a
   threshold and s is above the minimum, the block is discarded and its four
   half-size quadrants are encoded instead. Prototype: zoom-1 accuracy 29.0 →
   32.9 dB, zoom-2 against the real photo 26.6 → 28.3 dB (decision 0005).
2. **Overlapped grids.** Four encodings on grids shifted by half the largest block
   (8 px), each decoded separately, blended per pixel with tent weights. Prototype:
   34.9 dB at zoom 1 and 29.3 dB at zoom 2 (bicubic 30.9 dB); the block grid mostly
   disappears. Smoothing after decoding was worse (27.9 dB) and is not built.

`src/core` is the specification (`quadtree.ts`, `overlap.ts`). The GPU search
kernel is generalised to range sizes 16, 8 and 4 and driven level by level from
the host (brief §6.3 step 4: split decisions on the CPU between levels). Overlapped
decoding reuses the author's `decode.wgsl` unchanged (it already handles mixed
block sizes); the blend is a small new agent-owned shader.

Out of scope: colour (M6b, decision 0007; the quadtree works per plane so colour
reuses it), the dream mapping and viewport decode (`effects`), UI (`product-ui`),
the confidence heat-map (cut).

Honesty rules (product.md) apply to everything this spec reports: the zoom invents
detail and may score below bicubic; benchmark numbers state GPU, browser, image
type and the unresolved fraction.

## 2. Architecture

```mermaid
graph TD
  subgraph core["src/core (specification, Node)"]
    QT[quadtree.ts<br/>encodeQuadtree, bestFitBlock]
    OV[overlap.ts<br/>shiftedPlane, tentWeights, blendPlanes,<br/>encodeOverlapped, decodeOverlapped]
    ENC[encoder.ts / fit.ts / realdecode.ts<br/>existing]
    QT --> ENC
    OV --> QT
    OV --> ENC
  end
  subgraph gpu["src/gpu"]
    QL[qtlayout.ts<br/>levels, range lists, work plan,<br/>canonical order]
    QD[qtdriver.ts<br/>level loop with injected searchLevel]
    QE[qtencoder.ts<br/>encodeGpuQuadtree browser only]
    EN[encoder.ts<br/>encodeGpu, now size-generic]
    RF[refit.ts, fitmirror.ts<br/>size parameter]
    OD[overlapdecoder.ts<br/>OverlapDecoder: 4 GpuDecoders + blend]
    GD[decoder.ts + decode.wgsl<br/>author-owned shader, unchanged]
    SW[search.wgsl, stats.wgsl<br/>RANGE const + range list]
    BW[blend.wgsl new, agent-owned]
    QL --> QD
    QD --> QE
    QE --> EN
    EN --> SW
    QE --> RF
    OD --> GD
    OD --> BW
  end
  QT -. oracle .- QD
  OV -. oracle .- OD
  AUTO[auto.ts encodeAuto<br/>adaptive option + CPU fallback] --> QE
  AUTO --> QT
  APP[app/selftest*.ts] --> AUTO
  APP --> OD
```

`src/core` imports nothing from `src/gpu` or `src/app`. Every GPU piece has a CPU
counterpart in `src/core` that the oracle compares against.

### Data flow

```
plane P (W×H, multiples of 16)
  ├─ quadtree:  P ──encodeQuadtree──▶ Encoding (leaves 16/8/4, canonical order)
  └─ overlapped: for g in {(0,0),(8,0),(0,8),(8,8)}:
        R_g = shiftedPlane(P, g)  (size (W+16)×(H+16), edge-replicated)
        E_g = encodeQuadtree(R_g)
     decode each E_g at zoom k → canvases C_g
     out = Σ_g w_g · crop(C_g)   (tent weights from E_g's leaves, normalised)
```

## 3. Design decisions

**D1. Quadtree is top-down and per block independent.** A block's split decision
depends only on its own best fit, never on the tree around it. Consequences used
below: (a) the CPU recursion and the GPU level-by-level search produce the same
tree when the per-block results are equal; (b) lowering the threshold only adds
splits, so a lower-threshold tree refines a higher-threshold tree (Property 5);
(c) `maxRange = minRange = 8` reproduces `encodePlane` exactly (Property 7).

**D2. Split rule.** For a block of size s: fit it with the best (domain,
isometry) at the quantised s and o; `collageRms = sqrt(E / s²)`, E from the
**quantised** codes (as `fit.ts`). Split when `collageRms > splitThreshold` and
`s > minRange`; otherwise the block is a leaf. A leaf at `minRange` is accepted
whatever its error. The threshold is in grey levels, a plain RMS, so it means the
same at every size.

**D3. Domain pool per level (Q1).** A block of size s uses domains of size 2s,
shrunk 2× to s, taken anywhere in the image at stride `strideAt(s) =
domainStride · s / 8` (default `domainStride` 8 gives 16, 8, 4). This keeps the
existing 8×8 behaviour and scales the pool with the block. Domain counts at 512×512:
level 16: 31² = 961; level 8: 63² = 3 969; level 4: 127² = 16 129. Open (Q1): a
coarser stride at level 4 (8, giving 63² domains) would cut level-4 work 4×; decide
from the quality sweep in task 3. The domain pool of a level exists even when the
level has no range blocks (the host skips such levels).

**D4. Canonical leaf order.** `Encoding.transforms[0]` lists leaves in Z-order
inside each 16×16 cell, cells in raster order (what the recursion produces). The
GPU path sorts its leaves into this order so the CPU and GPU encodings are equal
as arrays when every block matches. The decoders do not depend on the order.

**D5. `Encoding.params`.** The existing type already allows `minRange: 4|8` and
`maxRange: 8|16`. Add one optional field `splitThreshold?: number` to
`EncodeParams` (backwards compatible; fixed-size encoders ignore it). A quadtree
encoding records `minRange 4`, `maxRange 16`, `domainStride` as passed. Image
width and height must be multiples of `maxRange` and at least `2 · maxRange`
(otherwise a RangeError naming the rule, like `encodePlane`).

**D6. GPU search generalised by one `RANGE` constant, not three shaders.**
`search.wgsl` and `stats.wgsl` gain: (a) a `const RANGE: u32` replaced by the host
before compilation (text substitution of one line, one source of truth; no reliance
on WGSL `override`-sized workgroup arrays, whose naga support is unverified);
(b) a **range list** binding (`array<vec2<u32>>`, origin of each range block in the
level's list) replacing the raster-index maths, so a level searches only the blocks
that need it; (c) `N_PIX = RANGE²`, domain window RANGE×RANGE in the half image,
the 8 permutation tables `invMaps` built for RANGE; (d) `WG` (workgroup size) as a
second substituted constant.
Workgroup memory (`workgroupMemoryBytes(RANGE, WG)` = 8·RANGE²·4 + WG·4·8):

| RANGE | WG | bCopies | reduction (err+key) | total | of 16 384 |
|---|---|---|---|---|---|
| 4 | 256 | 512 B | 8 192 B | 8 704 B | 53 % |
| 8 | 256 | 2 048 B | 8 192 B | 10 240 B | 63 % (unchanged) |
| 16 | 128 | 8 192 B | 4 096 B | 12 288 B | 75 % |

Level 16 uses WG = 128 on purpose: at WG = 256 the total
would be exactly 16 384 B, no margin, and level 16 has only a few hundred domains
per block so parallelism is not the limit. The tree reduction starts at `WG / 2`
and the load loop strides by `WG`. Everything else (centred moments, top-4
finalists, tie rule key = domain·8 + iso, one barrier structure) is unchanged. The
8×8 path must stay bit-for-bit what it is; the existing 42 encoder cases are the
regression gate. **Author note:** `search.wgsl` is the shader the author reads for
exercise L3. The change is small and commented (why the constant, why WG differs),
and the L3 lint test (`search-comments.test.ts`) is kept green.

**D7. Level loop on the host, one readback per level.** Level order 16 → 8 → 4.
Per level: write params and the range list, run `domain_stats` and `range_stats`
for that size, run `search` over the list in dispatches (D8), read back 32 bytes per
range block, host f64 refit + completeness check (existing `resolveBlock`,
generalised by size), then decide splits and build the next level's list from the
split blocks' four quadrants. The image and half image are uploaded and shrunk
once. This replaces the single readback of `gpu-encoder` R4.4 by one per level
(at most 3). The host loop is a pure function `runQuadtree(levels, searchLevel)`
with the per-level search injected; with a CPU `searchLevel` it must equal
`encodeQuadtree` (Property 8), which tests the orchestration in Node.

**D8. Watchdog dispatch cap (decision 0004 open item).** Work in one dispatch is
estimated in multiply-adds: `ranges · domains · 8 · RANGE²`. A pure `planWork`
splits a level's range list so each dispatch is at most `WORK_BUDGET`
(constant, default 2·10⁹ multiply-adds, calibrated below) and each dispatch gets
its **own `queue.submit`** (one command buffer each), so the OS watchdog sees
many short packets instead of one long one. Calibration from decision 0004:
512×512 at 8×8 is 8.3·10⁹ multiply-adds in 172 ms device time on the reference
GPU, about 4.8·10¹⁰ per second; 2·10⁹ is about 40 ms there, about 50× under the 2 s
Windows timeout. A single range block's work (`domains · 8 · RANGE²`, at most
16 129 · 8 · 16 = 2·10⁶ at level 4) is always under the budget, so every plan is
feasible. The cap applies to the existing fixed-8 `encodeGpu` too (it now builds
its plan with `planWork`), which closes the open item. The constant is a named,
documented value, re-measured in task 12; dispatches are submitted back to back
without awaiting (the queue runs them in order), so total time should be unchanged;
task 12 reports the one-submit versus many-submit timing.

**D9. Overlap geometry (Q2).** Grid shifts are `g ∈ {0, 8}²` (half of `maxRange`).
Grid g encodes `R_g`, a plane of size (W+16)×(H+16) with
`R_g(x, y) = P(clamp(x − Lx, 0, W−1), clamp(y − Ly, 0, H−1))`, `L = (g.x, g.y)`
(so `L ∈ {0, 8}²`). Block boundaries of R_g lie on multiples of 16 in R_g
coordinates, i.e. at `16k − L` in photo coordinates: grid (0,0) has boundaries at
multiples of 16, grid (8,8) at 8 mod 16, and so on. R_g covers every photo pixel
for both L = 0 (photo pixels 0..W+15 in range) and L = 8 (−8..W+7). The padding is
edge replication (it adds no new content and keeps border blocks from fitting a
black margin). Cost: (W+16)(H+16)/(WH) = 6 % more pixels at 512; the other 94 % is
unchanged encoding work, ×4 grids.

**D10. Tent weights.** For a leaf of size s with origin o, the weight of pixel
at local offset (u, v), at zoom k (canvas pixel index p within the leaf, p ∈ [0, s·k)):
`wx = min(p + 0.5, s·k − p − 0.5) / (s·k / 2)`, likewise `wy`, `w = wx · wy`.
`w ∈ (0, 1]` (the half-pixel offset keeps it strictly positive), peaking at the
leaf centre, small near leaf edges where the block discontinuity is. Per output
pixel the four grids' weights are normalised to sum 1:
`out = Σ_g n_g · v_g`, `n_g = w_g / Σ w`. This is a convex combination, so the
blend lies within the range of its inputs and constant inputs give the same
constant. With four uniform 16-grids shifted by 8 in x and y the unnormalised sum
is constant; with mixed leaf sizes it is not, which is why weights are normalised
rather than assumed to sum to 1.

**D11. Overlapped decode on the GPU: four decoders plus a blend shader (Q3).**
Choice: `OverlapDecoder` owns four `GpuDecoder`s (one per grid) and one
`blend.wgsl` pass that reads the four current image buffers and four precomputed
normalised weight buffers and writes the output buffer. Why not blend on the host:
the dream slider updates ~65 times a second (gpu-decoder measurement); reading
four canvases back per update would dominate the frame, and `effects` wants to
draw straight from a GPU buffer. Why a weight buffer rather than computing tents in
the shader: weights depend only on the tilings, so they are computed once per
encode or zoom change in `src/core` (the specification) and uploaded; the shader
is a 4-term weighted sum with a crop offset, easy to prove equal to the CPU.
Cost accepted: 4× decode work per update (about 4 × 6.5 ms for `step(8)` at 512×512
by the gpu-decoder numbers, to be measured) and 4 × canvas memory, which lowers the
zoom cap (D12). `decode.wgsl` is not touched; `GpuDecoder` gains one read-only
accessor for its current image buffer (agent-owned `decoder.ts`, no behaviour
change). The author's shader needs no change because it takes transforms and a
range map; the four grids are four independent decoders.

**D12. Limits.** Canvas memory is (W+16)·k × (H+16)·k × 4 B per grid, ×2 for
ping-pong, ×4 grids, plus 4 weight buffers and the output. At 512×512, k = 2:
(528·2)² · 4 ≈ 4.5 MB per image, 18 MB per grid pair, ≈ 90 MB total, within
default `maxBufferSize` (256 MiB) per buffer and `maxStorageBufferBindingSize`
(128 MiB) per binding. Higher k is limited by `requiredOverlapLimits`, reported as
a `limit-insufficient` failure, not a crash. Viewport-limited decode for deep zoom
is `effects`.

**D13. Fallback.** `encodeAuto` gains an `adaptive` option. WebGPU missing or
failing → CPU `encodeQuadtree` with the same fallback codes and the CPU image-size
note (CPU adaptive is about 4 s per 256×256 grid unoptimised, decision 0005, so
the UI must cap CPU image size; the cap is `product-ui`'s). Invalid input throws
the CPU encoder's RangeErrors and is not a reason to fall back.

**D14. Measurement targets (honest reporting).** PSNR at zoom 1 (decode from
mid-grey vs the photo) and at zoom 2 (photo box-downsampled 2×, encoded, decoded at
zoom 2, compared with the original), for: fixed 8×8, quadtree, quadtree +
overlapped, and bicubic enlargement (study script only). Greyscale 256×256 centre
crops of the study photos; the three used in the effects check are the minimum.
GPU encode time with per-level device and host parts, the unresolved fraction per
level, GPU name, browser, image type (flat and repeating images are slow, decision
0004). These are measurements, not gates, except where a requirement says so.

## 4. Components and interfaces

### 4.1 `src/core/quadtree.ts`

```ts
export const QUADTREE_SIZES = [16, 8, 4] as const;

export interface QuadtreeParams extends EncodeParams {
  readonly minRange: 4 | 8;       // 4 for the product
  readonly maxRange: 8 | 16;      // 16 for the product
  readonly splitThreshold: number; // collage RMS in grey levels; Infinity = never split
}
export const DEFAULT_QUADTREE_PARAMS: QuadtreeParams; // minRange 4, maxRange 16, stride 8, threshold from task 3

/** Domain stride used for blocks of size s (D3). */
export function strideAt(params: EncodeParams, size: number): number;

/** Block sizes used, largest first: e.g. [16, 8, 4]. */
export function levelSizes(params: QuadtreeParams): number[];

/** Best (domain, iso, sQ, oQ) for one range block, ties to the lower (domain index, iso).
 *  Same loop body as encodePlane; `pool` memoised per size. */
export function bestFitBlock(plane: Plane, rx: number, ry: number, size: number,
  params: EncodeParams, pool?: PoolForSize): Transform;

/** The four quadrants of a block, in Z-order (top-left, top-right, bottom-left, bottom-right). */
export function quadrants(rx: number, ry: number, size: number): { rx: number; ry: number; size: number }[];

/** Encode one greyscale plane with adaptive blocks. Deterministic. Throws RangeError (D5). */
export function encodeQuadtree(plane: Plane, params?: QuadtreeParams): Encoding;

/** Leaves of an encoding in canonical order check (used by tests and the oracle). */
export function isCanonicalOrder(transforms: readonly Transform[], params: QuadtreeParams, width: number): boolean;
```

### 4.2 `src/core/overlap.ts`

```ts
export const OVERLAP_SHIFTS: readonly [number, number][]; // [[0,0],[8,0],[0,8],[8,8]] for maxRange 16
export function overlapPad(params: QuadtreeParams): number;      // = maxRange
export function shiftedPlane(photo: Plane, shift: [number, number], pad: number): Plane; // R_g

export interface OverlappedEncoding {
  readonly width: number; readonly height: number;     // photo size
  readonly pad: number;                                // 16
  readonly shifts: readonly [number, number][];
  readonly grids: readonly Encoding[];                 // one per shift, on the padded planes
}
export function encodeOverlapped(photo: Plane, params?: QuadtreeParams): OverlappedEncoding;

/** Per-pixel tent weight of the leaf covering each canvas pixel (D10), canvas = (W+pad)·k wide. */
export function tentWeights(grid: Encoding, k: number): Float32Array;
/** Normalised weights for the four grids, cropped to the photo canvas (W·k × H·k); sum to 1 per pixel. */
export function blendWeights(enc: OverlappedEncoding, k: number): Float32Array[]; // 4 arrays
/** Σ_g weights[g]·planes[g]; planes are the already cropped canvases. */
export function blendPlanes(planes: readonly Plane[], weights: readonly Float32Array[]): Plane;
/** CPU reference: decode each grid with decodeReal, crop, blend. */
export function decodeOverlapped(enc: OverlappedEncoding, k: number, iterations: number, start?: Plane): Plane;
```

`decodeOverlapped` uses `decodeReal`/`toRealTransforms` (equal to the author's
`decode()` by Property 1 of `gpu-decoder`); it never imports `decoder.ts` bodies
beyond what existing core code already does.

### 4.3 `src/gpu` pure modules

```ts
// qtlayout.ts
export interface Level { size: number; domainStride: number; domains: DomainGrid }
export function levelsFor(width: number, height: number, params: QuadtreeParams): Level[];
export interface PendingBlock { rx: number; ry: number }
export function initialRanges(width: number, height: number, size: number): PendingBlock[]; // raster of size-blocks
export function childRanges(split: readonly PendingBlock[], size: number): PendingBlock[];  // 4 quadrants each, Z-order
export function packRangeList(blocks: readonly PendingBlock[]): Uint32Array;               // 2 u32 per block
export function leafOrderKey(t: Pick<Transform, "rx" | "ry" | "size">, maxRange: number, width: number): number;
export function sortCanonical(ts: Transform[], maxRange: number, width: number): Transform[];
export const WORK_BUDGET = 2e9;
export function workEstimate(ranges: number, domains: number, size: number): number;
export function planWork(ranges: number, domains: number, size: number, limit: number, budget?: number): Dispatch[];
export function requiredQuadtreeLimits(width: number, height: number, params: QuadtreeParams): Record<string, number>;
export function searchShaderSource(template: string, size: number): string;  // substitutes RANGE and WG

// qtdriver.ts: pure orchestration
export type SearchLevel = (level: Level, blocks: readonly PendingBlock[]) => Promise<ResolvedBlockResult[]>;
export async function runQuadtree(plane: Plane, params: QuadtreeParams, search: SearchLevel): Promise<Encoding>;
```

### 4.4 GPU host modules (browser only)

```ts
// qtencoder.ts
export interface QuadtreeEncodeSuccess {
  readonly ok: true; readonly encoding: Encoding;
  readonly levels: { size: number; ranges: number; unresolved: number; dispatches: number; deviceMs: number; hostMs: number }[];
  readonly gpuMs: number;
}
export async function encodeGpuQuadtree(gpu: GpuSuccess, plane: Plane,
  params?: QuadtreeParams, options?: EncodeGpuOptions & { workBudget?: number }): Promise<QuadtreeEncodeSuccess | GpuFailure>;

// overlapdecoder.ts
export class OverlapDecoder {
  static create(gpu: GpuSuccess, enc: OverlappedEncoding, zoom: number, start?: Plane): Promise<CreateResult>;
  updateSO(perGrid: readonly Float32Array[]): void;  // one writeBuffer per grid
  step(n: number): Promise<ScopedResult<number>>;     // n iterations on each of the 4 grids, then blend, one submit per grid + blend
  readback(): Promise<ScopedResult<Plane>>;           // blended output, W·k × H·k
  readonly outputBuffer: GPUBuffer;                   // for drawing straight from the GPU (effects)
  destroy(): void;
}
// overlaplayout.ts (pure): packBlendParams, requiredOverlapLimits, packWeights
```

`blend.wgsl` (agent-owned, new): bindings: params uniform (outW, outH, canvasW, k·pad
offset per grid), 4 read-only image buffers, 4 read-only weight buffers (or one
weight buffer of 4·outW·outH), 1 read-write output; `@workgroup_size(8, 8, 1)`; one
invocation per output pixel; no workgroup memory, no barriers.

## 5. Algorithms

### 5.1 `encodeQuadtree` (CPU)

```
for each 16-cell (cx, cy) in raster order:
  encodeBlock(cx·16, cy·16, 16)

encodeBlock(rx, ry, size):
  t = bestFitBlock(plane, rx, ry, size, params)      // quantised error, ties lower (domain, iso)
  if t.collageRms > params.splitThreshold and size > params.minRange:
    for (q in quadrants(rx, ry, size)) encodeBlock(q.rx, q.ry, size / 2)   // Z-order
  else leaves.push(t)
```

Preconditions: width and height multiples of `maxRange`, ≥ `2·maxRange`;
`minRange ≤ maxRange` powers of two in {4, 8, 16}; `splitThreshold ≥ 0` or `Infinity`.
Postconditions: leaves tile the image; each leaf size ∈ [minRange, maxRange];
each leaf of size > minRange has `collageRms ≤ splitThreshold`; every |s| ≤ sMax;
canonical order. Loop invariant of the recursion: the leaves emitted so far tile
exactly the cells processed so far.

Cost note: a split block's search at the larger size is wasted work; accepted
(D1 keeps blocks independent and the GPU can search the next level in one batch).

### 5.2 `runQuadtree` (host loop, shared by CPU-model and GPU)

```
pending = initialRanges(W, H, maxRange); leaves = []
for level in levels (largest size first):
  if pending empty: break
  results = await search(level, pending)           // per block: Transform + unresolved flag
  next = []
  for (b, t) in zip(pending, results):
    if t.collageRms > threshold and level.size > minRange: next.push(b)
    else leaves.push(t)
  pending = childRanges(next, level.size)
return sortCanonical(leaves)
```

### 5.3 Blend weights (D10)

```
tent1d(p, n)   = min(p + 0.5, n − p − 0.5) / (n / 2)            // p in [0, n), result in (0, 1]
weight(leaf, px, py) = tent1d(px − leaf.rx·k, leaf.size·k) · tent1d(py − leaf.ry·k, leaf.size·k)
n_g(px, py)    = weight_g / Σ_h weight_h       // over the four grids, photo pixel (px, py) → canvas pixel in R_g at +L·k
```

## 6. Error handling

| Scenario | Condition | Response |
|---|---|---|
| Invalid image size | not a multiple of `maxRange`, or < 2·`maxRange` | RangeError (CPU and GPU), no fallback |
| Invalid params | `minRange > maxRange`, negative or NaN threshold, odd stride | RangeError (CPU); GPU reports `unsupported-params` for odd strides as today |
| No WebGPU, device lost, limits | as `gpu-encoder` | Fallback code; `encodeAuto` runs CPU quadtree |
| Limits too small for overlap at zoom k | `requiredOverlapLimits` not met | `limit-insufficient` failure naming the limit |
| Many unresolved blocks at a level | completeness check fails | Exact host scan (existing); reported per level; slow on flat images (decision 0004) |
| Pipeline creation fails for RANGE 16 | workgroup memory | Failure `limit-insufficient` (should not happen at 12 288 B) |
| Oracle difference | GPU leaf set differs from CPU | Reported with the first differing block; allowed only when the CPU error is within the oracle tolerance of the threshold (R11.4) |

## 7. Testing strategy

- **Property tests (fast-check, Node)**: all in `src/core` (quadtree, overlap) and
  the pure GPU modules (`qtlayout`, `qtdriver`, `overlaplayout`). Minimum 100 runs;
  images small (32–64 px) so CPU encoding stays fast. Tag format:
  `Feature: adaptive-blocks, Property n: ...`.
- **Model-based**: `runQuadtree` with a CPU `searchLevel` equals `encodeQuadtree`
  (Property 8); fixed 8 equals `encodePlane` (Property 7).
- **GPU oracle** (`/selftest`, `pnpm test:gpu`): quadtree cases vs `encodeQuadtree`
  (leaf sets equal; per block GPU error ≤ CPU best × (1 + 1e-4) + 1e-2); overlapped
  decode vs `decodeOverlapped` ≤ 1 grey level (`DECODE_TOL`); existing 42 encoder
  and 13 decode cases unchanged.
- **Static**: `pnpm shaders:check` validates `search.wgsl` at RANGE 4, 8 and 16 and
  `blend.wgsl`; a unit test checks the substitution changes only the two constants.
- **Examples** (not properties): pinned PSNR on a small crop (regression guard),
  zoom-limit failure, forced fallback with `adaptive`.
- **Measurements** (task 12) are recorded, not asserted, except the stated bounds.

Debug order per `gpu.md`: 16×16 / 64×64 images first.

## 8. Performance considerations

Work at 512×512, all blocks at each level (upper bound): level 16: 1 024 × 961 × 8 ×
256 = 2.0·10⁹; level 8: 4 096 × 3 969 × 8 × 64 = 8.3·10⁹; level 4: 16 384 × 16 129 ×
8 × 16 = 3.4·10¹⁰. Real photos split a fraction, so level 4 sees only the split
blocks; flat regions never reach it. Four overlapped grids multiply the encode by 4
and decode by 4. Risks to measure, not assume: the unresolved fraction of 4×4
blocks (few pixels, many near-ties; each unresolved block costs an exact host scan
of up to 16 129 × 8 pairs) and the level-4 domain stride (Q1). If the unresolved
fraction at level 4 is high, record it, state it with the benchmark, and consider the
coarser stride before any shader change.

## 9. Security considerations

Inputs are user photos decoded in the browser; sizes are validated before any GPU
allocation; limits are checked against `device.limits`; no network, no server.

## 10. Dependencies

Existing: `src/core/{encoder,fit,image,isometry,realdecode,metrics,synthetic}`,
`src/gpu/{layout,buffers,candidate,fitmirror,refit,oracle,device,auto,encoder,decoder,decodelayout}`,
`search.wgsl`, `stats.wgsl`, `downsample.wgsl`, the author's `decode.wgsl` and
`src/core/decoder.ts` (read only), `naga`, Playwright with Chrome, fast-check.
New runtime dependencies: none.

## 11. Assumptions

- A1. Greyscale only; colour reuses the quadtree per plane in M6b.
- A2. Photo sizes are multiples of 16 (the study crops are 256 and 512).
- A3. The default threshold is chosen by the task 3 sweep; until then 4 grey levels
  is a placeholder, not a result.
- A4. The oracle bound is unchanged (decision 0004, D6: 1e-4 relative + 1e-2 absolute).
- A5. The prototype's overlap shift was half a block; D9 takes half of the largest
  block (8 px) since the prototype's exact shift is not recorded.
- A6. The GPU decoder's warm-start and `updateSO` APIs are enough for four grids;
  the dream mapping per grid is `effects`'s job.

## 12. Open questions (defaults stated; the author may overrule)

- **Q1.** Domain stride per level (D3). Default `domainStride · s / 8`; try 8 at
  level 4 in task 3.
- **Q2.** Shift = 8 px of 16 and edge-replicate padding (D9). Alternative: crop
  instead of pad (loses 8 px at borders); rejected because it needs a weight rule
  at borders.
- **Q3.** Blend on the GPU in a new shader (D11), not on the host. Alternative kept
  as a fallback: host blend, if `OverlapDecoder` proves too heavy.
- **Q4.** Whether the author wants a decision record: default yes, `0008` (Proposed
  in task 3 with the sweep, Accepted or amended at close-out).
- **Q5.** Effects pixel-filter re-check (current-state "Effects vs pixel filters"):
  needs the effect mappings that `effects` builds and the throwaway scripts are not
  in the repository, so this spec records the follow-up as a gate on `effects`
  close-out (task 13) rather than rebuilding it here.
- **Q6.** Level 16 uses WG = 128. Alternative WG = 256 (16 384 B, zero margin) if
  measurements show level 16 is the bottleneck (unlikely: few domains).


## 13. Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Reflection (redundancy removed): determinism of the blend (R6.6) folds into
Property 6; "constant input is a fixed point" (R6.4) folds into Property 10 with
partition of unity (R7.2); the split rule's two directions (R1.2, R1.3, R2.2, R2.3)
are one property; tiling, canonical order and domain bounds are one property.
Criteria that are shader structure, process rules or measurements are checked by
naga, the oracle, review or the measurement task, not by properties.

All property tests use fast-check, at least 100 runs, images of 32 to 64 pixels per
side (multiples of 16), and are tagged `Feature: adaptive-blocks, Property n: …`.

### Property 1: Leaves tile the image in canonical order

*For any* image whose sides are multiples of `maxRange` and at least `2·maxRange`,
and any valid quadtree parameters, the leaves returned by `encodeQuadtree` cover every
pixel exactly once, each leaf has a size from `minRange` to `maxRange` (powers of two),
sits at an origin that is a multiple of its size, has its domain rectangle inside the
image, and the list is in canonical order.

**Validates: Requirements 1.5, 2.1, 2.8**

### Property 2: The split rule

*For any* image and valid parameters, every leaf above `minRange` has collage RMS at
most the threshold, and every leaf below `maxRange` has a parent block whose best-fit
collage RMS (recomputed with `bestFitBlock`) exceeds the threshold.

**Validates: Requirements 1.2, 1.3, 2.2, 2.3**

### Property 3: Leaves are valid fits at the quantised values

*For any* image and valid parameters, every leaf satisfies |s| ≤ `sMax` < 1 with codes
inside the quantiser ranges, and its `collageRms` equals the RMS of `s·a + o − b`
recomputed from the dequantised codes, the isometry-permuted shrunk domain and the
range pixels, to a relative tolerance of 1e-9.

**Validates: Requirements 2.4, 2.5, 1.4**

### Property 4: Lower thresholds refine higher thresholds

*For any* image and thresholds t₁ ≤ t₂, every leaf of the t₂ tree is a leaf, or a union
of leaves, of the t₁ tree; and with threshold `Infinity` every leaf has size `maxRange`.

**Validates: Requirements 2.6, 1.6**

### Property 5: Fixed size equals the fixed encoder

*For any* image with sides that are multiples of 8 and at least 16, with
`minRange = maxRange = 8`, `encodeQuadtree` returns exactly the transforms of
`encodePlane(plane, 8, params)`.

**Validates: Requirements 2.7, 1.4**

### Property 6: Determinism

*For any* image and parameters, running `encodeQuadtree` twice gives deep-equal
encodings, and running `encodeOverlapped`, `blendWeights` and `decodeOverlapped` twice
gives identical arrays.

**Validates: Requirements 1.7, 6.6**

### Property 7: Mixed-size encodings decode and contract

*For any* quadtree encoding, `toRealTransforms`, `validateTransforms` and
`buildRangeMap` accept it, and decoding with `decodeReal` for n iterations from two
start images gives results whose maximum difference is at most `sMax^n · 255` plus
float tolerance.

**Validates: Requirements 3.1, 3.2**

### Property 8: Shifted planes cover the photo and align the grid

*For any* photo with sides that are multiples of 16 and any grid shift, the shifted
plane has size (W+16)×(H+16), cropping it at the shift returns the photo exactly, and
every leaf of its quadtree encoding has an origin that is a multiple of its size.

**Validates: Requirements 5.1, 5.3, 5.4**

### Property 9: Weights are positive and normalised

*For any* four tilings of a photo and zoom k from 1 to 4, every tent weight is in
(0, 1], and the normalised blend weights are positive and sum to 1 within 1e-6 at every
photo pixel.

**Validates: Requirements 6.1, 6.2**

### Property 10: Blending is a safe average

*For any* four planes and valid blend weights, every blended pixel lies between the
minimum and maximum of its four inputs (within 1e-9 relative); and *for any* plane,
blending four copies of it returns it within 1e-6, so a decode whose four grids agree
is unchanged by the blend.

**Validates: Requirements 6.3, 6.4, 7.2**

### Property 11: Uniform shifted tents sum to a constant

*For any* image size that is a multiple of 16 at least 48, with every grid forced to
uniform 16-blocks (threshold `Infinity`), the unnormalised tent weights of the four
grids sum to the same constant at every pixel away from the outermost 8 pixels.

**Validates: Requirements 6.5**

### Property 12: Shader substitution and workgroup memory

*For any* size in {4, 8, 16}, `searchShaderSource(template, size)` differs from the
template only in the `RANGE` and `WG` declarations, and `workgroupMemoryBytes(size, WG)`
for the size's chosen WG is at most 16 384.

**Validates: Requirements 8.3, 8.6**

### Property 13: Size-generic host fit matches the CPU

*For any* image and any block size in {4, 8, 16}, the host's exact refit and exact scan
of a block (`resolveBlock` over a pool of that size) return the transform `bestFitBlock`
returns, and `epsilonBound` is monotone in its inputs at every size.

**Validates: Requirements 8.9**

### Property 14: The level loop equals the CPU encoder

*For any* image and valid parameters, `runQuadtree` with a per-level search that returns
the CPU's `bestFitBlock` for each pending block returns exactly `encodeQuadtree`'s encoding.

**Validates: Requirements 9.3**

### Property 15: Canonical sort and child ranges

*For any* set of leaves of a valid tiling in any order, `sortCanonical` returns canonical
order and is idempotent; and *for any* set of split blocks, `childRanges` returns four
quadrants per block in Z-order, each inside its parent, together tiling it.

**Validates: Requirements 9.4, 9.5**

### Property 16: Work plans cover the ranges within budget

*For any* range count, domain count, size, dimension limit and budget, `planWork` returns
contiguous dispatches that cover every range exactly once in order, each dimension within
the limit, and each dispatch's estimated work within the budget unless it holds a single range.

**Validates: Requirements 11.1, 11.2**

### Property 17: Overlap limits and blend parameters

*For any* canvas size and zoom, `requiredOverlapLimits` is monotone in each of width,
height and zoom; and *for any* blend parameters, `unpackBlendParams(packBlendParams(p))`
equals `p`.

**Validates: Requirements 12.7, 12.8**
