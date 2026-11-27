// GPU quadtree oracle cases of /selftest (adaptive-blocks spec, R10, R13.4).
//
// Each case encodes an image with `encodeAuto({ adaptive })` (GPU, or CPU when
// forced or failed) and with the CPU `encodeQuadtree`, then compares them with
// `compareQuadtrees`: same leaf set (threshold-edge differences accepted), per
// leaf GPU error <= CPU best * (1 + 1e-4) + 1e-2 grey squared, invariants.

import { encodeAuto } from "../gpu/auto";
import type { FallbackCode, GpuSuccess } from "../gpu/device";
import { compareQuadtrees } from "../gpu/oracle";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree, type QuadtreeParams } from "../core/quadtree";
import type { Plane } from "../core/image";
import type { CaseResult } from "./selftest";
import { QUADTREE_CASES, QUADTREE_LOW_THRESHOLD, generateImage, type QuadtreeCase } from "./selftest-cases";

export type PhotoLoader = (name: string, size: number) => Promise<Plane>;

export function quadtreeParamsFor(c: QuadtreeCase): QuadtreeParams {
  return c.variant === "low" ? { ...DEFAULT_QUADTREE_PARAMS, splitThreshold: QUADTREE_LOW_THRESHOLD } : DEFAULT_QUADTREE_PARAMS;
}

function failResult(name: string, detail: string): CaseResult {
  return {
    name, ok: false, detail, maxRatio: null, blocks: null, absAllowanceBlocks: null, differingBlocks: null,
    unresolvedBlocks: null, gpuMs: null, hostMs: null, cpuMs: null, backend: null, waiting: null,
  };
}

/** Run one quadtree case. `gpu` undefined plus `forceFallback` runs the CPU path (R13.4). */
export async function runQuadtreeCase(
  gpu: GpuSuccess | undefined,
  c: QuadtreeCase,
  loadPhoto: PhotoLoader,
  forceFallback?: FallbackCode,
): Promise<CaseResult> {
  try {
    const plane =
      "photo" in c.source ? await loadPhoto(c.source.photo, c.size) : generateImage(c.source.kind, c.size, c.size, c.source.seed);
    const params = quadtreeParamsFor(c);
    const r = await encodeAuto(plane, params, {
      ...(gpu ? { gpu } : {}),
      ...(forceFallback ? { forceFallback } : {}),
      adaptive: params,
    });
    // CPU oracle, timed on its own (never summed with the GPU time).
    let cpu = r.encoding;
    let cpuMs = r.timings.cpuMs;
    if (r.backend === "gpu") {
      const t0 = performance.now();
      cpu = encodeQuadtree(plane, params);
      cpuMs = performance.now() - t0;
    }
    const cmp = compareQuadtrees(plane, r.encoding, cpu, params);
    const wantCpu = forceFallback !== undefined;
    const backendOk = wantCpu ? r.backend === "cpu" : r.backend === "gpu";
    // R10.5: the low-threshold cases must search all three Levels.
    const levels = r.levels ?? [];
    const levelsOk = c.variant !== "low" || wantCpu || levels.length === 3;
    const ok = cmp.ok && backendOk && levelsOk;

    const sizes = Object.entries(cmp.leavesPerSize)
      .sort((a, b) => Number(b[0]) - Number(a[0]))
      .map(([s, n]) => `${s}:${n}`)
      .join(" ");
    const unresolvedPerLevel = levels.map((l) => `${l.size}:${l.unresolved}/${l.ranges}`).join(" ");
    const edges = cmp.setDifferences.length;
    const rejected = cmp.setDifferences.filter((d) => !d.acceptedAtEdge);
    const first = rejected[0] ?? cmp.setDifferences[0];
    const detail =
      `${"photo" in c.source ? c.source.photo : c.source.kind} ${c.size}x${c.size} ${c.variant} (threshold ${params.splitThreshold}): ` +
      `backend ${r.backend}` +
      (r.fallback ? ` (fallback [${r.fallback.code}] ${r.fallback.message})` : "") +
      `, leaves per size ${sizes} (cpu ${cmp.cpuLeaves} leaves)` +
      (unresolvedPerLevel ? `, unresolved/ranges per level ${unresolvedPerLevel}` : "") +
      `, worst gpuErr/cpuErr ${cmp.worstRatio.toPrecision(8)}, ${cmp.failures.length} leaves over bound` +
      `, ${cmp.absAllowanceBlocks} on abs allowance, ${cmp.errorDifferingLeaves} of ${cmp.commonLeaves} common leaves differ in error` +
      `, ${edges} leaf-set differences (${edges - rejected.length} at threshold edge, ${rejected.length} rejected)` +
      (first ? `, first at (${first.rx},${first.ry},${first.size}) leaf in ${first.leafIn}, cpuErr ${first.cpuErr.toPrecision(6)} vs threshold ${first.thresholdErr.toPrecision(6)}` : "") +
      (cmp.mismatch ? `, MISMATCH ${cmp.mismatch}` : "") +
      (cmp.invariants.length > 0 ? `, INVARIANTS ${cmp.invariants.slice(0, 3).map((v) => `#${v.index} ${v.reason}`).join("; ")}` : "") +
      (cmp.failures.length > 0
        ? `, FAILURES ${cmp.failures.slice(0, 3).map((f) => `(${f.rx},${f.ry},${f.size}) gpu ${f.gpuErr.toPrecision(8)} cpu ${f.cpuErr.toPrecision(8)}`).join("; ")}`
        : "") +
      (backendOk ? "" : `, WRONG BACKEND ${r.backend}`) +
      (levelsOk ? "" : `, only ${levels.length} of 3 levels searched`) +
      `, gpu ${r.timings.gpuMs === null ? "n/a" : r.timings.gpuMs.toFixed(1)} ms, cpu ${cpuMs === null ? "n/a" : cpuMs.toFixed(1)} ms`;
    return {
      name: c.name,
      ok,
      detail,
      maxRatio: cmp.worstRatio,
      blocks: cmp.gpuLeaves,
      absAllowanceBlocks: cmp.absAllowanceBlocks,
      differingBlocks: cmp.errorDifferingLeaves + edges,
      unresolvedBlocks: r.gpuDetail?.unresolvedBlocks ?? null,
      gpuMs: r.timings.gpuMs,
      hostMs: r.gpuDetail?.hostMs ?? null,
      cpuMs,
      backend: r.backend,
      waiting: null,
    };
  } catch (e) {
    return failResult(c.name, `error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** All quadtree cases in debug order (32, 64, 128, photo). `onCase` is called after each. */
export async function runQuadtreeCases(
  gpu: GpuSuccess,
  loadPhoto: PhotoLoader,
  onCase: (result: CaseResult, name: string) => void,
): Promise<void> {
  for (const c of QUADTREE_CASES) onCase(await runQuadtreeCase(gpu, c, loadPhoto), c.name);
}
