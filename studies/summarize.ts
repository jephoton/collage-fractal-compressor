/**
 * Study summary and go/no-go (confidence-study R5.1-R5.3; design.md "Key
 * decisions"). Milestone M2 produces the numbers; this module turns a
 * {@link StudyResult} into the printed summary the author reads before writing
 * the go/no-go decision document (author-owned task 9 — not written here).
 *
 * Per k (R5.1): Spearman(collageRms, trueRms) and Spearman(localVariance,
 * trueRms), each with a bootstrap 95% confidence interval. The bootstrap
 * resamples whole images, not blocks: blocks from one photo are related, and
 * treating them as independent gave intervals 3-10x too narrow. The report also
 * gives the paired gap (collage minus variance, per resample) and how many
 * images collage wins on. The go/no-go (R5.2)
 * compares the two *intervals*, not the point estimates (design.md: a single
 * Spearman number over a handful of images is noisy). "Collage beats variance"
 * means the collage interval clearly sits above the variance interval
 * (non-overlapping: collage.lo > variance.hi). The report states the image set,
 * block count and k values (R5.3), plus the recorded determinism settings
 * (startValue, iterations) so it is fully self-describing.
 *
 * Determinism (R1.4): the bootstrap uses a fixed seed and resample count defined
 * here, so the same StudyResult always yields the same report string. Node
 * script only (studies/); imports from src/core and studies/lib (allowed
 * direction), never the reverse.
 */

import { bootstrapByGroup, type BootstrapResult } from "./lib/bootstrap";
import { spearman } from "../src/core/metrics";
import type { StudyResult, StudyRow, StudySkip } from "./confidence";

/**
 * Fixed bootstrap settings for the summary (R1.4 determinism, design.md: ~1000
 * resamples). Constant, not caller-supplied, so the printed intervals reproduce
 * exactly across runs.
 */
export const SUMMARY_BOOTSTRAP_SEED = 20_260_204; // Kiroween 2026 deadline date, as a nod
export const SUMMARY_BOOTSTRAP_RESAMPLES = 1000;

/**
 * The bootstrap needs at least two paired observations; below this the CI is
 * meaningless, so a k with too few blocks is reported as "too few blocks"
 * rather than crashing or pretending to have an interval.
 */
export const MIN_BLOCKS_FOR_BOOTSTRAP = 2;

/** Resampling whole images needs at least two images at a given k. */
export const MIN_IMAGES_FOR_BOOTSTRAP = 2;

/** Go/no-go verdict for a single k (or the whole study). */
export type Verdict = "go" | "no-go" | "undetermined";

/** The two predictor CIs plus the verdict for one k. */
export interface KSummary {
  readonly k: number;
  /** Blocks measured at this k (across all images). */
  readonly blocks: number;
  /**
   * Spearman(collageRms, trueRms) CI, or null when there are too few blocks to
   * bootstrap.
   */
  readonly collage: BootstrapResult | null;
  /** Spearman(localVariance, trueRms) CI, or null when too few blocks. */
  readonly variance: BootstrapResult | null;
  /** Collage minus variance Spearman, paired per resample; null when undecidable. */
  readonly gap: BootstrapResult | null;
  /** Distinct images measured at this k. */
  readonly images: number;
  /** Images on which collage's own Spearman exceeds variance's. */
  readonly imageWins: number;
  /** Verdict for this k alone. */
  readonly verdict: Verdict;
  /** Plain-language sentence explaining the verdict for this k. */
  readonly sentence: string;
}

/** The whole-study summary: per-k results, metadata echo, and the report text. */
export interface StudySummary {
  /** Per-k results in the order the study's factors were run. */
  readonly perK: KSummary[];
  /** Image basenames that produced rows. */
  readonly images: string[];
  /** k values the study attempted. */
  readonly factors: readonly number[];
  /** Total blocks measured across all images and k. */
  readonly totalBlocks: number;
  /** Recorded determinism settings (R5.3), echoed from the run metadata. */
  readonly startValue: number;
  readonly iterations: number;
  /** Bootstrap settings used for the intervals (R1.4). */
  readonly bootstrapSeed: number;
  readonly bootstrapResamples: number;
  /**
   * Overall verdict: "go" only if at least one k is a go and no k contradicts
   * it with a no-go; "undetermined" when no k could be decided (no data / too
   * few blocks); "no-go" otherwise.
   */
  readonly verdict: Verdict;
  /** The formatted, human-readable report (what `pnpm study` prints). */
  readonly report: string;
}

/**
 * Decide whether the collage interval beats the variance interval (R5.2).
 * "Beats" = the intervals do not overlap and collage sits above variance, i.e.
 * `collage.lo > variance.hi` (design.md: compare intervals, not point
 * estimates). Either CI being null (too few blocks) is "undetermined".
 */
export function verdictFromCIs(
  collage: BootstrapResult | null,
  variance: BootstrapResult | null,
): { verdict: Verdict; sentence: string } {
  if (collage === null || variance === null) {
    return {
      verdict: "undetermined",
      sentence:
        "undetermined — too few blocks to bootstrap a confidence interval for this k.",
    };
  }
  const beats = collage.lo > variance.hi;
  if (beats) {
    return {
      verdict: "go",
      sentence:
        `GO — collage error beats the variance baseline: its 95% interval ` +
        `[${fmt(collage.lo)}, ${fmt(collage.hi)}] sits entirely above variance's ` +
        `[${fmt(variance.lo)}, ${fmt(variance.hi)}] (collage low ${fmt(collage.lo)} > variance high ${fmt(variance.hi)}).`,
    };
  }
  return {
    verdict: "no-go",
    sentence:
      `NO-GO — collage error does not clearly beat the variance baseline: its 95% interval ` +
      `[${fmt(collage.lo)}, ${fmt(collage.hi)}] overlaps or falls below variance's ` +
      `[${fmt(variance.lo)}, ${fmt(variance.hi)}] (collage low ${fmt(collage.lo)} is not above variance high ${fmt(variance.hi)}).`,
  };
}

/** Pick `xs` at `idx` (indices may repeat after resampling). */
function pick(xs: readonly number[], idx: readonly number[]): number[] {
  return idx.map((i) => xs[i]!);
}

/** Summarise one k: image-level CIs (or null), the paired gap, wins and the verdict. */
function summariseK(rows: readonly StudyRow[], k: number): KSummary {
  const rowsK = rows.filter((r) => r.k === k);
  const blocks = rowsK.length;
  const groups = rowsK.map((r) => r.image);
  const imageNames = [...new Set(groups)];
  const images = imageNames.length;
  const collage = rowsK.map((r) => r.collageRms);
  const variance = rowsK.map((r) => r.localVariance);
  const truth = rowsK.map((r) => r.trueRms);

  const undecided = (sentence: string): KSummary => ({
    k, blocks, collage: null, variance: null, gap: null, images, imageWins: 0,
    verdict: "undetermined", sentence,
  });
  if (blocks < MIN_BLOCKS_FOR_BOOTSTRAP) {
    return undecided(
      blocks === 0
        ? `undetermined — no blocks were measured at k=${k}.`
        : `undetermined — only ${blocks} block(s) at k=${k}; need at least ${MIN_BLOCKS_FOR_BOOTSTRAP} to bootstrap an interval.`,
    );
  }
  if (images < MIN_IMAGES_FOR_BOOTSTRAP) {
    return undecided(
      `undetermined — only ${images} image at k=${k}; need at least ${MIN_IMAGES_FOR_BOOTSTRAP} to resample whole images.`,
    );
  }

  const [collageCI, varianceCI, gapCI] = bootstrapByGroup(
    groups,
    (idx) => {
      const t = pick(truth, idx);
      const c = spearman(pick(collage, idx), t);
      const v = spearman(pick(variance, idx), t);
      return [c, v, c - v];
    },
    { seed: SUMMARY_BOOTSTRAP_SEED, resamples: SUMMARY_BOOTSTRAP_RESAMPLES },
  ) as [BootstrapResult, BootstrapResult, BootstrapResult];

  let imageWins = 0;
  for (const name of imageNames) {
    const idx = groups.flatMap((g, i) => (g === name ? [i] : []));
    if (idx.length < 2) continue;
    const t = pick(truth, idx);
    if (spearman(pick(collage, idx), t) > spearman(pick(variance, idx), t)) imageWins++;
  }

  const { verdict, sentence } = verdictFromCIs(collageCI, varianceCI);
  return { k, blocks, collage: collageCI, variance: varianceCI, gap: gapCI, images, imageWins, verdict, sentence };
}

/**
 * Fold the per-k verdicts into one overall verdict: "go" if at least one k is a
 * go and no k is a no-go; "no-go" if any k is a no-go; otherwise "undetermined"
 * (nothing decidable). This is deliberately conservative — a single k that
 * fails blocks the overall go, matching the honesty rules (brief §5.5).
 */
function overallVerdict(perK: readonly KSummary[]): Verdict {
  const verdicts = perK.map((s) => s.verdict);
  if (verdicts.includes("no-go")) return "no-go";
  if (verdicts.includes("go")) return "go";
  return "undetermined";
}

/** Format a number to three decimals for the report (CIs live in [-1, 1]). */
function fmt(x: number): string {
  return x.toFixed(3);
}

/**
 * Build the no-data report body when the study produced no rows. If every skip
 * is the pending author-owned zoom>1 decoder, say so explicitly (and that the
 * pipeline is ready); otherwise summarise the skip reasons. Go/no-go is
 * undetermined in either case.
 */
function noDataBody(skips: readonly StudySkip[]): string {
  const lines: string[] = [];
  lines.push("No per-block measurements were produced, so go/no-go is UNDETERMINED.");
  if (skips.length === 0) {
    lines.push(
      "No (image, k) combinations were attempted — check that test-images/ holds usable images.",
    );
    return lines.join("\n");
  }
  const allPending = skips.every((s) => s.pendingDecoder);
  if (allPending) {
    lines.push(
      "Every (image, k) was skipped because the zoom>1 decoder is still pending the",
    );
    lines.push(
      "author's work (learning track L2 / src/core/decoder.ts). The study pipeline is",
    );
    lines.push(
      "ready and will produce numbers as soon as zoom>1 decoding lands; re-run then.",
    );
  } else {
    lines.push(`All ${skips.length} (image, k) combination(s) were skipped. Reasons:`);
    for (const s of skips) {
      lines.push(`  - ${s.image} @ k=${s.k}: ${s.reason}`);
    }
  }
  return lines.join("\n");
}

/** Render one k's block of the report. */
function renderK(s: KSummary): string {
  const lines: string[] = [];
  lines.push(`k=${s.k} (${s.blocks} block${s.blocks === 1 ? "" : "s"}):`);
  if (s.collage && s.variance && s.gap) {
    lines.push(
      `  collage  Spearman = ${fmt(s.collage.estimate)}  95% CI [${fmt(s.collage.lo)}, ${fmt(s.collage.hi)}]`,
    );
    lines.push(
      `  variance Spearman = ${fmt(s.variance.estimate)}  95% CI [${fmt(s.variance.lo)}, ${fmt(s.variance.hi)}]`,
    );
    lines.push(
      `  gap (collage - variance) = ${fmt(s.gap.estimate)}  95% CI [${fmt(s.gap.lo)}, ${fmt(s.gap.hi)}]`,
    );
    lines.push(`  collage better on ${s.imageWins} of ${s.images} images`);
  }
  lines.push(`  ${s.sentence}`);
  return lines.join("\n");
}

/**
 * Summarise a {@link StudyResult} (R5.1-R5.3): compute per-k Spearman CIs for
 * collage and variance against true error, decide go/no-go per k and overall,
 * and build a plain-text report. Deterministic: the bootstrap seed and resample
 * count are fixed, so the same result always yields the same report (R1.4).
 *
 * Degenerate cases never crash: an empty study (no rows) produces a report that
 * states no data was produced and why (pending decoder vs other skips), with an
 * undetermined verdict; a k with fewer than {@link MIN_BLOCKS_FOR_BOOTSTRAP}
 * blocks is reported as "too few blocks" rather than bootstrapped.
 */
export function summarizeStudy(result: StudyResult): StudySummary {
  const { rows, meta, skips, empty } = result;

  const perK: KSummary[] = meta.factors.map((k) => summariseK(rows, k));
  const totalBlocks = rows.length;
  const verdict = empty ? "undetermined" : overallVerdict(perK);

  // --- Build the report text. -------------------------------------------
  const header: string[] = [];
  header.push("=== Confidence study summary ===");
  header.push(
    `Images: ${meta.images.length > 0 ? meta.images.join(", ") : "(none produced data)"}`,
  );
  header.push(`k values: ${meta.factors.join(", ")}`);
  header.push(`Total blocks measured: ${totalBlocks}`);
  header.push(
    `Determinism: start=${meta.startValue}, iterations=${meta.iterations}; ` +
      `bootstrap seed=${SUMMARY_BOOTSTRAP_SEED}, resamples=${SUMMARY_BOOTSTRAP_RESAMPLES}`,
  );
  header.push("Intervals: 95%, resampling whole images (blocks within a photo are not independent)");

  const body: string[] = [];
  if (empty) {
    body.push(noDataBody(skips));
  } else {
    for (const s of perK) body.push(renderK(s));
    body.push("");
    body.push(`Overall: ${overallLine(verdict)}`);
  }

  const report = [...header, "", ...body].join("\n");

  return {
    perK,
    images: meta.images,
    factors: meta.factors,
    totalBlocks,
    startValue: meta.startValue,
    iterations: meta.iterations,
    bootstrapSeed: SUMMARY_BOOTSTRAP_SEED,
    bootstrapResamples: SUMMARY_BOOTSTRAP_RESAMPLES,
    verdict,
    report,
  };
}

/** Plain-language overall go/no-go line (R5.2). */
function overallLine(verdict: Verdict): string {
  switch (verdict) {
    case "go":
      return "GO — collage error beats the variance baseline; ship the confidence heat-map.";
    case "no-go":
      return "NO-GO — collage error does not clearly beat the variance baseline; relabel the overlay honestly (provenance is unaffected).";
    case "undetermined":
      return "UNDETERMINED — not enough data to decide; see above.";
  }
}
