// downsample.wgsl: full image -> half image (2x2 box average).
//
// Why: the CPU shrinks every 16x16 domain by 2x. When the domain origin is even,
// that equals an 8x8 window of the half image at (dx/2, dy/2) (design D1), so the
// whole image is shrunk ONCE here and every domain becomes a window into it
// (brief section 6.3, pass 1).
//
// Sum order matches downsample2x in src/core/image.ts: ((p00 + p01) + p10) + p11,
// then * 0.25. Pixels are integers 0..255, so every partial sum and the product
// by 0.25 are exact in f32: the result equals the CPU's bit for bit.
//
// Workgroup 8x8 = 64 invocations (well under the 256 limit); one invocation per
// OUTPUT pixel. Bounds check because the half image need not be a multiple of 8.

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
@group(0) @binding(2) var<storage, read_write> half_img: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn downsample(@builtin(global_invocation_id) gid: vec3<u32>) {
  let hw = params.width / 2u;
  let hh = params.height / 2u;
  // Partial workgroups at the right/bottom edge: no barriers here, so an early
  // return is safe.
  if (gid.x >= hw || gid.y >= hh) {
    return;
  }
  let i00 = (gid.y * 2u) * params.width + gid.x * 2u;
  let sum = ((image[i00] + image[i00 + 1u]) + image[i00 + params.width]) + image[i00 + params.width + 1u];
  half_img[gid.y * hw + gid.x] = sum * 0.25;
}
