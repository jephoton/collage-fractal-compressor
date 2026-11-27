/**
 * "How it works" drawer (product-ui task 8.2; R5.1 to R5.5; design D6).
 *
 * Decodes the current photo's rules, with the current effects, starting from a pumpkin, and lets
 * the user scrub through iterations 0 to ITERATIONS. The iterates are computed once on open:
 * on the GPU with the drawer's OWN decoders (one per plane) and `capture`, because `capture`
 * resets a decoder to its start image and must not touch the LiveViewer's; on the CPU path with
 * `iterateGrey` / `iterateColour` from src/core.
 */
import { chromaSettings, DEFAULT_CHROMA_SWITCHES, planesToRgba, rgbaToPlanes, type ColourPlanes } from "../../core/colour";
import { composeIsos, composeSO, domainMeans, type EffectFlags, type EffectSettings } from "../../core/effects";
import type { Encoding } from "../../core/encoder";
import { makePlane, rgbToYCbCr, type Plane } from "../../core/image";
import type { Isometry } from "../../core/isometry";
import { iterateColour, iterateGrey } from "../../core/iterate";
import { toRealTransforms, type RealTransform } from "../../core/realdecode";
import { createGpuDecoder } from "../../gpu/decoder";
import type { GpuSuccess } from "../../gpu/device";
import { pumpkinRgba } from "../pumpkin";
import type { EncodeOutput, EncodeRequest } from "./encodejob";
import { greyToRgba } from "./liveview";

export const ITERATIONS = 12;
/** Play steps at most this often (4 per second, R5.5). */
const PLAY_MS = 250;

export interface DrawerInput {
  readonly dialog: HTMLDialogElement;
  readonly output: EncodeOutput;
  readonly request: EncodeRequest;
  readonly backend: "gpu" | "cpu";
  readonly gpu: GpuSuccess | null;
  readonly settings: EffectSettings;
  readonly flags: EffectFlags;
  readonly reducedMotion: boolean;
  readonly onClose: () => void;
}

/** The plane's transforms with the effects' s, o and isometries written in. */
function composed(enc: Encoding, plane: Plane, s: EffectSettings, flags: EffectFlags): RealTransform[] {
  const ts = toRealTransforms(enc, 0);
  const so = composeSO(ts, domainMeans(ts, plane), s, 0, enc.params.quant.sMax, flags);
  const isos = composeIsos(ts, s, flags);
  return ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]!, iso: isos[i] as Isometry }));
}

function lumaOf(rgba: Uint8ClampedArray, w: number, h: number): Plane {
  const d = new Float32Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y;
  return makePlane(w, h, d);
}

/** GPU iterates of one plane: own decoder from `start`, capture 0..n, destroyed afterwards. */
async function gpuIterates(gpu: GpuSuccess, ts: RealTransform[], start: Plane, n: number): Promise<Plane[]> {
  let made;
  try {
    made = await createGpuDecoder(gpu, { width: start.width, height: start.height, transforms: ts, zoom: 1, start });
  } catch (e) {
    if (e instanceof RangeError) throw e;
    throw new DrawerGpuError(gpu.health.lost ? "device-lost" : "validation-error", e instanceof Error ? e.message : String(e));
  }
  if (!made.ok) throw new DrawerGpuError(made.code, made.message);
  try {
    let cap;
    try {
      cap = await made.decoder.capture(Array.from({ length: n + 1 }, (_, k) => k));
    } catch (e) {
      // A loss mid-capture can reject mapAsync instead of returning a failure.
      throw new DrawerGpuError(gpu.health.lost ? "device-lost" : "validation-error", e instanceof Error ? e.message : String(e));
    }
    if (!cap.ok) throw new DrawerGpuError(cap.code, cap.message);
    return Array.from({ length: n + 1 }, (_, k) => cap.value.get(k)!);
  } finally {
    made.decoder.destroy();
  }
}

export interface Iterates {
  readonly width: number;
  readonly height: number;
  readonly frames: Uint8ClampedArray[];
  /** Set when the GPU decode failed (for example the device was lost) and the CPU computed the frames. */
  readonly gpuFailure?: { readonly code: string; readonly message: string };
}

/** A GPU decode failure, carrying the failure's code. */
class DrawerGpuError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * RGBA of every iterate 0..n. Exported for the /selftest comparison of the GPU and CPU paths.
 * If the GPU decode fails (device lost, validation error), the CPU computes the same iterates
 * and `gpuFailure` says why. `startRgba` is the pumpkin except in Node tests (no canvas there).
 */
export async function computeIterates(
  output: EncodeOutput,
  request: EncodeRequest,
  settings: EffectSettings,
  flags: EffectFlags,
  gpu: GpuSuccess | null,
  n = ITERATIONS,
  startRgba: (width: number, height: number) => Uint8ClampedArray = pumpkinRgba,
): Promise<Iterates> {
  if (gpu) {
    try {
      return await iterates(output, request, settings, flags, gpu, n, startRgba);
    } catch (e) {
      if (!(e instanceof DrawerGpuError)) throw e;
      const cpu = await iterates(output, request, settings, flags, null, n, startRgba);
      return { ...cpu, gpuFailure: { code: e.code, message: e.message } };
    }
  }
  return iterates(output, request, settings, flags, null, n, startRgba);
}

async function iterates(
  output: EncodeOutput,
  request: EncodeRequest,
  settings: EffectSettings,
  flags: EffectFlags,
  gpu: GpuSuccess | null,
  n: number,
  startRgba: (width: number, height: number) => Uint8ClampedArray,
): Promise<Iterates> {
  if (output.kind === "grey" && request.kind === "grey") {
    const { width, height } = request.plane;
    const ts = composed(output.encoding, request.plane, settings, flags);
    const start = lumaOf(startRgba(width, height), width, height);
    const planes = gpu ? await gpuIterates(gpu, ts, start, n) : iterateGrey(width, height, ts, start, n);
    return { width, height, frames: planes.map(greyToRgba) };
  }
  if (output.kind === "colour" && request.kind === "colour") {
    const p = request.planes;
    const { width, height } = p.y;
    const chroma = chromaSettings(settings, DEFAULT_CHROMA_SWITCHES);
    const ts = {
      y: composed(output.encoding.y, p.y, settings, flags),
      cb: composed(output.encoding.cb, p.cb, chroma, flags),
      cr: composed(output.encoding.cr, p.cr, chroma, flags),
    };
    const start: ColourPlanes = rgbaToPlanes(startRgba(width, height), width, height);
    if (!gpu) return { width, height, frames: iterateColour(ts, start, n) };
    const [y, cb, cr] = [await gpuIterates(gpu, ts.y, start.y, n), await gpuIterates(gpu, ts.cb, start.cb, n), await gpuIterates(gpu, ts.cr, start.cr, n)];
    return { width, height, frames: y.map((_, k) => planesToRgba({ y: y[k]!, cb: cb[k]!, cr: cr[k]! })) };
  }
  throw new Error("the encoding and the photo do not match");
}

export async function openDrawer(input: DrawerInput): Promise<void> {
  const { dialog } = input;
  const $ = <T extends HTMLElement>(id: string) => dialog.querySelector<T>(`#${id}`)!;
  const slider = $<HTMLInputElement>("iter");
  const out = $<HTMLOutputElement>("iter-out");
  const caption = $("iter-text");
  const canvas = $<HTMLCanvasElement>("iter-canvas");
  const play = $<HTMLButtonElement>("play");
  const close = $<HTMLButtonElement>("drawer-close");
  const note = $("iter-note");

  note.hidden = true;
  note.textContent = "";
  slider.value = "0";
  slider.max = String(ITERATIONS);
  slider.disabled = true;
  play.disabled = true;
  caption.textContent = "Decoding from a pumpkin…";
  dialog.showModal();
  close.focus();

  let timer: number | undefined;
  const stop = (): void => {
    clearInterval(timer);
    timer = undefined;
    play.textContent = "Play";
  };
  const cleanup = (): void => {
    stop();
    slider.oninput = null;
    play.onclick = null;
    close.onclick = null;
    input.onClose();
  };
  dialog.addEventListener("close", cleanup, { once: true });
  close.onclick = () => dialog.close();

  let it;
  try {
    it = await computeIterates(input.output, input.request, input.settings, input.flags, input.backend === "gpu" ? input.gpu : null);
  } catch (e) {
    caption.textContent = `The decode could not be shown: ${e instanceof Error ? e.message : String(e)}`;
    return;
  }
  if (!dialog.open) return;
  if (it.gpuFailure) {
    note.textContent =
      it.gpuFailure.code === "device-lost"
        ? "The GPU stopped responding, so these steps were computed on the CPU with the same rules. The live view switches to the CPU as well."
        : "The GPU could not run this decode, so these steps were computed on the CPU with the same rules.";
    note.hidden = false;
  }
  canvas.width = it.width;
  canvas.height = it.height;
  const ctx = canvas.getContext("2d")!;
  const images = it.frames.map((f) => {
    const img = ctx.createImageData(it.width, it.height);
    img.data.set(f);
    return img;
  });
  const show = (k: number): void => {
    ctx.putImageData(images[k]!, 0, 0);
    out.textContent = String(k);
    slider.setAttribute("aria-valuetext", `${k} iteration${k === 1 ? "" : "s"}`);
    caption.textContent = k === 0 ? "Start image: a pumpkin." : `After ${k} application${k === 1 ? "" : "s"} of the photo's rules.`;
    canvas.setAttribute("aria-label", caption.textContent);
  };
  show(0);
  slider.disabled = false;
  play.disabled = false;
  slider.oninput = () => {
    stop();
    show(Number(slider.value));
  };
  // Play is user-started, never automatic, so it is allowed under reduced motion; it stops at the end.
  play.onclick = () => {
    if (timer !== undefined) {
      stop();
      return;
    }
    if (Number(slider.value) >= ITERATIONS) slider.value = "0";
    play.textContent = "Pause";
    timer = window.setInterval(() => {
      const k = Number(slider.value) + 1;
      slider.value = String(k);
      show(k);
      if (k >= ITERATIONS) stop();
    }, PLAY_MS);
  };
}
