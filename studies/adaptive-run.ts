/**
 * CLI for the adaptive-blocks quality study (`pnpm study:adaptive`, spec
 * adaptive-blocks task 3). Loads the study photos, takes 256x256 greyscale
 * centre crops, runs the sweep, writes studies/results/adaptive.csv and prints
 * a summary. A multi-minute CPU run (overlap rows especially).
 */

import { join } from "node:path";
import {
  ADAPTIVE_COLUMNS,
  CSV_OUT,
  EXTRA_PHOTOS,
  NAMED_PHOTOS,
  STUDY_CROP,
  THRESHOLDS,
  centreCrop,
  kneeIndex,
  meanCurve,
  runAdaptiveStudy,
  writeAdaptiveCsv,
  type AdaptiveRow,
} from "./adaptive";
import { loadImagePlane } from "./lib/load-image";

function main(): number {
  const photos: { name: string; crop: NonNullable<ReturnType<typeof centreCrop>> }[] = [];
  for (const name of [...NAMED_PHOTOS, ...EXTRA_PHOTOS]) {
    const plane = loadImagePlane(join("test-images", `${name}.png`));
    const crop = plane ? centreCrop(plane, STUDY_CROP) : null;
    if (!crop) {
      console.warn(`skipped ${name}: missing, undecodable or smaller than ${STUDY_CROP}x${STUDY_CROP}`);
      continue;
    }
    photos.push({ name, crop });
  }
  if (!NAMED_PHOTOS.every((n) => photos.some((p) => p.name === n))) {
    console.error("The three photos named in R14.1 must all load.");
    return 1;
  }
  console.log(`Photos: ${photos.map((p) => p.name).join(", ")}`);

  const t0 = performance.now();
  const rows = runAdaptiveStudy(photos, {
    log: (m) => console.log(`  ${m}`),
    // Overlap at the knee of the mean zoom-1 PSNR vs leaf-count curve and the
    // next higher threshold.
    overlapThresholds: (rs: readonly AdaptiveRow[]) => {
      const curve = meanCurve(rs);
      const k = kneeIndex(curve.map((c) => c.leaves), curve.map((c) => c.psnrZ1));
      const picks = [curve[k]!.threshold];
      const next = THRESHOLDS.find((t) => t > picks[0]!);
      if (next !== undefined) picks.push(next);
      console.log(`Knee (suggested by chord distance): threshold ${picks[0]}; overlap at ${picks.join(", ")}`);
      return picks;
    },
  });
  writeAdaptiveCsv(rows, CSV_OUT);

  console.log(`\nMean over ${photos.length} photos (default strides 16/8/4):`);
  console.log("threshold  leaves  PSNR z1  PSNR z2");
  for (const c of meanCurve(rows)) {
    console.log(`${String(c.threshold).padStart(9)}  ${c.leaves.toFixed(0).padStart(6)}  ${c.psnrZ1.toFixed(2).padStart(7)}  ${c.psnrZ2.toFixed(2).padStart(7)}`);
  }
  console.log(`\nWrote ${rows.length} rows (${ADAPTIVE_COLUMNS.length} columns) to ${CSV_OUT} in ${((performance.now() - t0) / 1000).toFixed(0)} s.`);
  return 0;
}

process.exitCode = main();
