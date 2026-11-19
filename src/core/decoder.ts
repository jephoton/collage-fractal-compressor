import type { Encoding } from "./encoder";
import type { Plane } from "./image";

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
  void encoding;
  void start;
  void zoom;
  void iterations;
  throw new Error("not implemented: author-owned");
}
