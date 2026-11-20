/**
 * CLI entrypoint for the confidence study (confidence-study R1.1, R6.3). This
 * is the thing `pnpm study` runs. It wires the pipeline ({@link runStudy},
 * {@link loadStudyImages}, {@link writeStudyCsv}) to the summary
 * ({@link summarizeStudy}) and the filesystem.
 *
 * Why a separate entrypoint and not a `main()` in confidence.ts: summarize.ts
 * imports from confidence.ts, so putting the summary call inside confidence.ts
 * would create a circular import. Keeping confidence.ts as the pure pipeline
 * (as its module doc states) and composing both here avoids that and keeps the
 * import direction one-way (run.ts -> {confidence, summarize} -> src/core).
 *
 * Behaviour:
 *   1. Load images from test-images/ via loadStudyImages, logging every skip.
 *   2. If no usable images (R6.3): print what to add to test-images/ and set a
 *      non-zero exit code, then return without running the study. This is the
 *      expected state until the author supplies study images (task 2).
 *   3. Otherwise: run the study, write the CSV to CSV_OUTPUT_PATH, print the
 *      go/no-go summary report, and print where the CSV was written.
 *
 * Node script only (studies/); never imported by the app bundle.
 */

import {
  runStudy,
  loadStudyImages,
  writeStudyCsv,
  CSV_OUTPUT_PATH,
  STUDY_FACTORS,
} from "./confidence";
import { summarizeStudy } from "./summarize";

/** Where the study reads its images from (R6.1). */
export const STUDY_IMAGE_DIR = "test-images";

/**
 * The actionable message printed when test-images/ holds no usable images
 * (R6.3). It names the directory, what belongs there, and where to record
 * licences, so the author knows exactly what to do next.
 */
function noImagesMessage(): string {
  return [
    `No usable study images found in ${STUDY_IMAGE_DIR}/.`,
    "",
    "The confidence study needs a few high-resolution, licence-clean PNG",
    `images in ${STUDY_IMAGE_DIR}/ (only PNG is decoded for the study). Add them,`,
    `then record the source and licence for each in ${STUDY_IMAGE_DIR}/SOURCES.md`,
    "(see the brief §8: DIV2K sample or public-domain Library of Congress /",
    "Wikimedia Commons photographs; check the licence before use).",
    "",
    `Then re-run \`pnpm study\`. It measures each image at k in {${STUDY_FACTORS.join(", ")}}.`,
  ].join("\n");
}

/**
 * Run the study end-to-end and report. Returns a process exit code (0 = ran and
 * produced a summary; 1 = no usable images, R6.3) rather than calling
 * process.exit directly, so it stays testable and lets Node flush stdout.
 */
export function main(): number {
  console.log(`Confidence study — loading images from ${STUDY_IMAGE_DIR}/ ...`);

  const images = loadStudyImages(STUDY_IMAGE_DIR, (name, reason) => {
    console.warn(`  skipped ${name}: ${reason}`);
  });

  if (images.length === 0) {
    console.error("");
    console.error(noImagesMessage());
    return 1;
  }

  console.log(
    `Loaded ${images.length} image(s): ${images.map((i) => i.name).join(", ")}`,
  );
  console.log(`Running study at k in {${STUDY_FACTORS.join(", ")}} ...`);

  const result = runStudy(images);

  // Log any (image, k) skips so the author sees why a combination produced no rows.
  for (const skip of result.skips) {
    console.warn(`  skipped ${skip.image} @ k=${skip.k}: ${skip.reason}`);
  }

  const csv = writeStudyCsv(result.rows, CSV_OUTPUT_PATH);
  const rowCount = csv.split("\n").filter((line) => line.length > 0).length - 1; // minus header

  const summary = summarizeStudy(result);
  console.log("");
  console.log(summary.report);
  console.log("");
  console.log(
    `Wrote ${Math.max(rowCount, 0)} per-block row(s) to ${CSV_OUTPUT_PATH}.`,
  );

  return 0;
}

process.exitCode = main();
