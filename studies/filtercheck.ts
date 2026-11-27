/**
 * CLI for the filter-check study (`pnpm study:filters`; spec effects, task 16,
 * design D14, R13). Can a plain pixel filter, fitted to an effect's output from
 * the untouched decode, reproduce the effect? Pure fits live in `filters.ts`.
 *
 * Protocol (R13.2): for each named photo, a 256x256 greyscale centre crop is
 * encoded with `encodeQuadtree` at the default parameters. The baseline P is
 * `decodeReal` for 12 iterations from mid-grey (128). Each effect output T is
 * decoded the same way (12 iterations from 128) from the same encoding with s, o
 * from `composeSO` (domain means of the photo) and isometries from `composeIsos`:
 * dream lambda = 1, abstraction lambda = -0.75, negative t = 0.85, kaleidoscope
 * e = 4. Competitors (R13.3) are fitted to T from P; see `measureEffect`.
 *
 * Options:
 *   --overlap   also run the checks on the overlapped decode (four shifted
 *               quadtree grids, blended); minutes more on the CPU. Off by default.
 *               The aligned fit then uses grid 0's leaves (the unshifted grid).
 *   --crop=N    crop size (default 256); smaller values are for smoke tests only.
 *
 * Writes studies/results/filters.csv and prints a summary with the claim rule
 * verdict (R13.6) and the limits of the sample (R13.7). Uses src/core only.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makePlane, type Plane } from "../src/core/image";
import { encodeQuadtree, DEFAULT_QUADTREE_PARAMS } from "../src/core/quadtree";
import { decodeReal, toRealTransforms, type RealTransform } from "../src/core/realdecode";
import {
  DEFAULT_SETTINGS,
  composeIsos,
  composeSO,
  domainMeans,
  type EffectSettings,
} from "../src/core/effects";
import {
  encodeOverlapped,
  shiftedPlane,
  cropPlane,
  blendPlanes,
  blendWeights,
  type OverlappedEncoding,
} from "../src/core/overlap";
import type { Isometry } from "../src/core/isometry";
import type { Transform } from "../src/core/encoder";
import { NAMED_PHOTOS, centreCrop } from "./adaptive";
import { loadImagePlane } from "./lib/load-image";
import {
  CLAIM_GAIN_DB,
  CLAIM_PSNR_DB,
  claimVerdict,
  filterRowsToCsv,
  measureEffect,
  type FilterRow,
} from "./filters";

export const CSV_OUT = "studies/results/filters.csv";
export const DECODE_START = 128;
export const DECODE_ITERS = 12;
const DEFAULT_CROP = 256;

/** The four effects of R13.2 at their study settings. */
export const STUDY_EFFECTS: readonly { readonly name: string; readonly settings: EffectSettings }[] = [
  { name: "dream", settings: { ...DEFAULT_SETTINGS, lambda: 1 } },
  { name: "abstraction", settings: { ...DEFAULT_SETTINGS, lambda: -0.75 } },
  { name: "negative", settings: { ...DEFAULT_SETTINGS, negative: 0.85 } },
  { name: "kaleidoscope", settings: { ...DEFAULT_SETTINGS, kaleidoscope: 4 } },
];

/** Transforms with s, o from composeSO and isometries from composeIsos (time 0, shimmer off). */
export function applyEffect(
  ts: readonly RealTransform[],
  means: Float32Array,
  settings: EffectSettings,
  sMax: number,
): RealTransform[] {
  const so = composeSO(ts, means, settings, 0, sMax);
  const isos = composeIsos(ts, settings);
  return ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]!, iso: isos[i]! as Isometry }));
}

function grey(width: number, height: number): Plane {
  return makePlane(width, height, new Float32Array(width * height).fill(DECODE_START));
}

function decode(width: number, height: number, ts: readonly RealTransform[]): Plane {
  return decodeReal(width, height, ts, grey(width, height), 1, DECODE_ITERS);
}

/** Overlapped decode (zoom 1) where each grid's transforms pass through `edit` first. */
function decodeOverlappedWith(
  enc: OverlappedEncoding,
  edit: (ts: RealTransform[], gridPlane: Plane) => RealTransform[],
  photo: Plane,
): Plane {
  const start = grey(enc.width, enc.height);
  const canvases = enc.grids.map((grid, g) => {
    const shift = enc.shifts[g]!;
    const ts = edit(toRealTransforms(grid), shiftedPlane(photo, shift, enc.pad));
    const full = decodeReal(grid.width, grid.height, ts, shiftedPlane(start, shift, enc.pad), 1, DECODE_ITERS);
    return cropPlane(full, shift[0], shift[1], enc.width, enc.height);
  });
  return blendPlanes(canvases, blendWeights(enc, 1));
}

/** Rows for one photo: every effect on the single-grid decode, and on the overlapped decode if asked. */
export function runPhoto(
  name: string,
  photo: Plane,
  opts: { overlap: boolean; log?: (m: string) => void },
): FilterRow[] {
  const log = opts.log ?? (() => {});
  const params = DEFAULT_QUADTREE_PARAMS;
  const sMax = params.quant.sMax;
  const { width: W, height: H } = photo;
  const rows: FilterRow[] = [];

  const enc = encodeQuadtree(photo, params);
  const leaves = enc.transforms[0]!;
  const ts = toRealTransforms(enc);
  const means = domainMeans(ts, photo);
  const baseline = decode(W, H, ts);
  log(`${name}: ${leaves.length} leaves`);
  for (const fx of STUDY_EFFECTS) {
    const target = decode(W, H, applyEffect(ts, means, fx.settings, sMax));
    const row = measureEffect(name, fx.name, "quadtree", baseline, target, leaves);
    log(`${name} ${fx.name}: baseline ${row.psnrBaseline.toFixed(2)} dB, best ${row.bestCompetitor.toFixed(2)} dB`);
    rows.push(row);
  }

  if (opts.overlap) {
    const oenc = encodeOverlapped(photo, params);
    // Grid 0 is unshifted; its leaves inside the photo tile the photo.
    const grid0: Transform[] = oenc.grids[0]!.transforms[0]!.filter(
      (t) => t.rx + t.size <= W && t.ry + t.size <= H,
    );
    const obase = decodeOverlappedWith(oenc, (g) => g, photo);
    for (const fx of STUDY_EFFECTS) {
      const target = decodeOverlappedWith(
        oenc,
        (g, plane) => applyEffect(g, domainMeans(g, plane), fx.settings, sMax),
        photo,
      );
      const row = measureEffect(name, fx.name, "overlap", obase, target, grid0);
      log(`${name} ${fx.name} (overlap): baseline ${row.psnrBaseline.toFixed(2)} dB, best ${row.bestCompetitor.toFixed(2)} dB`);
      rows.push(row);
    }
  }
  return rows;
}

function parseArgs(argv: readonly string[]): { overlap: boolean; crop: number } {
  let overlap = false;
  let crop = DEFAULT_CROP;
  for (const a of argv) {
    if (a === "--overlap") overlap = true;
    else if (a.startsWith("--crop=")) crop = Number(a.slice("--crop=".length));
    else throw new Error(`unknown option ${a} (use --overlap, --crop=N)`);
  }
  if (!Number.isInteger(crop) || crop < 32 || crop % 16 !== 0) {
    throw new Error(`--crop must be a multiple of 16, at least 32; got ${crop}`);
  }
  return { overlap, crop };
}

const f2 = (v: number): string => v.toFixed(2).padStart(7);

function main(): number {
  const { overlap, crop } = parseArgs(process.argv.slice(2));
  const photos: { name: string; plane: Plane }[] = [];
  for (const name of NAMED_PHOTOS) {
    const plane = loadImagePlane(join("test-images", `${name}.png`));
    const c = plane ? centreCrop(plane, crop) : null;
    if (!c) {
      console.error(`${name}: missing, undecodable or smaller than ${crop}x${crop}. R13.2 needs all three photos.`);
      return 1;
    }
    photos.push({ name, plane: c });
  }
  console.log(`Photos: ${photos.map((p) => p.name).join(", ")} (${crop}x${crop} greyscale centre crops)`);
  if (crop !== DEFAULT_CROP) console.log(`Note: crop ${crop} is not the R13.2 protocol (256); smoke run only.`);

  const t0 = performance.now();
  const rows: FilterRow[] = [];
  for (const p of photos) rows.push(...runPhoto(p.name, p.plane, { overlap, log: (m) => console.log(`  ${m}`) }));

  // A smoke run (non-protocol crop) must not overwrite the study's CSV.
  const out = crop === DEFAULT_CROP ? CSV_OUT : CSV_OUT.replace(/\.csv$/, `-crop${crop}.csv`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, filterRowsToCsv(rows));

  console.log("\nPSNR (dB) of each competitor against the effect output; baseline = untouched decode.");
  console.log("photo                variant   effect        baseline  tone+k  leafAl  leafSh    gain");
  for (const r of rows) {
    console.log(
      `${r.photo.padEnd(20)} ${r.variant.padEnd(9)} ${r.effect.padEnd(12)} ${f2(r.psnrBaseline)}  ${f2(r.psnrToneKernel)} ${f2(r.psnrLeafAligned)} ${f2(r.psnrLeafShifted)} ${f2(r.gainDb)}`,
    );
  }

  console.log(
    `\nClaim rule (R13.6): "only the fractal code does this" only if, on every photo, the best competitor gains < ${CLAIM_GAIN_DB} dB and stays < ${CLAIM_PSNR_DB} dB.`,
  );
  const variants = [...new Set(rows.map((r) => r.variant))];
  for (const v of variants) {
    for (const fx of STUDY_EFFECTS) {
      const rs = rows.filter((r) => r.variant === v && r.effect === fx.name);
      const verdict = claimVerdict(rs.map((r) => ({ baselinePsnr: r.psnrBaseline, competitorPsnr: r.bestCompetitor })));
      const gains = rs.map((r) => r.gainDb.toFixed(2)).join(", ");
      console.log(`  ${v.padEnd(9)} ${fx.name.padEnd(12)} ${verdict.padEnd(20)} (gains ${gains} dB)`);
    }
  }

  console.log(
    `\nLimits: three photos, one ${crop}x${crop} centre crop each, greyscale only, one encoder setting ` +
      `(encodeQuadtree defaults), ${DECODE_ITERS} iterations from mid-grey, one setting per effect ` +
      `(dream 1, abstraction -0.75, negative 0.85, kaleidoscope 4; shimmer not tested). ` +
      `The competitors are fitted to the effect output itself, so they are an optimistic bound for a filter. ` +
      `Do not generalise beyond this sample.`,
  );
  console.log(`\nWrote ${rows.length} rows to ${out} in ${((performance.now() - t0) / 1000).toFixed(0)} s.`);
  return 0;
}

process.exitCode = main();
