/**
 * The confidence-study pipeline (confidence-study R1, R2, R6.3; design.md
 * "What the study measures"). Milestone M2 — the project's riskiest assumption:
 * does per-block collage error predict where a fractal zoom is actually wrong
 * better than the trivial local-variance baseline (brief §5.5)?
 *
 * This module is the pipeline only: for each study image and each k it produces
 * per-range-block measurement rows in memory. CSV writing (task 5), the summary
 * and go/no-go (task 6), and the `pnpm study` wiring (task 7) build on the
 * functions exported here. Node script only (studies/); imports from src/core
 * exclusively (never the reverse) — project boundary.
 *
 * Method, per held-out original O and factor k (design.md):
 *   1. Box-downsample O by k -> S (the "low-res" we pretend we were given).
 *   2. Encode S with the CPU codec -> E.
 *   3. Decode E at zoom k from a fixed mid-grey start -> Z (same size as O).
 *   4. Per range block on the zoom-k canvas: trueRms = rms(Z_block, O_block).
 *   5. Predictors per block: collageRms (on the Transform) and localVariance
 *      (of O's block).
 *   6. Reference: bicubicRms = rms(bicubic(S, k)_block, O_block).
 *
 * Determinism (R1.4): a fixed mid-grey start image and a fixed iteration count,
 * both recorded on every row and returned in the run metadata so two runs on
 * the same inputs produce identical rows.
 *
 * Author-owned decoder caveat: `decode(encoding, start, k, iterations)` is the
 * intended API, but the author-owned body of `src/core/decoder.ts` (learning
 * track L2 / the decode exercise) does not implement zoom > 1 yet and throws.
 * The pipeline calls decode as intended and, if it throws, skips that (image,k)
 * with a clear, actionable message rather than crashing. The real measurement
 * code is written for when the author implements zoom > 1 — only the decode
 * call is guarded.
 */

import { readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import {
  makePlane,
  downsample2x,
  type Plane,
} from "../src/core/image";
import {
  encodeGrey,
  DEFAULT_ENCODE_PARAMS,
  type EncodeParams,
  type Transform,
} from "../src/core/encoder";
import { decode } from "../src/core/decoder";
import { rms, localVariance } from "../src/core/metrics";
import { bicubicUpscale } from "./lib/bicubic";
import { loadImagePlane, isSupportedImage } from "./lib/load-image";
import { toCsv, type CsvRow } from "./lib/csv";

/** Zoom factors measured in the study (design.md: k in {2, 4} for M2). */
export const STUDY_FACTORS: readonly number[] = [2, 4];

/**
 * Deterministic decode settings (R1.4). Mid-grey (128) is a neutral start that
 * the contraction guarantees converges from anywhere (brief §5.1); 12
 * iterations matches the ~51 dB the author's CPU decoder reaches from mid-grey
 * (learning track L2), comfortably past practical convergence for s_max < 1.
 */
export const DECODE_START_VALUE = 128;
export const DECODE_ITERATIONS = 12;

/** One per-range-block measurement row (R2.1). The CSV columns derive from this. */
export interface StudyRow {
  /** Study image file name (basename), e.g. "div2k-0001.png". */
  readonly image: string;
  /** Zoom factor this row was measured at. */
  readonly k: number;
  /** Range-block index in the encoding's raster order. */
  readonly blockIndex: number;
  /** Range-block top-left on the zoom-k (original-size) canvas. */
  readonly x: number;
  readonly y: number;
  /** Predictor: per-block RMS collage error (from the Transform). */
  readonly collageRms: number;
  /** Baseline predictor: population variance of the original block. */
  readonly localVariance: number;
  /** Ground truth: RMS error between the decoded zoom-k block and the original. */
  readonly trueRms: number;
  /** Reference: RMS error between a bicubic upscale of S and the original. */
  readonly bicubicRms: number;
  /** Recorded determinism settings (R1.4), echoed on every row. */
  readonly startValue: number;
  readonly iterations: number;
}

/**
 * The stable CSV column order (R2.4). This is the file's contract: the author
 * recomputes correlations from the CSV independently, so the columns are fixed
 * here, next to {@link StudyRow}, and never reordered. It lists every StudyRow
 * field, leading with the R2.1-mandated columns (image, k, block index / x,y,
 * collage RMS, local variance, true RMS, bicubic RMS) and ending with the
 * echoed determinism settings. The keys match StudyRow exactly.
 */
export const CSV_COLUMNS = [
  "image",
  "k",
  "blockIndex",
  "x",
  "y",
  "collageRms",
  "localVariance",
  "trueRms",
  "bicubicRms",
  "startValue",
  "iterations",
] as const satisfies readonly (keyof StudyRow)[];

/** Default on-disk location of the study CSV (R2.1). */
export const CSV_OUTPUT_PATH = "studies/results/confidence.csv";

/**
 * Serialise study rows to CSV text (R2.1, R2.4) in the fixed {@link CSV_COLUMNS}
 * order, header first. Numbers are written with full `Number` stringification
 * (via the CSV writer's `String(value)`), which is deterministic and preserves
 * enough precision to recompute correlations from the file (R2.2 context — no
 * truncation). With no rows this is a header-only CSV. Same rows in -> identical
 * bytes out (R1.4).
 */
export function studyRowsToCsv(rows: readonly StudyRow[]): string {
  // Project each StudyRow onto the fixed column set. StudyRow has no string
  // index signature, so we build each CsvRow explicitly over CSV_COLUMNS;
  // this also guarantees only declared columns are ever emitted.
  const csvRows: CsvRow[] = rows.map((row) => {
    const out: Record<string, string | number> = {};
    for (const col of CSV_COLUMNS) out[col] = row[col];
    return out;
  });
  return toCsv(CSV_COLUMNS, csvRows);
}

/**
 * Write study rows to `path` (default {@link CSV_OUTPUT_PATH}) as CSV, creating
 * the parent directory if missing. Returns the CSV text written so callers can
 * log or assert on it. Deterministic: identical rows produce an identical file.
 */
export function writeStudyCsv(rows: readonly StudyRow[], path: string = CSV_OUTPUT_PATH): string {
  const csv = studyRowsToCsv(rows);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, csv, "utf8");
  return csv;
}

/** Run metadata recorded alongside the rows so the output is self-describing. */
export interface StudyMeta {
  /** Image basenames actually measured (at least one k produced rows). */
  readonly images: string[];
  /** The k values attempted. */
  readonly factors: readonly number[];
  readonly startValue: number;
  readonly iterations: number;
  readonly params: EncodeParams;
}

/** Why an (image, k) combination was skipped (logged for the author). */
export interface StudySkip {
  readonly image: string;
  readonly k: number;
  readonly reason: string;
  /** True when the skip is the pending author-owned zoom>1 decoder, not a data problem. */
  readonly pendingDecoder: boolean;
}

/** Result of running the whole pipeline. */
export interface StudyResult {
  readonly rows: StudyRow[];
  readonly meta: StudyMeta;
  readonly skips: StudySkip[];
  /** True when no image produced any rows (caller exits non-zero, R6.3). */
  readonly empty: boolean;
}

/** A named plane to run through the pipeline (so tests can supply synthetic images). */
export interface NamedImage {
  readonly name: string;
  readonly plane: Plane;
}

/**
 * Box-downsample a plane by integer factor k by composing 2x halvings. k must
 * be a power of two >= 2 and the dimensions must stay even at every halving
 * (checked here so an incompatible image is skipped, not crashed — R1.3).
 * Returns the reason string instead of a plane when it cannot be done cleanly.
 */
export function downsampleByK(src: Plane, k: number): { plane: Plane } | { reason: string } {
  if (!Number.isInteger(k) || k < 2 || (k & (k - 1)) !== 0) {
    return { reason: `k=${k} is not a power of two >= 2` };
  }
  let plane = src;
  let factor = k;
  while (factor > 1) {
    if (plane.width % 2 !== 0 || plane.height % 2 !== 0) {
      return {
        reason: `dimensions ${plane.width}x${plane.height} are not even at the k=${k} downsample step`,
      };
    }
    plane = downsample2x(plane);
    factor /= 2;
  }
  return { plane };
}

/** Extract an n-wide x m-tall block from a plane at (ox, oy) into a new array. */
function extractBlock(plane: Plane, ox: number, oy: number, bw: number, bh: number): Float32Array {
  const out = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    const row = (oy + y) * plane.width + ox;
    for (let x = 0; x < bw; x++) out[y * bw + x] = plane.data[row + x]!;
  }
  return out;
}

/**
 * Measure one (image, k) combination. Returns rows on success, or a skip with a
 * reason. The decode call is guarded: if the author-owned zoom>1 body is not
 * implemented yet it throws, and we report a `pendingDecoder` skip (the rest of
 * the pipeline is correct and will produce rows once zoom>1 lands).
 */
export function measureImageK(
  image: NamedImage,
  k: number,
  params: EncodeParams = DEFAULT_ENCODE_PARAMS,
): { rows: StudyRow[] } | { skip: Omit<StudySkip, "image" | "k"> } {
  const { name, plane: original } = image;

  // 1. Downsample O by k -> S. Skip cleanly if the dimensions are incompatible.
  const down = downsampleByK(original, k);
  if ("reason" in down) {
    return { skip: { reason: down.reason, pendingDecoder: false } };
  }
  const small = down.plane;

  const rangeSize = params.minRange;
  if (small.width % rangeSize !== 0 || small.height % rangeSize !== 0) {
    return {
      skip: {
        reason: `downsampled size ${small.width}x${small.height} is not a multiple of range size ${rangeSize}`,
        pendingDecoder: false,
      },
    };
  }
  if (small.width < rangeSize * 2 || small.height < rangeSize * 2) {
    return {
      skip: {
        reason: `downsampled size ${small.width}x${small.height} is too small for a ${rangeSize * 2}px domain pool`,
        pendingDecoder: false,
      },
    };
  }

  // 2. Encode S with the CPU codec.
  let encoding;
  try {
    encoding = encodeGrey(small, params);
  } catch (err) {
    return {
      skip: {
        reason: `encode failed: ${err instanceof Error ? err.message : String(err)}`,
        pendingDecoder: false,
      },
    };
  }

  // 3. Decode E at zoom k from a fixed mid-grey start -> Z (same size as O).
  //    The start image is sized to the encoding (S); decode scales by k.
  //    GUARDED: the author-owned zoom>1 body throws until implemented (L2).
  const start = makePlane(
    small.width,
    small.height,
    new Float32Array(small.width * small.height).fill(DECODE_START_VALUE),
  );
  let decoded: Plane;
  try {
    decoded = decode(encoding, start, k, DECODE_ITERATIONS);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      skip: {
        reason:
          `zoom-${k} decode is pending the author's decoder work ` +
          `(learning track L2 / src/core/decoder.ts zoom>1); ` +
          `the pipeline is ready and will measure this once it lands [${msg}]`,
        pendingDecoder: true,
      },
    };
  }

  // The decoded canvas must match the original so blocks line up 1:1.
  if (decoded.width !== original.width || decoded.height !== original.height) {
    return {
      skip: {
        reason:
          `decoded size ${decoded.width}x${decoded.height} != original ${original.width}x${original.height} at k=${k}`,
        pendingDecoder: false,
      },
    };
  }

  // 6. Reference upscaler: bicubic(S, k), measured per block like the fractal zoom.
  const bicubic = bicubicUpscale(small, k);

  // 4 + 5. Per range block on the zoom-k canvas. A block that is `size` on S
  // covers `size * k` on the original/zoom-k canvas, at k-scaled coordinates.
  const transforms: Transform[] = encoding.transforms[0]!;
  const rows: StudyRow[] = [];
  for (let b = 0; b < transforms.length; b++) {
    const t = transforms[b]!;
    const bw = t.size * k;
    const bh = t.size * k;
    const ox = t.rx * k;
    const oy = t.ry * k;

    const origBlock = extractBlock(original, ox, oy, bw, bh);
    const zoomBlock = extractBlock(decoded, ox, oy, bw, bh);
    const bicubicBlock = extractBlock(bicubic, ox, oy, bw, bh);

    rows.push({
      image: name,
      k,
      blockIndex: b,
      x: ox,
      y: oy,
      collageRms: t.collageRms,
      localVariance: localVariance(origBlock),
      trueRms: rms(zoomBlock, origBlock),
      bicubicRms: rms(bicubicBlock, origBlock),
      startValue: DECODE_START_VALUE,
      iterations: DECODE_ITERATIONS,
    });
  }

  return { rows };
}

/**
 * Run the full study over a set of in-memory images across {@link STUDY_FACTORS}
 * (R1.2). Deterministic given the same images (R1.4): fixed start, fixed
 * iterations, raster block order. Incompatible (image, k) combinations are
 * skipped with a reason (R1.3); nothing throws for data issues.
 */
export function runStudy(
  images: readonly NamedImage[],
  options: { factors?: readonly number[]; params?: EncodeParams } = {},
): StudyResult {
  const factors = options.factors ?? STUDY_FACTORS;
  const params = options.params ?? DEFAULT_ENCODE_PARAMS;

  const rows: StudyRow[] = [];
  const skips: StudySkip[] = [];
  const measuredImages = new Set<string>();

  for (const image of images) {
    for (const k of factors) {
      const result = measureImageK(image, k, params);
      if ("rows" in result) {
        rows.push(...result.rows);
        measuredImages.add(image.name);
      } else {
        skips.push({ image: image.name, k, ...result.skip });
      }
    }
  }

  const meta: StudyMeta = {
    images: [...measuredImages],
    factors,
    startValue: DECODE_START_VALUE,
    iterations: DECODE_ITERATIONS,
    params,
  };

  return { rows, meta, skips, empty: rows.length === 0 };
}

/**
 * Load every decodable image under `dir` into named greyscale planes (R6.1).
 * Files the loader cannot decode are reported via `onSkip` and omitted, so the
 * study continues on the images it can read. The list is sorted by name for a
 * deterministic processing order (R1.4).
 */
export function loadStudyImages(
  dir: string,
  onSkip?: (name: string, reason: string) => void,
): NamedImage[] {
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch (err) {
    onSkip?.(dir, `cannot read directory: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }

  const images: NamedImage[] = [];
  for (const name of entries) {
    if (name === "SOURCES.md") continue;
    if (!isSupportedImage(name)) {
      onSkip?.(name, "unsupported format (only PNG is decoded for the study)");
      continue;
    }
    const plane = loadImagePlane(join(dir, name));
    if (plane === null) {
      onSkip?.(name, "could not decode (corrupt or unreadable PNG)");
      continue;
    }
    images.push({ name, plane });
  }
  return images;
}
