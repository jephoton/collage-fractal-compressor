/**
 * CLI for the ladder quality study (`pnpm study:ladder`, effects task 15.1).
 * Writes studies/results/ladder.csv and prints a summary.
 */

import { join } from "node:path";
import { NAMED_PHOTOS, STUDY_CROP, centreCrop } from "./adaptive";
import { LADDER_CSV_OUT, ladderStudyForPhoto, writeLadderCsv, type LadderRow } from "./ladderstudy";
import { loadImagePlane } from "./lib/load-image";

function main(): number {
  const t0 = performance.now();
  const rows: LadderRow[] = [];
  for (const name of NAMED_PHOTOS) {
    const plane = loadImagePlane(join("test-images", `${name}.png`));
    const crop = plane ? centreCrop(plane, STUDY_CROP) : null;
    if (!crop) {
      console.error(`${name}: missing, undecodable or smaller than ${STUDY_CROP}x${STUDY_CROP}`);
      return 1;
    }
    console.log(`  ${name}`);
    rows.push(...ladderStudyForPhoto(name, crop));
  }
  writeLadderCsv(rows, LADDER_CSV_OUT);
  console.log("\nphoto                  K  leaves  ladder~iter  ladder~orig  iter~orig  bicubic~orig (PSNR dB)");
  for (const r of rows) {
    console.log(
      `${r.photo.padEnd(20)} ${String(r.K).padStart(2)} ${String(r.leaves).padStart(7)} ` +
        `${r.psnrLadderVsIter.toFixed(2).padStart(12)} ${r.psnrLadderVsOrig.toFixed(2).padStart(12)} ` +
        `${r.psnrIterVsOrig.toFixed(2).padStart(10)} ${r.psnrBicubicVsOrig.toFixed(2).padStart(13)}`,
    );
  }
  console.log(`\nWrote ${rows.length} rows to ${LADDER_CSV_OUT} in ${((performance.now() - t0) / 1000).toFixed(0)} s.`);
  return 0;
}

process.exitCode = main();
