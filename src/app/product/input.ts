/**
 * Photo input for the product (product-ui R1.2, R1.3, R1.5; design D3): decode a file, blob or
 * sample URL, scale and crop it with `prepSize`, and split it into the encode request (one grey
 * plane, or Y, Cb, Cr for colour).
 */
import { isGreyscale, rgbaToPlanes } from "../../core/colour";
import { makePlane, rgbToYCbCr } from "../../core/image";
import { CPU_LIMIT, GPU_LIMIT, MIN_SIDE, prepSize } from "../../core/photoprep";
import type { EncodeRequest } from "./encodejob";

/** Grey tolerance of the product: JPEG noise on a grey photo stays within 2 levels. */
export const GREY_TOLERANCE = 2;

export interface Prepared {
  readonly name: string;
  readonly kind: "grey" | "colour";
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  readonly request: EncodeRequest;
}

export type PrepOutcome = { readonly ok: true; readonly prepared: Prepared } | { readonly ok: false; readonly message: string; readonly next: string; readonly details?: string };

export const IMAGE_TYPES_HINT = "Try a JPEG, PNG or WebP photo.";

/** Decode a file or blob to a bitmap, or say why not. */
export async function decodeImage(blob: Blob, name: string): Promise<{ ok: true; bitmap: ImageBitmap } | { ok: false; message: string; next: string; details?: string }> {
  if (blob.type && !blob.type.startsWith("image/")) {
    return { ok: false, message: `${name} is a ${blob.type} file, not an image.`, next: IMAGE_TYPES_HINT };
  }
  try {
    return { ok: true, bitmap: await createImageBitmap(blob) };
  } catch (e) {
    return {
      ok: false,
      message: `This browser can't open ${name}${blob.type ? ` (${blob.type})` : ""} as an image.`,
      next: IMAGE_TYPES_HINT,
      details: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Scale, crop and split a decoded image for the backend's size limit. */
export function prepare(bitmap: ImageBitmap, name: string, backend: "gpu" | "cpu"): PrepOutcome {
  const limit = backend === "gpu" ? GPU_LIMIT : CPU_LIMIT;
  const p = prepSize(bitmap.width, bitmap.height, limit);
  if (!p.ok) {
    return {
      ok: false,
      message: `This photo is too small (${bitmap.width} × ${bitmap.height} pixels).`,
      next: `Choose a photo at least ${MIN_SIDE} pixels on each side.`,
    };
  }
  const canvas = document.createElement("canvas");
  canvas.width = p.width;
  canvas.height = p.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { ok: false, message: "The page could not get a 2D canvas.", next: "Reload the page." };
  ctx.imageSmoothingQuality = "high";
  // Draw the scaled image so that the crop window lands at (0, 0).
  ctx.drawImage(bitmap, -p.cropX, -p.cropY, bitmap.width * p.scale, bitmap.height * p.scale);
  const rgba = ctx.getImageData(0, 0, p.width, p.height).data;
  if (isGreyscale(rgba, GREY_TOLERANCE)) {
    const data = new Float32Array(p.width * p.height);
    for (let i = 0; i < data.length; i++) {
      const y = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y;
      data[i] = Math.min(255, Math.max(0, Math.round(y)));
    }
    return { ok: true, prepared: { name, kind: "grey", width: p.width, height: p.height, rgba, request: { kind: "grey", plane: makePlane(p.width, p.height, data) } } };
  }
  return { ok: true, prepared: { name, kind: "colour", width: p.width, height: p.height, rgba, request: { kind: "colour", planes: rgbaToPlanes(rgba, p.width, p.height) } } };
}
