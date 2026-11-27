/**
 * A procedural jack-o'-lantern: the "any start image" of the explainer and of the product's
 * "How it works" drawer (product-ui design D6). Moved here from explainer.ts unchanged.
 */
import { makePlane, rgbToYCbCr, type Plane } from "../core/image";

/** RGBA of the pumpkin drawn at width x height (the shape is scaled by the shorter side, centred). */
export function pumpkinRgba(width: number, height: number): Uint8ClampedArray {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.fillStyle = "#1b1b2a";
  g.fillRect(0, 0, width, height);
  const n = Math.min(width, height);
  const ox = (width - n) / 2;
  const oy = (height - n) / 2;
  const cx = ox + n / 2;
  const cy = oy + n * 0.56;
  for (const [dx, rx, col] of [[-0.22, 0.2, "#c85f12"], [0.22, 0.2, "#c85f12"], [-0.1, 0.22, "#e8751a"], [0.1, 0.22, "#e8751a"], [0, 0.2, "#f08a24"]] as const) {
    g.fillStyle = col;
    g.beginPath();
    g.ellipse(cx + dx * n, cy, rx * n, 0.3 * n, 0, 0, Math.PI * 2);
    g.fill();
  }
  g.fillStyle = "#3d6b2a";
  g.fillRect(cx - 0.03 * n, cy - 0.4 * n, 0.06 * n, 0.14 * n);
  g.fillStyle = "#1b1b2a";
  const tri = (pts: number[]): void => {
    g.beginPath();
    g.moveTo(ox + pts[0]! * n, oy + pts[1]! * n);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(ox + pts[i]! * n, oy + pts[i + 1]! * n);
    g.closePath();
    g.fill();
  };
  tri([0.32, 0.5, 0.42, 0.5, 0.37, 0.4]);
  tri([0.58, 0.5, 0.68, 0.5, 0.63, 0.4]);
  tri([0.3, 0.64, 0.7, 0.64, 0.62, 0.74, 0.5, 0.68, 0.38, 0.74]);
  return g.getImageData(0, 0, width, height).data;
}

/** The pumpkin as a luma plane (n x n), as the explainer uses it. */
export function pumpkinPlane(n: number): Plane {
  const rgba = pumpkinRgba(n, n);
  const data = new Float32Array(n * n);
  for (let i = 0; i < data.length; i++) data[i] = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y;
  return makePlane(n, n, data);
}
