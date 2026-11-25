// decode.wgsl: one decode iteration, one invocation per OUTPUT pixel.
//
// AUTHOR-OWNED (learning exercise L4, docs/learning/track.md). The bindings,
// the entry-point signature and this comment are written; the BODY of
// decode_step is yours. The host code (src/gpu/decoder.ts) already runs this
// shader, so as soon as the body exists the /selftest decode cases switch from
// WAITING to a real GPU-vs-CPU comparison.
//
// WHAT ONE INVOCATION DOES
//   One invocation computes ONE pixel of `next` for ONE iteration. The host
//   dispatches ceil(canvasW / 8) x ceil(canvasH / 8) workgroups of 8x8
//   invocations, once per iteration. So gid.x is the column and gid.y the row
//   of the output pixel, on the canvas (the encoding size times zoom).
//   You did the same job on the CPU in L2, but there you looped over transforms
//   and wrote each range block (a scatter). Here every pixel looks up its own
//   transform and reads what it needs (a gather).
//
// BINDINGS (group 0). Image buffers are row-major: index = y * canvasW + x.
//   0  params     uniform, DecodeParams, 16 bytes (4 x u32). Host writes it, the
//                 shader reads it.
//                   canvasW, canvasH   canvas size in pixels (encoding size * zoom)
//                   zoom               integer k >= 1
//                   transformCount     number of transforms (you may ignore it)
//   1  rangeMap   storage, read, array<u32>, one entry per canvas pixel: the
//                 INDEX of the transform whose range block covers that pixel at
//                 this zoom. Host builds it (buildRangeMap in
//                 src/gpu/decodelayout.ts) when zoom or geometry changes.
//   2  transforms storage, read, array<Transform>, 24 bytes per element
//                 (6 x u32: rx, ry, size, dx, dy, iso). Host writes it. All
//                 values are in ORIGINAL-IMAGE units (see UNITS below). iso is
//                 0..7, numbered as in src/core/isometry.ts.
//   3  so         storage, read, array<vec2<f32>>, 8 bytes per element, indexed
//                 by the same transform index. x = s (contrast), y = o (offset),
//                 real numbers in grey levels. Kept apart from the geometry so
//                 the host can rewrite just this buffer when a slider moves.
//   4  prev       storage, read, array<f32>, canvas-sized, values in [0, 255].
//                 The image BEFORE this iteration. Only read here.
//   5  next       storage, read_write, array<f32>, canvas-sized. The image
//                 AFTER this iteration. Only written here.
//   prev and next are two buffers the host swaps after every iteration
//   (ping-pong, two bind groups). Why two: an invocation reads a 2x2 block of
//   prev that its neighbours also read, so writing in place would let some
//   pixels see new values and others old ones. Reading a frozen prev and
//   writing next is also why no workgroupBarrier() is needed: no invocation
//   ever reads anything another invocation of the same pass writes. Each
//   iteration is a separate compute pass, which makes the previous pass's
//   writes visible.
//
// UNITS
//   Geometry in `transforms` is in original-image units, so it does not change
//   when the zoom changes. At zoom k, multiply by k:
//     range block edge   = size * zoom      at canvas (rx * zoom, ry * zoom)
//     domain edge        = 2 * size * zoom  at canvas (dx * zoom, dy * zoom)
//   The domain is twice the range edge; shrinking it 2x (averaging 2x2 pixels
//   of prev) gives a block the same size as the range block.
//
// THE STEPS, in order (write them yourself)
//   1. Bounds check, then find the transform: read rangeMap at this pixel and
//      use that index for `transforms` and `so`.
//   2. Local position of the pixel inside its range block (canvas pixel minus
//      the scaled range origin). The block edge is n = size * zoom.
//   3. Map that local position through the isometry iso to the position it
//      reads in the SHRUNK domain (same n by n size). The coordinate maths is
//      sourceCoord in src/core/isometry.ts. Its tested mirror,
//      isoSourceCoord(iso, x, y, n) in src/gpu/decodelayout.ts, is the answer
//      key to compare your formulas with.
//   4. Average the 2x2 block of prev under that shrunk-domain pixel (the
//      domain pixel at 2*sx, 2*sy relative to the scaled domain origin).
//   5. Compute s * v + o with s and o from `so`.
//   6. Clamp to [0, 255].
//   7. Store in next at this pixel's own index.
//
// RULES
//   - EVERY pixel of `next` must be written, every iteration. The host fills
//     `next` with -1 before the first step. If any pixel keeps -1, the host
//     decides the body is incomplete (the page shows WAITING). A complete body
//     leaves no -1 anywhere.
//   - The canvas size need not be a multiple of 8, so some invocations of the
//     edge workgroups fall outside the canvas: do a bounds check on
//     global_invocation_id and return early (see downsample.wgsl for the
//     pattern). An early return is safe here because there is no barrier.
//
// CONCEPTS YOU WILL MEET (L4)
//   @builtin(global_invocation_id), the bounds check for partial workgroups,
//   storage buffers (array<f32>, array<u32>, a struct array), ping-pong bind
//   groups, and why this kernel needs no workgroup memory and no barriers.
//
// HOW TO CHECK PROGRESS
//   pnpm shaders:check   naga validates the syntax and types of this file.
//   pnpm test:gpu        /selftest decodes on the GPU and on the CPU and
//                        compares them (limit 1 grey level). Debug in the order
//                        of the cases: 16x16 zoom 1 first, then the larger ones.
//   Empty body: both pass, and the decode cases show WAITING.

struct DecodeParams {
  canvasW: u32,
  canvasH: u32,
  zoom: u32,
  transformCount: u32,
}

struct Transform {
  rx: u32,
  ry: u32,
  size: u32,
  dx: u32,
  dy: u32,
  iso: u32,
}

@group(0) @binding(0) var<uniform> params: DecodeParams;
@group(0) @binding(1) var<storage, read> rangeMap: array<u32>;
@group(0) @binding(2) var<storage, read> transforms: array<Transform>;
@group(0) @binding(3) var<storage, read> so: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read> prev: array<f32>;
@group(0) @binding(5) var<storage, read_write> next: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn decode_step(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.canvasW || gid.y >= params.canvasH) {
    return;
  }

  let w = params.canvasW;
  let i = gid.y * w + gid.x;
  let t = rangeMap[i];
  let tr = transforms[t];
  let p = so[t];
  let s = p.x;
  let o = p.y;

  let zoom = params.zoom;
  let n = tr.size * zoom;
  let x = gid.x - tr.rx * zoom;
  let y = gid.y - tr.ry * zoom;

  var sx = x;
  var sy = y;
  let m = n - 1u;

  switch (tr.iso) {
    case 1u: { sx = y; sy = m - x; } // rotate 90 cw
    case 2u: { sx = m - x; sy = m - y; } // rotate 180
    case 3u: { sx = m - y; sy = x; } // rotate 270 cw
    case 4u: { sx = m - x; sy = y; } // flip horizontal (mirror left-right)
    case 5u: { sx = x; sy = m - y; } // flip vertical (mirror top-bottom)
    case 6u: { sx = y; sy = x; } // transpose (main diagonal)
    case 7u: { sx = m - y; sy = m - x; } // anti-transpose (anti-diagonal)
    default: {  } // identity was initialised
  }

  let dcol = tr.dx * zoom + 2u * sx;
  let drow = tr.dy * zoom + 2u * sy;
  let i0 = drow * w + dcol;
  let i1 = i0 + 1u;
  let i2 = i0 + w;
  let i3 = i0 + 1u + w;

  let v = (prev[i0] + prev[i1] + prev[i2] + prev[i3]) / 4.0;

  next[i] = clamp(s * v + o, 0.0, 255.0);
}
