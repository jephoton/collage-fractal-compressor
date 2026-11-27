/**
 * The 8 symmetries of a square (the dihedral group D4) as index maps on an
 * n x n block (core-codec spec, R3; brief §6.2).
 *
 * An isometry is applied to a block by permuting its pixels. We represent each
 * as an *index map*: `map[outIndex] = srcIndex`, so
 *   out.data[i] = src.data[map[i]]
 * for a row-major n x n block. This is the same shape the decoder and the GPU
 * search use, so the CPU reference and GPU agree pixel-for-pixel.
 *
 * Codes (fixed order, brief §6.2):
 *   0 id, 1 rot90, 2 rot180, 3 rot270, 4 flipH, 5 flipV, 6 transpose, 7 antiTranspose
 */

export type Isometry = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export const ISOMETRIES: readonly Isometry[] = [0, 1, 2, 3, 4, 5, 6, 7];

/**
 * Coordinate transform for each isometry: given output (x, y) in an n x n
 * block, return the source (x, y) it reads from. Rotations are clockwise.
 */
function sourceCoord(iso: Isometry, x: number, y: number, n: number): [number, number] {
  const m = n - 1;
  switch (iso) {
    case 0: return [x, y]; // identity
    case 1: return [y, m - x]; // rotate 90 cw
    case 2: return [m - x, m - y]; // rotate 180
    case 3: return [m - y, x]; // rotate 270 cw
    case 4: return [m - x, y]; // flip horizontal (mirror left-right)
    case 5: return [x, m - y]; // flip vertical (mirror top-bottom)
    case 6: return [y, x]; // transpose (main diagonal)
    case 7: return [m - y, m - x]; // anti-transpose (anti-diagonal)
  }
}

/**
 * Build the forward index map for `iso` on an n x n block.
 * `map[outY*n + outX] = srcY*n + srcX`.
 */
export function forwardMap(iso: Isometry, n: number): Int32Array {
  if (!Number.isInteger(n) || n <= 0) {
    throw new RangeError(`block size must be a positive integer, got ${n}`);
  }
  const map = new Int32Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const [sx, sy] = sourceCoord(iso, x, y, n);
      map[y * n + x] = sy * n + sx;
    }
  }
  return map;
}

/**
 * Build the inverse index map: `inv[srcIndex] = outIndex`, i.e. the map that
 * undoes `forwardMap(iso, n)`. Equivalent to forwardMap of the inverse isometry.
 */
export function inverseMap(iso: Isometry, n: number): Int32Array {
  const fwd = forwardMap(iso, n);
  const inv = new Int32Array(n * n);
  for (let i = 0; i < fwd.length; i++) inv[fwd[i]!] = i;
  return inv;
}

/** Apply an index map to a block, returning a new array. */
export function applyMap(block: Float32Array, map: Int32Array): Float32Array {
  if (block.length !== map.length) {
    throw new RangeError(`block length ${block.length} != map length ${map.length}`);
  }
  const out = new Float32Array(block.length);
  for (let i = 0; i < map.length; i++) out[i] = block[map[i]!]!;
  return out;
}

/** Convenience: apply isometry `iso` to an n x n block. */
export function applyIsometry(iso: Isometry, block: Float32Array, n: number): Float32Array {
  return applyMap(block, forwardMap(iso, n));
}

/**
 * Group tables for D4, built once from the 2 x 2 index maps. On a 2 x 2 block
 * the 8 isometries give 8 distinct permutations, so a map identifies its code.
 * `applyIsometry(compose(a, b), x, n)` equals
 * `applyIsometry(a, applyIsometry(b, x, n), n)`: apply b first, then a.
 */
const MAPS_2 = ISOMETRIES.map((iso) => forwardMap(iso, 2));

function codeOf2(map: ArrayLike<number>): Isometry {
  for (const iso of ISOMETRIES) {
    const m = MAPS_2[iso]!;
    if (m[0] === map[0] && m[1] === map[1] && m[2] === map[2] && m[3] === map[3]) return iso;
  }
  throw new Error("unreachable: not a square symmetry");
}

const COMPOSE_TABLE: readonly Isometry[] = ISOMETRIES.flatMap((a) =>
  ISOMETRIES.map((b) => {
    const ma = MAPS_2[a]!;
    const mb = MAPS_2[b]!;
    // out[i] = src[mb[ma[i]]] when b is applied first, then a.
    return codeOf2([0, 1, 2, 3].map((i) => mb[ma[i]!]!));
  }),
);

const INVERSE_TABLE: readonly Isometry[] = ISOMETRIES.map(
  (a) => ISOMETRIES.find((b) => COMPOSE_TABLE[a * 8 + b] === 0)!,
);

/** The isometry equal to applying `b` first, then `a`. */
export function compose(a: Isometry, b: Isometry): Isometry {
  return COMPOSE_TABLE[a * 8 + b]!;
}

/** The isometry that undoes `a`: `compose(a, inverse(a)) === 0`. */
export function inverse(a: Isometry): Isometry {
  return INVERSE_TABLE[a]!;
}
