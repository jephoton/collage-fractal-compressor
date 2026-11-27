// present.wgsl: draw the ladder output buffer to the canvas (effects spec D8).
//
// WHY A RENDER PIPELINE
//   Storage textures on the canvas texture are not portable (bgra8unorm, the preferred
//   canvas format, is not always storage-capable). A fullscreen triangle whose fragment
//   shader reads a read-only storage buffer needs no format feature and works on default
//   limits. `fs` (grey) writes one value to all three channels.
//
// 1:1 MAPPING
//   The ladder writes an outW x outH f32 buffer and the canvas is outW x outH, so the
//   fragment at pixel (x, y) reads element y * outW + x. No rescaling here; all zoom
//   handling is in ladder.wgsl.
//
// NO WORKGROUPS, NO BARRIERS: fragments are independent and only read the buffer.
//
// COLOUR (colour spec M6b, `fs_colour`)
//   A second fragment entry point, not a mode word, so the grey pipeline keeps its two-binding
//   layout and nothing about the grey path changes (a pipeline layout only has to list the
//   bindings its own entry point uses). `fs_colour` reads three f32 windows of the same size,
//   Y (binding 1), Cb (binding 2) and Cr (binding 3), each produced by its own ladder pass,
//   with the chroma windows already at output resolution (pixel repetition happens in the
//   ladder, see ladder.wgsl CHROMA SHIFT), and applies the BT.601 full range inverse, the one
//   in src/core/image.ts:
//     R = Y + 1.402 (Cr - 128);  G = Y - 0.344136 (Cb - 128) - 0.714136 (Cr - 128);
//     B = Y + 1.772 (Cb - 128)
//   Values can leave [0, 255] for saturated colours, so the result is clamped before the
//   division by 255. The canvas is 8-bit unorm, so the hardware does the final rounding; the
//   CPU reference (`yccToRgb8`) rounds to nearest and agrees within one grey level.
//   Like `fs` it needs no workgroup memory and no barrier: each fragment reads only.
//
// BINDINGS (group 0): 0 uniform (outW, outH, 2 padding words); 1 read-only storage f32
//   (grey value, or Y in colour); 2 and 3 read-only storage f32 (Cb, Cr), `fs_colour` only.

struct PresentParams {
  outW: u32,
  outH: u32,
  pad0: u32,
  pad1: u32,
}

@group(0) @binding(0) var<uniform> params: PresentParams;
@group(0) @binding(1) var<storage, read> image: array<f32>;
@group(0) @binding(2) var<storage, read> imageCb: array<f32>;
@group(0) @binding(3) var<storage, read> imageCr: array<f32>;

// One oversized triangle covers the screen: vertices (-1,-1), (3,-1), (-1,3) in clip
// space. The parts outside [-1, 1] are clipped, so no vertex buffer and no seam
// (a two-triangle quad would put a diagonal edge through the picture).
@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vi & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  // pos.xy is the pixel centre (x + 0.5, y + 0.5) in framebuffer pixels, y down.
  let x = min(u32(pos.x), params.outW - 1u);
  let y = min(u32(pos.y), params.outH - 1u);
  let g = clamp(image[y * params.outW + x], 0.0, 255.0) / 255.0;
  return vec4<f32>(g, g, g, 1.0);
}

// Colour: Y, Cb, Cr windows to RGB (BT.601 full range inverse, clamp, then /255).
@fragment
fn fs_colour(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let x = min(u32(pos.x), params.outW - 1u);
  let y = min(u32(pos.y), params.outH - 1u);
  let i = y * params.outW + x;
  let luma = image[i];
  let cb = imageCb[i] - 128.0;
  let cr = imageCr[i] - 128.0;
  let rgb = vec3<f32>(
    luma + 1.402 * cr,
    luma - 0.344136 * cb - 0.714136 * cr,
    luma + 1.772 * cb,
  );
  return vec4<f32>(clamp(rgb, vec3<f32>(0.0), vec3<f32>(255.0)) / 255.0, 1.0);
}
