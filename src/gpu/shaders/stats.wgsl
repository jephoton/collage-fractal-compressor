// stats.wgsl: per-block mean and centred sum of squares (brief section 6.3 pass 2,
// design D3).
//
//   domain_stats: for every domain d, over its 8x8 window of the half image:
//                   domainStats[d] = (mean_a, Saa_c)
//   range_stats : for every 8x8 range block r of the full image:
//                   rangeStats[r]  = (mean_b, Sbb_c)
//
// Why centred: Saa_c = sum (a - mean)^2 is computed from deviations, not as
// sum a^2 - n*mean^2. The raw form subtracts two numbers of about 4e6 and loses
// most f32 digits (brief section 5.2, design D3). The deviation form has no
// such cancellation.
//
// Why these two live in separate buffers from the search: Sa, Sa^2 do not depend
// on the isometry and Sb, Sb^2 do not depend on the domain, so they are computed
// once here, not inside the search inner loop, where only the cross-sum remains.
//
// Accumulation order is fixed so src/gpu/fitmirror.ts (centredStatsF32) is a
// faithful model: pixels j = 0..63 in raster order of the 8x8 block;
//   pass 1: sum += x_j                      (j order, from 0)
//           mean = sum / 64                 (exact: power of two)
//   pass 2: d = x_j - mean
//           sq += d * d                     (j order, from 0)
// A constant block has sum = 64v (exact in f32, v <= 255), so mean = v exactly,
// every d is 0 and Saa_c is exactly 0.
//
// One invocation per block, 64 per workgroup. No workgroup memory and no
// barriers: each block is independent, so there is nothing to share.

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
  pad0: u32,
  pad1: u32,
  pad2: u32,
  pad3: u32,
  pad4: u32,
  pad5: u32,
}

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> image: array<f32>;
@group(0) @binding(2) var<storage, read> half_img: array<f32>;
@group(0) @binding(3) var<storage, read_write> domainStats: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read_write> rangeStats: array<vec2<f32>>;

@compute @workgroup_size(64, 1, 1)
fn domain_stats(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(num_workgroups) nwg: vec3<u32>,
) {
  // 2D dispatch: x covers nwg.x * 64 blocks per row of workgroups.
  let d = gid.y * (nwg.x * 64u) + gid.x;
  if (d >= params.domainCols * params.domainRows) {
    return;
  }
  // Domain origin in the full image is (col*stride, row*stride), always even
  // (host rejects odd strides), so its half-image window starts at origin / 2.
  let hw = params.width / 2u;
  let hx = ((d % params.domainCols) * params.stride) / 2u;
  let hy = ((d / params.domainCols) * params.stride) / 2u;

  var sum = 0.0;
  for (var j = 0u; j < 64u; j = j + 1u) {
    sum = sum + half_img[(hy + j / 8u) * hw + hx + (j % 8u)];
  }
  let mean = sum / 64.0;
  var sq = 0.0;
  for (var j = 0u; j < 64u; j = j + 1u) {
    let dev = half_img[(hy + j / 8u) * hw + hx + (j % 8u)] - mean;
    sq = sq + dev * dev;
  }
  domainStats[d] = vec2<f32>(mean, sq);
}

@compute @workgroup_size(64, 1, 1)
fn range_stats(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(num_workgroups) nwg: vec3<u32>,
) {
  let r = gid.y * (nwg.x * 64u) + gid.x;
  if (r >= params.rangeCount) {
    return;
  }
  let cols = params.width / 8u;
  let rx = (r % cols) * 8u;
  let ry = (r / cols) * 8u;

  var sum = 0.0;
  for (var j = 0u; j < 64u; j = j + 1u) {
    sum = sum + image[(ry + j / 8u) * params.width + rx + (j % 8u)];
  }
  let mean = sum / 64.0;
  var sq = 0.0;
  for (var j = 0u; j < 64u; j = j + 1u) {
    let dev = image[(ry + j / 8u) * params.width + rx + (j % 8u)] - mean;
    sq = sq + dev * dev;
  }
  rangeStats[r] = vec2<f32>(mean, sq);
}
