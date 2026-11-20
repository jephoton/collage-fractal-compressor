import type { Encoding } from "./encoder";
import { makePlane, type Plane, downsample2x, clamp255 } from "./image";
import { dequantiseS, dequantiseO } from "./fit";
import { forwardMap } from "./isometry";

/**
 * Decode an {@link Encoding} by iterating the collage map from a start image.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * AUTHOR-OWNED (learning exercise L2 in docs/learning/track.md).
 * The body of this function is written by the author by hand. Agents may only
 * create this stub, write `decoder.test.ts`, and leave the body throwing. The
 * `guard-author-owned` hook (.kiro/steering/collaboration.md) blocks agent
 * edits to this file once it exists.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Algorithm (what the author will implement):
 *   Work on a zoom-k canvas of size (width*k) x (height*k). Each iteration, for
 *   every transform, read its domain from the PREVIOUS image, average 2x2,
 *   apply the isometry, compute s*v + o, clamp to [0,255], and write the range
 *   block into the NEXT image. Swap buffers after the full sweep. Convergence
 *   is guaranteed from any start image because every |s| <= sMax < 1 makes the
 *   collage map a contraction (brief §5.1).
 *
 * @param encoding   the fractal encoding to decode (one channel used for greyscale)
 * @param start      the start image plane at the zoom-k canvas size (any pixels)
 * @param zoom       integer zoom factor k in {1, 2, 4, 8}
 * @param iterations number of decode iterations to run
 * @returns the decoded image plane at the requested zoom
 */
export function decode(
  encoding: Encoding,
  start: Plane,
  zoom: number,
  iterations: number,
): Plane {
  if (zoom !== 1) {
    throw new Error("zoom > 1 not implemented yet");
  }

  let prev = start.data.slice();
  let next = new Float32Array(prev.length);

  const w = start.width;
  const q = encoding.params.quant;
  const channel = encoding.transforms[0];
  if (!channel) throw new Error("colour decode not implemented");

  const plans = channel.map((t) => ({
    t,
    n: t.size,
    dn: 2 * t.size,
    s: dequantiseS(t.sQ, q),
    o: dequantiseO(t.oQ, q),
    map: forwardMap(t.iso, t.size),
  }));

  for (let iter = 0; iter < iterations; iter++) {
    for (const { t, n, dn, s, o, map } of plans) {
      const domain = new Float32Array((dn) ** 2);
      for (let y = 0; y < dn; y++) {
        for (let x = 0; x < dn; x++) {
          domain[y * (dn) + x] = prev[(t.dy + y) * w + t.dx + x]!;
        }
      }
      const domainPlane = makePlane(dn, dn, domain);
      const shrunk = downsample2x(domainPlane).data;
      for (let i = 0; i < (n ** 2); i++) {
        const v = shrunk[map[i]!]!;
        next[(t.ry + Math.floor(i / n)) * w + t.rx + (i % n)] = clamp255(s * v + o);
      }
    }
    [prev, next] = [next, prev];
  }

  return makePlane(start.width, start.height, prev);
}
