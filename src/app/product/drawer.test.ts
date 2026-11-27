import { describe, expect, it } from "vitest";
import { rgbaToPlanes } from "../../core/colour";
import { DEFAULT_SETTINGS } from "../../core/effects";
import { makePlane } from "../../core/image";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree } from "../../core/quadtree";
import { syntheticColour } from "../../core/synthetic";
import type { GpuSuccess } from "../../gpu/device";
import { PRODUCT_EFFECTS } from "./config";
import { computeIterates } from "./drawer";

// Device-loss probe (2026-11-27): with the GPU lost, the drawer showed "[device-lost] …" instead of a
// decode. It now computes the iterates on the CPU (the same src/core reference the selftest uses).

function lostGpu(): GpuSuccess {
  return {
    ok: true,
    device: {} as GPUDevice, // never touched: the decoder checks the loss first
    adapter: { vendor: "acme", architecture: "x", device: "", description: "", label: "acme / x" },
    limits: {},
    health: { lost: { reason: "destroyed", message: "Device was destroyed." } },
  };
}

const grey = makePlane(64, 64, Float32Array.from({ length: 64 * 64 }, (_, i) => (i * 37) % 256));
const settings = { ...DEFAULT_SETTINGS, lambda: 0.5 };
/** A start image without a canvas (the pumpkin needs one; Node has none). */
const gradient = (w: number, h: number): Uint8ClampedArray =>
  Uint8ClampedArray.from({ length: w * h * 4 }, (_, i) => (i % 4 === 3 ? 255 : ((i >> 2) % w) * 4));

describe("computeIterates with a lost GPU", () => {
  it("grey: falls back to the CPU iterates and says why", async () => {
    const output = { kind: "grey", encoding: encodeQuadtree(grey, DEFAULT_QUADTREE_PARAMS) } as const;
    const request = { kind: "grey", plane: grey } as const;
    const cpu = await computeIterates(output, request, settings, PRODUCT_EFFECTS, null, 4, gradient);
    const got = await computeIterates(output, request, settings, PRODUCT_EFFECTS, lostGpu(), 4, gradient);
    expect(got.frames).toEqual(cpu.frames);
    expect(got.gpuFailure).toMatchObject({ code: "device-lost" });
    expect(cpu.gpuFailure).toBeUndefined();
  });

  it("colour: falls back to the CPU iterates", async () => {
    const planes = rgbaToPlanes(syntheticColour(64, 64, 5), 64, 64);
    const enc = (p: typeof planes.y) => encodeQuadtree(p, DEFAULT_QUADTREE_PARAMS);
    const output = { kind: "colour", encoding: { width: 64, height: 64, y: enc(planes.y), cb: enc(planes.cb), cr: enc(planes.cr) } } as const;
    const request = { kind: "colour", planes } as const;
    const cpu = await computeIterates(output, request, settings, PRODUCT_EFFECTS, null, 3, gradient);
    const got = await computeIterates(output, request, settings, PRODUCT_EFFECTS, lostGpu(), 3, gradient);
    expect(got.frames).toEqual(cpu.frames);
    expect(got.gpuFailure).toMatchObject({ code: "device-lost" });
  });
});
