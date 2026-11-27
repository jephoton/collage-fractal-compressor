// blend.wgsl: blend the four overlapped-grid decodes into one image
// (adaptive-blocks design D10, D11, section 4.4).
//
// WHAT IT DOES
//   The overlapped encoder codes the photo on four grids shifted by half a
//   16-pixel cell (see src/core/overlap.ts). Each grid is decoded to its own
//   padded image. This pass takes the four decoded images and, for every pixel
//   of the output (the photo canvas at zoom k), computes the weighted average
//       out = sum_g  w_g * image_g[pixel + offset_g]
//   with weights already normalised on the host (core blendWeights: tent
//   weights that fall to zero towards a grid's block borders, divided by their
//   sum so the four weights add up to 1 at every pixel).
//
// INPUTS
//   binding 0  params (uniform): outW, outH (output size in pixels at zoom k),
//              the padded width of the four images (they all have the same
//              size), and per grid the crop offset (ox_g, oy_g).
//   binding 1-4  img0..img3 (read-only f32): the four decoded padded images,
//              raster order, one f32 per pixel (a single plane).
//   binding 5  weights (read-only f32): one buffer of 4 * outW * outH floats,
//              plane g at weights[g * outW * outH + y * outW + x].
// OUTPUT
//   binding 6  out (read-write f32): outW * outH floats, raster order.
//
// CROP OFFSET
//   Grid g is the photo shifted by (sx_g, sy_g) and padded, so the photo pixel
//   (x, y) at zoom k sits at (x + ox_g, y + oy_g) in the padded image of grid g,
//   where (ox_g, oy_g) = k * shift_g (the grid shift L of design D9, as in core
//   decodeOverlapped, which crops at L * k) is computed on the host in output
//   pixels. This shader only adds the offsets; it knows nothing about shifts.
//   The padded images are larger than the output, so every offset read is in
//   range when the host's offsets are right; the bounds check below guards the
//   output only.
//
// WHY NO WORKGROUP MEMORY AND NO BARRIERS
//   Every output pixel needs exactly four input reads and four weight reads
//   and shares nothing with its neighbours: no value is read by two invocations
//   of a workgroup in a way that staging in workgroup memory would speed up,
//   and no invocation depends on another's result. So there is nothing to
//   synchronise and no barrier appears in this file.
//
// DISPATCH SHAPE
//   One invocation per output pixel. Workgroups are 8 x 8 = 64 invocations, so
//   the host dispatches ceil(outW / 8) x ceil(outH / 8) workgroups; invocations
//   past the right or bottom edge return at once (partial workgroups).

struct BlendParams {
  outW: u32,
  outH: u32,
  // Width of each padded decoded image (all four are the same size).
  srcW: u32,
  pad0: u32,
  // Crop offset per grid, in output pixels: (ox, oy) of grid 0..3.
  off0: vec2<u32>,
  off1: vec2<u32>,
  off2: vec2<u32>,
  off3: vec2<u32>,
}

@group(0) @binding(0) var<uniform> params: BlendParams;
@group(0) @binding(1) var<storage, read> img0: array<f32>;
@group(0) @binding(2) var<storage, read> img1: array<f32>;
@group(0) @binding(3) var<storage, read> img2: array<f32>;
@group(0) @binding(4) var<storage, read> img3: array<f32>;
@group(0) @binding(5) var<storage, read> weights: array<f32>;
@group(0) @binding(6) var<storage, read_write> out: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn blend(@builtin(global_invocation_id) gid: vec3<u32>) {
  // Partial workgroups at the right and bottom edge: no barrier in this
  // shader, so an early return cannot break uniform control flow.
  if (gid.x >= params.outW || gid.y >= params.outH) {
    return;
  }
  let i = gid.y * params.outW + gid.x;
  let plane = params.outW * params.outH;

  let p0 = (gid.y + params.off0.y) * params.srcW + gid.x + params.off0.x;
  let p1 = (gid.y + params.off1.y) * params.srcW + gid.x + params.off1.x;
  let p2 = (gid.y + params.off2.y) * params.srcW + gid.x + params.off2.x;
  let p3 = (gid.y + params.off3.y) * params.srcW + gid.x + params.off3.x;

  // Fixed order of the four terms (grid 0 first) so the sum is deterministic.
  var v = weights[i] * img0[p0];
  v = v + weights[plane + i] * img1[p1];
  v = v + weights[2u * plane + i] * img2[p2];
  v = v + weights[3u * plane + i] * img3[p3];
  out[i] = v;
}
