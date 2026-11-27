/**
 * Present host code (effects spec task 10.3; design D8; R11.1; colour spec task 7.3, R5.2).
 *
 * Draws an outW x outH f32 window to a canvas with one render pass and one fullscreen-triangle
 * draw. No readback. Grey: `draw` (one buffer, entry point `fs`). Colour: `drawColour` (three
 * buffers Y, Cb, Cr, entry point `fs_colour`, BT.601 inverse in the shader); the colour
 * pipeline is built only when `create` is called with `{ colour: true }`, so a grey viewer
 * creates exactly what it did before. Explicit layouts, GpuFailure on GPU problems, RangeError
 * on invalid input. Node-safe (spec constants for usage and stages).
 */
import { gpuLossFailure, withErrorScopes, type GpuFailure, type GpuSuccess } from "./device";
import presentSrc from "./shaders/present.wgsl?raw";

const USAGE = { COPY_DST: 0x8, UNIFORM: 0x40 } as const;
const STAGE_VERTEX_FRAGMENT = 0x3; // GPUShaderStage.VERTEX (0x1) | FRAGMENT (0x2)

export type CreatePresentResult = { readonly ok: true; readonly present: Present } | GpuFailure;

export interface PresentOptions {
  /** Also build the colour pipeline (`fs_colour`), needed by `drawColour`. Default false. */
  readonly colour?: boolean;
}

interface ColourPipeline {
  readonly pipeline: GPURenderPipeline;
  readonly layout: GPUBindGroupLayout;
}

export class Present {
  private constructor(
    private readonly gpu: GpuSuccess,
    private readonly pipeline: GPURenderPipeline,
    private readonly layout: GPUBindGroupLayout,
    private readonly params: GPUBuffer,
    private readonly context: GPUCanvasContext,
    private readonly colour: ColourPipeline | null,
  ) {}

  static async create(
    gpu: GpuSuccess,
    context: GPUCanvasContext,
    format: GPUTextureFormat,
    options: PresentOptions = {},
  ): Promise<CreatePresentResult> {
    const lost = gpuLossFailure(gpu);
    if (lost) return lost;
    const { device } = gpu;
    let made: Present | null = null;
    const scoped = await withErrorScopes(device, () => {
      context.configure({ device, format, alphaMode: "opaque" });
      const layout = device.createBindGroupLayout({
        label: "present-layout",
        entries: [
          { binding: 0, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: "uniform" } },
          { binding: 1, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: "read-only-storage" } },
        ],
      });
      const module = device.createShaderModule({ label: "present.wgsl", code: presentSrc });
      const pipeline = device.createRenderPipeline({
        label: "present",
        layout: device.createPipelineLayout({ label: "present-pipeline-layout", bindGroupLayouts: [layout] }),
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-list" },
      });
      let colour: ColourPipeline | null = null;
      if (options.colour) {
        // The colour layout adds Cb (binding 2) and Cr (binding 3); the grey layout is untouched.
        const colourLayout = device.createBindGroupLayout({
          label: "present-colour-layout",
          entries: [
            { binding: 0, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: "uniform" } },
            { binding: 1, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: "read-only-storage" } },
            { binding: 2, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: "read-only-storage" } },
            { binding: 3, visibility: STAGE_VERTEX_FRAGMENT, buffer: { type: "read-only-storage" } },
          ],
        });
        colour = {
          layout: colourLayout,
          pipeline: device.createRenderPipeline({
            label: "present-colour",
            layout: device.createPipelineLayout({ label: "present-colour-pipeline-layout", bindGroupLayouts: [colourLayout] }),
            vertex: { module, entryPoint: "vs" },
            fragment: { module, entryPoint: "fs_colour", targets: [{ format }] },
            primitive: { topology: "triangle-list" },
          }),
        };
      }
      const params = device.createBuffer({ label: "present-params", size: 16, usage: USAGE.UNIFORM | USAGE.COPY_DST });
      made = new Present(gpu, pipeline, layout, params, context, colour);
    });
    if (!scoped.ok) {
      (made as Present | null)?.destroy();
      return scoped;
    }
    return { ok: true, present: made as unknown as Present };
  }

  /** Record one render pass with one `draw(3)`. Throws RangeError for a non-positive or non-integer size. */
  draw(enc: GPUCommandEncoder, buffer: GPUBuffer, outW: number, outH: number): void {
    this.record(enc, this.pipeline, this.layout, [buffer], outW, outH, "present");
  }

  /**
   * Colour: one render pass, one `draw(3)`, reading the Y, Cb and Cr windows (all outW x outH
   * f32) and writing RGB. Throws RangeError for a bad size and Error when `create` was not
   * called with `{ colour: true }`.
   */
  drawColour(enc: GPUCommandEncoder, y: GPUBuffer, cb: GPUBuffer, cr: GPUBuffer, outW: number, outH: number): void {
    if (!this.colour) throw new Error("Present was created without the colour pipeline; pass { colour: true } to Present.create");
    this.record(enc, this.colour.pipeline, this.colour.layout, [y, cb, cr], outW, outH, "present-colour");
  }

  private record(
    enc: GPUCommandEncoder,
    pipeline: GPURenderPipeline,
    layout: GPUBindGroupLayout,
    buffers: readonly GPUBuffer[],
    outW: number,
    outH: number,
    label: string,
  ): void {
    for (const [n, v] of [["outW", outW], ["outH", outH]] as const) {
      if (!Number.isInteger(v) || v < 1) throw new RangeError(`${n} must be a positive integer, got ${v}`);
    }
    const { device } = this.gpu;
    device.queue.writeBuffer(this.params, 0, new Uint32Array([outW, outH, 0, 0]));
    const group = device.createBindGroup({
      label: `${label}-group`,
      layout,
      entries: [this.params, ...buffers].map((b, binding) => ({ binding, resource: { buffer: b } })),
    });
    const pass = enc.beginRenderPass({
      label,
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
  }

  destroy(): void {
    this.params.destroy();
  }
}
