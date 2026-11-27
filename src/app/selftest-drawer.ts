// GPU oracle for the product's "How it works" drawer (product-ui task 8.1; R5.2, R5.6).
//
// The drawer builds its own decoders and captures iterates 0..12 from a pumpkin. These cases run
// the same `computeIterates` with the GPU and with the CPU path (`iterateGrey` / `iterateColour`,
// the reference) on a square and a non-square photo, grey and colour, with a dream setting, and
// compare every RGBA iterate. Tolerance 1 grey level: the GPU and CPU decodes agree to ~3e-5 before
// the 8-bit rounding, which can still flip one level at a rounding boundary. The non-square case is
// also the first oracle run of the live decode path on a non-square image.

import { rgbaToPlanes } from "../core/colour";
import { DEFAULT_SETTINGS } from "../core/effects";
import { makePlane } from "../core/image";
import { encodeQuadtree } from "../core/quadtree";
import { syntheticColour } from "../core/synthetic";
import type { GpuSuccess } from "../gpu/device";
import { PRODUCT_EFFECTS } from "./product/config";
import { computeIterates } from "./product/drawer";
import type { EncodeOutput, EncodeRequest } from "./product/encodejob";
import type { CaseResult } from "./selftest";
import { WAITING_DETAIL, type DecodeShaderState } from "./selftest-decode";
import { base, failedCase, waitingCase } from "./selftest-ladder";

export const DRAWER_CASE_NAMES: readonly string[] = ["drawer-grey-64x64", "drawer-colour-64x64", "drawer-grey-96x64", "drawer-colour-96x64"];

function fixture(kind: "grey" | "colour", w: number, h: number): { output: EncodeOutput; request: EncodeRequest } {
  const rgba = syntheticColour(w, h, 7 + w + h);
  const planes = rgbaToPlanes(rgba, w, h);
  if (kind === "grey") {
    const plane = makePlane(w, h, Float32Array.from(planes.y.data, (v) => Math.round(v)));
    return { output: { kind: "grey", encoding: encodeQuadtree(plane) }, request: { kind: "grey", plane } };
  }
  const enc = { width: w, height: h, y: encodeQuadtree(planes.y), cb: encodeQuadtree(planes.cb), cr: encodeQuadtree(planes.cr) };
  return { output: { kind: "colour", encoding: enc }, request: { kind: "colour", planes } };
}

async function runCase(gpu: GpuSuccess, name: string, kind: "grey" | "colour", w: number, h: number): Promise<CaseResult> {
  const { output, request } = fixture(kind, w, h);
  const settings = { ...DEFAULT_SETTINGS, lambda: 0.6 };
  const t0 = performance.now();
  const g = await computeIterates(output, request, settings, PRODUCT_EFFECTS, gpu);
  const gpuMs = performance.now() - t0;
  const c0 = performance.now();
  const c = await computeIterates(output, request, settings, PRODUCT_EFFECTS, null);
  const cpuMs = performance.now() - c0;
  let max = 0;
  let worstIter = 0;
  for (let k = 0; k < c.frames.length; k++) {
    const a = g.frames[k]!;
    const b = c.frames[k]!;
    if (a.length !== b.length) return base(name, false, `iterate ${k}: sizes differ`);
    for (let i = 0; i < a.length; i++) {
      const d = Math.abs(a[i]! - b[i]!);
      if (d > max) { max = d; worstIter = k; }
    }
  }
  const ok = max <= 1 && g.frames.length === c.frames.length;
  return {
    ...base(name, ok, `${ok ? "" : "FAIL (tol 1): "}${kind} ${w}x${h}, ${c.frames.length} iterates from a pumpkin, dream 0.6; max RGBA difference ${max} at iterate ${worstIter}`),
    maxRatio: max,
    gpuMs,
    cpuMs,
  };
}

export async function runDrawerCases(gpu: GpuSuccess, decodeShader: DecodeShaderState, onCase: (r: CaseResult, name: string) => void): Promise<void> {
  const cases: Array<[string, "grey" | "colour", number, number]> = [
    ["drawer-grey-64x64", "grey", 64, 64],
    ["drawer-colour-64x64", "colour", 64, 64],
    ["drawer-grey-96x64", "grey", 96, 64],
    ["drawer-colour-96x64", "colour", 96, 64],
  ];
  for (const [name, kind, w, h] of cases) {
    onCase(decodeShader !== "implemented" ? waitingCase(name, WAITING_DETAIL) : await runCase(gpu, name, kind, w, h).catch((e) => failedCase(name, e)), name);
  }
}
