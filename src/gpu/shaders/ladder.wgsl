// ladder.wgsl: the scale ladder for one output window (effects spec D1, D10, D11, D12).
//
// WHAT IT COMPUTES
//   The image at scale 2k is defined as one application of every block map to the
//   pixel-repeated image at scale k. Averaging a pixel-repeated 2 x 2 group returns the
//   coarse pixel, so ONE fine pixel reads ONE coarse pixel:
//     M_2k(p) = clamp(s * M_k(dx*k + sx, dy*k + sy) + o, 0, 255)
//   Chaining `level` steps from the base image (zoom 1, decoded by decode.wgsl) gives any
//   pixel of the level-L canvas from a single base read. This is a definition, not the
//   converged fixed point (design D1). CPU spec: `ladderPixel`/`ladderView` in
//   src/core/ladder.ts; this shader mirrors them.
//
// SHAPE (D11)
//   One invocation per OUTPUT pixel (out_w x out_h, the window, not the 2^L canvas, so
//   memory is one f32 buffer). Workgroup 8 x 8 = 64 invocations, as decode.wgsl and
//   downsample.wgsl: a multiple of the warp/wave sizes (32 and 64) and well under the
//   256-invocation default limit; the 2-D shape matches the 2-D output so neighbouring
//   invocations read neighbouring cells.
//   NO workgroup memory and NO workgroupBarrier(): every invocation reads only
//   read-only storage buffers and writes exactly one element of `out`. Nothing is shared
//   between invocations, so there is nothing to synchronise and no race (distinct
//   output elements, no read of `out`).
//
// BINDINGS (group 0; words and order in src/gpu/ladderlayout.ts)
//   0 params     uniform, 12 u32 words (11 fields + 1 padding)
//   1 cellMap    one u32 per 4 x 4 cell of the encoding image: index of the covering
//                transform (D12). Cell (cx, cy) of the level-K canvas is at
//                cellMap[(y/(4K)) * cellsPerRow + x/(4K)].
//   2 transforms 24-byte records, same layout as decode.wgsl (rx, ry, size, dx, dy, iso)
//   3 so         vec2<f32> (s, o) per transform; effects rewrite these, not this shader
//   4 base       the decoder's current image, baseW x height f32 in [0, 255]
//   5 out        outW x outH f32
//
// INTEGER-ONLY SAMPLING (D10)
//   Output pixel i maps to the level canvas with
//     x_K = ox + floor((2i + 1) * K * 32 / z64),  K = 2^level, z64 = round(zoom * 64).
//   That is the centre of screen pixel i at scale K. Integers only, so CPU and GPU pick
//   the identical pixel. Largest intermediate (2*4095 + 1) * 1024 * 32 = 2.7e8 < 2^32,
//   so u32 does not overflow for level <= 10 and outW, outH <= 4096.
//
// CHROMA SHIFT (colour spec, design D3)
//   A colour photo is coded as three planes: luma at full size and two chroma planes at HALF
//   the width and height (4:2:0). All three are drawn through the SAME luma window, so ox, oy
//   and z64 are in LUMA canvas units. A chroma plane's level-L canvas is half as wide, and the
//   chroma pixel covering luma pixel c is floor(c / 2). `shift` = 1 applies exactly that:
//     x_K = (ox + floor((2i + 1) * K * 32 / z64)) >> shift
//   and the same for y. A shift is used instead of a divide because the divisor is a power of
//   two (one cheap instruction, exact for unsigned integers). Splitting the division instead
//   (floor(ox / 2) + floor(offset / 2)) would differ by one chroma pixel whenever both are odd,
//   so chroma pairs would misalign on alternate pixels. shift = 0 is the luma plane and every
//   grey image, unchanged. `width`/`height` below are the plane's OWN size, so the edge clamp
//   uses the chroma canvas, not the luma one.

struct LadderParams {
  width: u32,        // encoding image width
  height: u32,       // encoding image height
  level: u32,        // L, 0..10; canvas scale K = 2^L
  ox: u32,           // window origin on the level-L canvas
  oy: u32,
  outW: u32,
  outH: u32,
  z64: u32,          // zoom * 64
  cellsPerRow: u32,  // width / 4
  baseW: u32,        // row length of `base`
  shift: u32,        // 0 = luma window; 1 = half-size chroma plane read at the luma position
  pad1: u32,
}

struct Transform {
  rx: u32,
  ry: u32,
  size: u32,
  dx: u32,
  dy: u32,
  iso: u32,
}

@group(0) @binding(0) var<uniform> params: LadderParams;
@group(0) @binding(1) var<storage, read> cellMap: array<u32>;
@group(0) @binding(2) var<storage, read> transforms: array<Transform>;
@group(0) @binding(3) var<storage, read> so: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read> base: array<f32>;
@group(0) @binding(5) var<storage, read_write> out: array<f32>;

// Largest level. 2^10 = 1024 keeps every coordinate far inside u32 (ladderlayout.ts).
const LEVEL_MAX: u32 = 10u;

// Source coordinate in the n x n shrunk domain for output pixel (x, y) of an n x n range
// block. ANSWER KEY: `isoSourceCoord` in src/gpu/decodelayout.ts (same arms as `sourceCoord`
// in src/core/isometry.ts). m = n - 1 mirrors an axis: m - x.
fn isoSource(iso: u32, x: u32, y: u32, n: u32) -> vec2<u32> {
  let m = n - 1u;
  switch (iso) {
    case 0u: { return vec2<u32>(x, y); }
    case 1u: { return vec2<u32>(y, m - x); }
    case 2u: { return vec2<u32>(m - x, m - y); }
    case 3u: { return vec2<u32>(m - y, x); }
    case 4u: { return vec2<u32>(m - x, y); }
    case 5u: { return vec2<u32>(x, m - y); }
    case 6u: { return vec2<u32>(y, x); }
    default: { return vec2<u32>(m - y, m - x); } // 7
  }
}

@compute @workgroup_size(8, 8, 1)
fn ladder(@builtin(global_invocation_id) gid: vec3<u32>) {
  // The dispatch rounds up to whole 8 x 8 groups, so edge invocations fall outside the
  // window. Return before touching memory.
  if (gid.x >= params.outW || gid.y >= params.outH) {
    return;
  }

  let level = min(params.level, LEVEL_MAX);
  let kTop = 1u << level; // scale K of the level-L canvas

  // D10: screen pixel -> level-L canvas pixel. CONTRACT (shared with core ladderView):
  // a sampled coordinate past the canvas edge clamps to the last canvas pixel, so a
  // window that overhangs never reads outside the buffers. core ladderPixel itself
  // throws RangeError for direct out-of-range calls; ladderView clamps before calling it.
  let cw = params.width * kTop;
  let ch = params.height * kTop;
  // shift (0 or 1) halves the LUMA coordinate for a chroma plane before the clamp (see
  // CHROMA SHIFT above); the clamp uses this plane's own canvas size.
  var cx = min((params.ox + ((2u * gid.x + 1u) * kTop * 32u) / params.z64) >> params.shift, cw - 1u);
  var cy = min((params.oy + ((2u * gid.y + 1u) * kTop * 32u) / params.z64) >> params.shift, ch - 1u);

  // Walk DOWN from level L to 1. At level l the fine scale is K = 2^l and the coarse
  // scale k = K / 2. Find the block covering (cx, cy), remember its (s, o), and move to
  // the coarse pixel it reads. A fixed private array (10 pairs) holds the pairs because
  // the fold back up must run in the opposite order.
  var sos: array<vec2<f32>, 10>;
  var count = 0u;
  for (var l = level; l >= 1u; l = l - 1u) {
    let K = 1u << l;
    let k = K >> 1u;
    let cell = (cy / (4u * K)) * params.cellsPerRow + cx / (4u * K);
    let ti = cellMap[cell];
    let t = transforms[ti];
    let n = t.size * K;
    let src = isoSource(t.iso, cx - t.rx * K, cy - t.ry * K, n);
    sos[count] = so[ti];
    count = count + 1u;
    cx = t.dx * k + src.x;
    cy = t.dy * k + src.y;
  }

  var v = base[cy * params.baseW + cx];

  // Fold UP: v = clamp(s * v + o, 0, 255) once per level, deepest (coarsest) step first.
  // The clamp is non-linear, so the levels cannot be pre-composed into one (s, o).
  for (var i = count; i >= 1u; i = i - 1u) {
    let p = sos[i - 1u];
    v = clamp(p.x * v + p.y, 0.0, 255.0);
  }

  out[gid.y * params.outW + gid.x] = v;
}
