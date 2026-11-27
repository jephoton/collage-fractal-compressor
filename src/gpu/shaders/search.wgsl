// search.wgsl: the encoder's search kernel (brief section 6.3 pass 3, design D4, D11;
// adaptive-blocks design D6).
//
// RANGE AND WG: ONE SHADER FOR BLOCK SIZES 16, 8 AND 4 (adaptive-blocks D6)
//   The quadtree encoder searches blocks of 16, 8 and 4 pixels. Instead of three
//   shaders there is one text with two constants, RANGE (block side in pixels)
//   and WG (workgroup size). The host (searchShaderSource in qtlayout.ts)
//   replaces exactly the two declarations `const RANGE: u32 = 8u;` and
//   `const WG: u32 = 256u;` before compiling, so keep those two lines in that
//   exact form, each at the start of a line. Everything else is derived:
//   N_PIX = RANGE * RANGE, the domain window is RANGE x RANGE in the half image
//   (so RANGE*2 pixels of the full image), bCopies holds 8 * N_PIX floats, the
//   reduction arrays hold WG * 4 entries, the load loop strides by WG and the
//   tree reduction starts at WG / 2.
//   Why WG is not always 256: workgroup memory is 8 * RANGE^2 * 4 B (bCopies)
//   + WG * 4 * 8 B (reduction). At RANGE 16 the copies alone are 8 192 B, and
//   WG = 256 would make the total exactly 16 384 B, the whole default limit with
//   no margin. WG = 128 gives 12 288 B (75 %). Size 16 has only a few hundred
//   domains per block, so 128 invocations are enough parallelism; the walk below
//   simply gives each invocation about twice as many domains. At RANGE 8 (WG 256,
//   10 240 B) and RANGE 4 (WG 256, 8 704 B) the 8x8 path is exactly the shader it
//   was before this generalisation.
//
// RANGE LIST (adaptive-blocks D6)
//   Which blocks to search is no longer implied by the raster order. Binding 8
//   (rangeList) holds a list with one vec2<u32> (rx, ry), the origin in the full image, per
//   block of this level. The workgroup's list index r selects the block, and the
//   per-block inputs and outputs are indexed by that same r: rangeStats[r] and
//   results[2r], results[2r+1]. A level then searches only the blocks that were
//   split from the level above.
//
// WHAT IT DOES
//   For one RANGE x RANGE range block b, try every domain d (a RANGE x RANGE
//   window of the half image, already shrunk 2x) under every one of the 8
//   isometries k. For each
//   (d, k) pair fit s and o, quantise them, and compute the error E. Return the
//   4 pairs with the smallest E ("finalists") for that range block.
//
// WHY 4 FINALISTS AND NOT ONE WINNER (design D11)
//   E is computed in f32. Even with centred moments it cancels terms of about
//   1e5, so an f32 E can be off by a fraction of a grey level squared. Two
//   candidates whose true errors differ by less than that can swap places, so
//   the f32 argmin is not trustworthy as THE winner. The kernel therefore only
//   ranks. The host re-fits each finalist in f64 with fit() from src/core, picks
//   the real best with the CPU's rule, and checks a bound epsilon on the f32
//   error to prove that no candidate outside the 4 could have beaten them. Blocks
//   where it cannot prove that ("unresolved") are searched exactly on the host.
//   So the kernel's job is: never lose a candidate that could be the best.
//
// DISPATCH SHAPE
//   One workgroup per range block. A workgroup has WG invocations: 256 invocations
//   at sizes 8 and 4 (128 at size 16, see RANGE AND WG). 256 is the
//   largest workgroup the WebGPU default limits guarantee
//   (maxComputeInvocationsPerWorkgroup), and a larger workgroup hides memory
//   latency better and shares the 8 range copies among more invocations. Each
//   invocation handles every WG-th domain (see the domain walk).
//   The range index of a workgroup is
//       r = dispatch.offset + workgroup_id.y * num_workgroups.x + workgroup_id.x
//   The host may split the ranges over several dispatches (one 2D grid each, to
//   stay under 65535 workgroups per dimension and under the Windows GPU
//   watchdog). `num_workgroups.x` is the width of THIS dispatch: the last
//   dispatch can be narrower than the others, so a width shared by all
//   dispatches would be wrong.
//
// WORKGROUP MEMORY (the 16 KB default limit; design D4, buffers.ts
// workgroupMemoryBytes(8, 256); figures below are for RANGE 8, WG 256)
//   bCopies : array<f32, 512>   8 copies x 64 pixels x 4 B        =  2 048 B
//   redErr  : array<f32, 1024>  256 invocations x 4 finalists x 4 B =  4 096 B
//   redKey  : array<u32, 1024>  256 invocations x 4 finalists x 4 B =  4 096 B
//   total                                                           = 10 240 B
//   of 16 384 B available: about 6 KB spare. Other sizes: RANGE 4, WG 256 is
//   512 + 8 192 = 8 704 B; RANGE 16, WG 128 is 8 192 + 4 096 = 12 288 B.
//   Slot layout of redErr / redKey: invocation i owns indices 4*i .. 4*i+3, a
//   list of 4 candidates sorted best first. Unused entries hold the sentinel
//   (err = FLT_MAX, key = 0xFFFFFFFF), which is worse than any real candidate.
//
// CENTRED MOMENTS, AND WHY ONLY ONE SUM IS IN THE INNER LOOP
//   Write a' = a - mean(a) and b' = b - mean(b). The least-squares fit then needs
//     Saa_c = sum a'^2     (per domain, depends on nothing else)
//     Sbb_c = sum b'^2     (per range block, depends on nothing else)
//     Sab_c = sum a'*b'    (depends on the domain, the isometry and the range)
//   stats.wgsl computed Saa_c and the means once per domain, and Sbb_c and the
//   mean once per range block, so only the cross sum Sab_c has to be evaluated for
//   each of the 8 x (number of domains) pairs. That is the whole inner loop.
//   Why centred and not the raw sums Sa, Sb, Saa, Sab used in src/core/fit.ts:
//   the raw error formula subtracts terms of about 4e6, which in f32 (7 digits)
//   leaves almost nothing. Centred sums are small numbers of the size of the real
//   error, so the f32 estimate is much closer to the truth (and the bound epsilon
//   that the host uses stays small). Mathematically it is the same E.
//
// WHY THE RANGE BLOCK IS STORED 8 TIMES (design D2)
//   The CPU permutes the domain pixels with the isometry:
//       Sab = sum_i  shrunk[map_k[i]] * b[i]
//   Substituting j = map_k[i] gives the same sum with the permutation moved onto
//   the range block:
//       Sab = sum_j  shrunk[j] * b[inv_k[j]]
//   So the kernel builds 8 permuted copies of the (centred) range block, one per
//   isometry k, in workgroup memory. Then each domain pixel a'_j is read from
//   memory ONCE and multiplied with 8 values bCopies[k*N_PIX + j], giving the 8
//   cross sums at the cost of one domain read. The permutation tables come from
//   src/core/isometry.ts (inverseMap), uploaded in invMaps, so no isometry
//   formula is written by hand in this file.
//
// WHY THE bCopies READS ARE BROADCASTS
//   In the inner loop every invocation of the workgroup reads bCopies[k*N_PIX + j]
//   with the same k and j at the same moment, i.e. the same address. A read of
//   one address by all lanes is served as a broadcast with no bank conflict, so
//   the 8 reads per domain pixel are cheap. The domain pixels, which differ per
//   invocation, come from global memory.
//
// TIES (design D5)
//   A candidate is (err, key) with key = domainIndex * 8 + iso. Candidate x is
//   better than y when x.err < y.err, or the errors are equal and x.key < y.key
//   (the lower domain index wins, then the lower isometry). That is a strict
//   total order, so the reduction below gives the same answer however the work is
//   divided, and it matches the CPU rule "scan ascending, replace only on a
//   strictly smaller error". src/gpu/candidate.ts mirrors every step in
//   TypeScript (better, insertTopK, mergeTopK, reduceHalvingTopK).
//
// The f32 fit below follows src/gpu/fitmirror.ts (fitFromCentredStatsF32)
// operation by operation.

struct Params {
  width: u32,
  height: u32,
  stride: u32,
  rangeCount: u32,
  domainCols: u32,
  domainRows: u32,
  sBits: u32,
  oBits: u32,
  dispatchX: u32,
  sMax: f32,
  // Block size of this level (word 10, formerly pad0). The shader uses the
  // substituted RANGE constant; the field lets the host and tests check them.
  rangeSize: u32,
  pad1: u32,
  pad2: u32,
  pad3: u32,
  pad4: u32,
  pad5: u32,
}

struct Dispatch {
  offset: u32,
  count: u32,
  pad0: u32,
  pad1: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> image: array<f32>;
@group(0) @binding(2) var<storage, read> half_img: array<f32>;
// (mean_a, Saa_c) per domain, CPU domain order.
@group(0) @binding(3) var<storage, read> domainStats: array<vec2<f32>>;
// (mean_b, Sbb_c) per range block, in range-list order.
@group(0) @binding(4) var<storage, read> rangeStats: array<vec2<f32>>;
// invMaps[k*N_PIX + j]: source index in the range block for copy k at position j.
@group(0) @binding(5) var<storage, read> invMaps: array<u32>;
// Two vec4<u32> per range block (32 B): (key0, err0 bits, key1, err1 bits),
// (key2, err2 bits, key3, err3 bits), best first.
@group(0) @binding(6) var<storage, read_write> results: array<vec4<u32>>;
@group(0) @binding(7) var<uniform> dispatch: Dispatch;
// Range list: (rx, ry) origin in the full image of each block of this level
// (the 7th storage buffer of this stage; the other six are bindings 1 to 6).
@group(0) @binding(8) var<storage, read> rangeList: array<vec2<u32>>;

// Substituted by the host (see RANGE AND WG); keep these two lines exactly as is.
const RANGE: u32 = 8u;
const WG: u32 = 256u;
const TOPK: u32 = 4u;
// Pixels per block, and the o range of DEFAULT_QUANT (host rejects other values).
const N_PIX: u32 = RANGE * RANGE;
const O_ABS_MAX: f32 = 255.0;
// The error of an empty slot. WGSL cannot write +infinity as a constant, so use
// the largest finite f32; every real error is far below it, and an empty slot is
// recognised by its key anyway.
const FLT_MAX: f32 = 3.4028234e38;
const SENTINEL_KEY: u32 = 0xffffffffu;

// 8 centred copies of this range block (see "WHY THE RANGE BLOCK IS STORED 8 TIMES").
var<workgroup> bCopies: array<f32, 8 * N_PIX>;
// Per-invocation sorted top-4 lists, 4 slots per invocation (see the memory table).
var<workgroup> redErr: array<f32, 4 * WG>;
var<workgroup> redKey: array<u32, 4 * WG>;

// Per-invocation (register) state, shared by the helper functions below.
var<private> topErr: array<f32, 4>;
var<private> topKey: array<u32, 4>;
var<private> mrgErr: array<f32, 4>;
var<private> mrgKey: array<u32, 4>;
var<private> sLevels: f32;
var<private> oLevels: f32;

// True when candidate (ea, ka) is strictly better than (eb, kb): smaller error,
// or equal error and the lower key (lower domain index, then lower isometry).
fn better(ea: f32, ka: u32, eb: f32, kb: u32) -> bool {
  return ea < eb || (ea == eb && ka < kb);
}

// Insert a candidate into this invocation's sorted top-4 list (topErr / topKey,
// best first). A candidate that is not better than the current 4th is dropped;
// otherwise worse entries shift down one place and the candidate takes its slot.
// Mirrors insertTopK in candidate.ts.
fn insert_candidate(err: f32, key: u32) {
  if (!better(err, key, topErr[3], topKey[3])) {
    return;
  }
  var i = 3u;
  loop {
    if (i == 0u) {
      break;
    }
    if (!better(err, key, topErr[i - 1u], topKey[i - 1u])) {
      break;
    }
    topErr[i] = topErr[i - 1u];
    topKey[i] = topKey[i - 1u];
    i = i - 1u;
  }
  topErr[i] = err;
  topKey[i] = key;
}

// Merge the sorted 4-lists in slots `a` and `b` of redErr / redKey (each given as
// the index of its first entry) into slot `a`: two cursors i and j, take the better
// head four times. The result is the best 4 of the 8 entries, still sorted.
// i + j equals the number of entries taken so far, so before each of the 4 takes
// i and j are both at most 3 and never read past a list. Mirrors mergeTopK.
// Only invocations that own slot `a` call this, and slot `b` is read-only during a
// reduction step, so nothing else touches the entries being written.
fn merge_slots(a: u32, b: u32) {
  var i = 0u;
  var j = 0u;
  for (var n = 0u; n < TOPK; n = n + 1u) {
    if (better(redErr[b + j], redKey[b + j], redErr[a + i], redKey[a + i])) {
      mrgErr[n] = redErr[b + j];
      mrgKey[n] = redKey[b + j];
      j = j + 1u;
    } else {
      mrgErr[n] = redErr[a + i];
      mrgKey[n] = redKey[a + i];
      i = i + 1u;
    }
  }
  // Write back only after all 4 are chosen, because slot `a` was being read.
  for (var n = 0u; n < TOPK; n = n + 1u) {
    redErr[a + n] = mrgErr[n];
    redKey[a + n] = mrgKey[n];
  }
}

// Quantisation code for x over [-absMax, +absMax] with `levels` steps, exactly as
// fit.ts quantiseS / quantiseO: clamp, map to [0, 1], round half up. The rounding
// is floor(t * levels + 0.5), NOT WGSL round() (which rounds half to even and
// would disagree with Math.round on exact halves). After the clamp t >= 0, so
// floor(x + 0.5) equals Math.round(x).
fn quant_code(x: f32, absMax: f32, levels: f32) -> f32 {
  let c = clamp(x, -absMax, absMax);
  let t = (c + absMax) / (2.0 * absMax);
  return floor(t * levels + 0.5);
}

// Inverse of quant_code: the value a code stands for.
fn dequant(code: f32, absMax: f32, levels: f32) -> f32 {
  return (code / levels) * (2.0 * absMax) - absMax;
}

// f32 error of one (domain, iso) pair at the QUANTISED s and o, from centred
// statistics. The codes feed E only; they are not returned (the host recomputes
// them exactly). Steps follow fitFromCentredStatsF32 in fitmirror.ts:
//   s* = Sab_c / Saa_c        (flat domain, Saa_c = 0: s* = 0, which quantises to
//                              the middle code (16 at sBits = 5), as in fit.ts; no special case for s)
//   s  = dequant(quant(s*))   (clamped to +-sMax < 1: contraction)
//   o  = dequant(quant(mean_b - s * mean_a))
//   delta = s*mean_a + o - mean_b          (what the rounding of o leaves over)
//   E  = Sbb_c - 2 s Sab_c + s^2 Saa_c + N_PIX delta^2
fn candidate_error(sab: f32, meanA: f32, saaC: f32, meanB: f32, sbbC: f32) -> f32 {
  var sStar = 0.0;
  if (saaC != 0.0) {
    sStar = sab / saaC;
  }
  let s = dequant(quant_code(sStar, params.sMax, sLevels), params.sMax, sLevels);
  let oGiven = meanB - s * meanA;
  let o = dequant(quant_code(oGiven, O_ABS_MAX, oLevels), O_ABS_MAX, oLevels);
  let delta = (s * meanA + o) - meanB;
  let t1 = sbbC - (2.0 * s) * sab;
  let t2 = t1 + (s * s) * saaC;
  return t2 + f32(N_PIX) * (delta * delta);
}

@compute @workgroup_size(WG, 1, 1)
fn search(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(num_workgroups) nwg: vec3<u32>,
  @builtin(local_invocation_index) lid: u32,
) {
  // Which range block this workgroup handles (see DISPATCH SHAPE).
  let r = dispatch.offset + wid.y * nwg.x + wid.x;
  // Workgroups past the END OF THIS DISPATCH do nothing. The test is against
  // offset + count, not only against params.rangeCount: the tail of a shorter
  // dispatch has indices that are still below rangeCount and belong to the next
  // dispatch, which must not be written here. This return is before every
  // barrier and its condition is the same for all WG invocations (it depends
  // only on the workgroup id, the grid size and a uniform), so either the whole
  // workgroup leaves or none does; barriers stay in uniform control flow.
  if (r >= dispatch.offset + dispatch.count) {
    return;
  }

  sLevels = f32((1u << params.sBits) - 1u);
  oLevels = f32((1u << params.oBits) - 1u);

  // Block origin from the range list (D6), not from the raster index.
  let origin = rangeList[r];
  let rx = origin.x;
  let ry = origin.y;
  let meanB = rangeStats[r].x;
  let sbbC = rangeStats[r].y;

  // LOAD PHASE: bCopies has 8 * N_PIX entries (512 at RANGE 8) and the workgroup
  // has WG invocations, so each invocation writes 8 * N_PIX / WG of them (2 at
  // RANGE 8; 8 at RANGE 16 with WG 128; 2 at RANGE 4 where N_PIX = 16, WG = 256:
  // 128 entries, so half the invocations write one). Entry idx = k*N_PIX + j
  // is the range pixel invMaps[idx] minus the block mean, i.e. the centred
  // permuted copy k at position j. The loop strides by WG and has no barrier inside.
  for (var idx = lid; idx < 8u * N_PIX; idx = idx + WG) {
    let src = invMaps[idx];
    bCopies[idx] = image[(ry + src / RANGE) * params.width + rx + (src % RANGE)] - meanB;
  }
  // BARRIER 1: all 8 * N_PIX bCopies entries must be written before any invocation
  // reads them in the domain walk. Without it a fast invocation would multiply
  // domain pixels with entries another invocation has not stored yet (zeros or
  // stale values) and the cross sums would be wrong.
  workgroupBarrier();

  for (var t = 0u; t < TOPK; t = t + 1u) {
    topErr[t] = FLT_MAX;
    topKey[t] = SENTINEL_KEY;
  }

  // DOMAIN WALK: invocation lid takes domains lid, lid + WG, lid + 2 WG, ... in
  // ascending order (so, within one invocation, ties between equal errors are
  // met in ascending key order, as on the CPU). Consecutive invocations take
  // consecutive domains, so neighbouring lanes read nearby (not adjacent)
  // addresses, a few floats apart (the domain stride of the level, halved in the half image); cache lines are partly shared.
  // The reads are not coalesced.
  let nDomains = params.domainCols * params.domainRows;
  let hw = params.width / 2u;
  for (var d = lid; d < nDomains; d = d + WG) {
    // Domain origin in the full image is (col*stride, row*stride), always even
    // (the host rejects odd strides), so its window in the half image starts at
    // origin / 2 (design D1).
    let hx = ((d % params.domainCols) * params.stride) / 2u;
    let hy = ((d / params.domainCols) * params.stride) / 2u;
    let meanA = domainStats[d].x;
    let saaC = domainStats[d].y;

    // 8 running cross sums, one per isometry, each accumulated in pixel order
    // j = 0..N_PIX-1 from zero (the order fitmirror.ts models).
    var acc = array<f32, 8>();
    for (var j = 0u; j < N_PIX; j = j + 1u) {
      // Each domain pixel is read from memory ONCE, centred once, and used for
      // all 8 isometries.
      let a = half_img[(hy + j / RANGE) * hw + hx + (j % RANGE)] - meanA;
      for (var k = 0u; k < 8u; k = k + 1u) {
        acc[k] = acc[k] + a * bCopies[k * N_PIX + j];
      }
    }
    for (var k = 0u; k < 8u; k = k + 1u) {
      insert_candidate(candidate_error(acc[k], meanA, saaC, meanB, sbbC), d * 8u + k);
    }
  }

  // Publish this invocation's sorted top-4 in its own 4 slots.
  for (var t = 0u; t < TOPK; t = t + 1u) {
    redErr[lid * TOPK + t] = topErr[t];
    redKey[lid * TOPK + t] = topKey[t];
  }
  // BARRIER 2: all WG lists must be in redErr / redKey before the reduction
  // starts reading other invocations' slots. Without it the first merge could
  // read a list that has not been written yet.
  workgroupBarrier();

  // TREE REDUCTION OF THE TOP-4 LISTS (halving pattern: the number of live
  // slots halves each step). Step s = WG/2, ..., 2, 1 (128 .. 1 at WG 256): invocation
  // lid < s merges its own list (slot lid) with the list of invocation lid + s
  // (slot lid + s) and keeps the best 4 in slot lid. After the step with s, only
  // slots 0..s-1 hold live lists; after s = 1, slot 0 holds the best 4 of all
  // WG x 4 candidates. Within a step the slots written (lid < s) and the slots
  // read from other invocations (lid + s >= s) are disjoint, so no invocation
  // reads what another writes in the same step. WG is a power of two (256 or
  // 128), so halving from WG / 2 reaches every slot.
  for (var s = WG / 2u; s > 0u; s = s / 2u) {
    if (lid < s) {
      merge_slots(lid * TOPK, (lid + s) * TOPK);
    }
    // BARRIER 3 (once per step): this step's merges must be finished before the
    // next step reads those slots as its inputs. (After the last step it is not
    // strictly needed: invocation 0 wrote slot 0 and alone reads it.) Without it a merge could consume a
    // half-written list. It is outside the `if (lid < s)` on purpose: a barrier
    // inside a branch that only some invocations take is not allowed.
    workgroupBarrier();
  }

  // Invocation 0 writes the 4 finalists, best first: 32 bytes per range block,
  // (key, error bits) x 4. Error bits are the f32 error reinterpreted as u32.
  if (lid == 0u) {
    results[2u * r] = vec4<u32>(redKey[0], bitcast<u32>(redErr[0]), redKey[1], bitcast<u32>(redErr[1]));
    results[2u * r + 1u] = vec4<u32>(redKey[2], bitcast<u32>(redErr[2]), redKey[3], bitcast<u32>(redErr[3]));
  }
}
