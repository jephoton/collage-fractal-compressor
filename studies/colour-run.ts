/**
 * CLI for the colour quality study (`pnpm study:colour`, colour spec task 13.1).
 * Reads test-images/colour/<name>.png (8-bit RGB), takes a 256 x 256 centre crop, writes
 * studies/results/colour.csv and prints a summary.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { COLOUR_CROP, COLOUR_CSV_OUT, COLOUR_PHOTOS, colourStudyForPhoto, cropRgba, writeColourCsv, type ColourRow } from "./colourstudy";

function loadRgba(path: string): { width: number; height: number; data: Uint8ClampedArray } | null {
  try {
    const png = PNG.sync.read(readFileSync(path));
    return { width: png.width, height: png.height, data: new Uint8ClampedArray(png.data) };
  } catch {
    return null;
  }
}

function main(): number {
  const t0 = performance.now();
  const rows: ColourRow[] = [];
  for (const name of COLOUR_PHOTOS) {
    const img = loadRgba(join("test-images", "colour", `${name}.png`));
    if (!img || img.width < COLOUR_CROP || img.height < COLOUR_CROP) {
      console.error(`${name}: missing, undecodable or smaller than ${COLOUR_CROP}x${COLOUR_CROP} (test-images/colour/${name}.png)`);
      return 1;
    }
    console.log(`  ${name}`);
    rows.push(colourStudyForPhoto(name, cropRgba(img.data, img.width, img.height, COLOUR_CROP), COLOUR_CROP));
  }
  writeColourCsv(rows, COLOUR_CSV_OUT);
  console.log("\nZoom 2 of a 128x128 colour image against the 256x256 original (PSNR dB)");
  console.log("photo                leaves Y/Cb/Cr     RGB ladder  RGB bicubic   Y ladder  Y bicubic");
  for (const r of rows) {
    console.log(
      `${r.photo.padEnd(20)} ${`${r.leavesY}/${r.leavesCb}/${r.leavesCr}`.padEnd(17)} ` +
        `${r.psnrRgbLadder.toFixed(2).padStart(10)} ${r.psnrRgbBicubic.toFixed(2).padStart(12)} ` +
        `${r.psnrYLadder.toFixed(2).padStart(10)} ${r.psnrYBicubic.toFixed(2).padStart(10)}`,
    );
  }
  console.log(
    "\nLimits: four photos, one centre crop each, CPU quadtree defaults per plane, 12 iterations from mid-grey, " +
      "zoom 2 only, 4:2:0 chroma with pixel repetition. Do not generalise beyond this sample.",
  );
  console.log(`Wrote ${rows.length} rows to ${COLOUR_CSV_OUT} in ${((performance.now() - t0) / 1000).toFixed(0)} s.`);
  return 0;
}

process.exitCode = main();
