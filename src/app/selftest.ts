// /selftest page: detects WebGPU, runs the GPU cases sequentially and publishes
// window.__selftest. Encoder oracle cases are added by later tasks.

import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { downsample2x, type Plane } from "../core/image";
import { requiredLimits } from "../gpu/buffers";
import { requestGpuDevice, type GpuSuccess, type LimitSummary } from "../gpu/device";
import { computeStatsIntermediates, readbackFailure } from "../gpu/encoder";
import {
  DOWNSAMPLE_TOL,
  STATS_ABS_TOL,
  STATS_REL_TOL,
  compareWithTolerance,
  expectedDomainStats,
  expectedRangeStats,
} from "../gpu/statscheck";
import { generateImage, type CaseKind } from "./selftest-cases";

export interface CaseResult {
  name: string;
  ok: boolean;
  detail: string;
  /** Worst error as a multiple of the allowed tolerance (<= 1 passes); null when not applicable. */
  maxRatio: number | null;
  /** Blocks (or domains) checked; null when not applicable. */
  blocks: number | null;
  gpuMs: number | null;
}

export interface SelftestEnv {
  userAgent: string;
  webgpu: boolean;
  adapter?: string;
  failure?: { code: string; message: string };
}

export interface SelftestState {
  status: "running" | "done";
  env: SelftestEnv;
  cases: CaseResult[];
}

declare global {
  interface Window {
    __selftest?: SelftestState;
  }
}

/** Pass 1 and 2 cases (R6): image kind, size, seed. Debug small first (gpu.md). */
const STATS_CASES: ReadonlyArray<{ name: string; kind: CaseKind; size: number; seed: number }> = [
  { name: "stats-noise-32", kind: "noise", size: 32, seed: 7001 },
  { name: "stats-noise-64", kind: "noise", size: 64, seed: 7002 },
  { name: "stats-smooth-128", kind: "smooth-noise", size: 128, seed: 7003 },
  { name: "stats-highcontrast-64", kind: "high-contrast", size: 64, seed: 7004 },
  { name: "stats-gradient-64", kind: "gradient", size: 64, seed: 7005 },
  { name: "stats-constant-32", kind: "constant", size: 32, seed: 7006 },
];

function fail(name: string, detail: string): CaseResult {
  return { name, ok: false, detail, maxRatio: null, blocks: null, gpuMs: null };
}

async function runStatsCase(
  gpu: GpuSuccess,
  c: { name: string; kind: CaseKind; size: number; seed: number },
): Promise<CaseResult> {
  const plane: Plane = generateImage(c.kind, c.size, c.size, c.seed);
  const t0 = performance.now();
  let result;
  try {
    result = await computeStatsIntermediates(gpu.device, plane, DEFAULT_ENCODE_PARAMS);
  } catch (e) {
    const f = readbackFailure(e);
    return fail(c.name, `${f.code}: ${f.message}`);
  }
  const gpuMs = performance.now() - t0;
  if (!result.ok) return fail(c.name, `${result.code}: ${result.message}`);
  const got = result.value;

  const half = compareWithTolerance(got.half, downsample2x(plane).data, DOWNSAMPLE_TOL, 0);
  const dom = compareWithTolerance(
    got.domainStats,
    expectedDomainStats(plane, DEFAULT_ENCODE_PARAMS.domainStride),
    STATS_ABS_TOL,
    STATS_REL_TOL,
  );
  const rng = compareWithTolerance(got.rangeStats, expectedRangeStats(plane), STATS_ABS_TOL, STATS_REL_TOL);

  // R6.4: a constant image has constant domains and ranges; Saa_c and Sbb_c must be exactly 0.
  let exactZero = true;
  if (c.kind === "constant") {
    for (const s of [got.domainStats, got.rangeStats]) {
      for (let i = 1; i < s.length; i += 2) if (s[i] !== 0) exactZero = false;
    }
  }

  const ok = half.ok && dom.ok && rng.ok && exactZero;
  const worst = Math.max(half.worst, dom.worst, rng.worst);
  const detail =
    `${c.kind} ${c.size}x${c.size} seed ${c.seed}: ` +
    `half ${half.ok ? "ok" : "FAIL"} (${half.worst.toExponential(2)}x tol), ` +
    `domains ${dom.ok ? "ok" : "FAIL"} (${dom.worst.toExponential(2)}x, n=${got.domainCount}), ` +
    `ranges ${rng.ok ? "ok" : "FAIL"} (${rng.worst.toExponential(2)}x, n=${got.rangeCount})` +
    (c.kind === "constant" ? `, exact zero ${exactZero ? "ok" : "FAIL"}` : "");
  return { name: c.name, ok, detail, maxRatio: worst, blocks: got.domainCount + got.rangeCount, gpuMs };
}

function render(cases: CaseResult[]): void {
  const body = document.getElementById("cases");
  if (!body) return;
  body.replaceChildren();
  for (const c of cases) {
    const tr = document.createElement("tr");
    const cells = [
      c.name,
      c.ok ? "ok" : "FAIL",
      c.detail,
      c.maxRatio === null ? "" : c.maxRatio.toExponential(2),
      c.blocks === null ? "" : String(c.blocks),
      c.gpuMs === null ? "" : c.gpuMs.toFixed(1),
    ];
    for (const text of cells) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    body.append(tr);
  }
}

async function main(): Promise<void> {
  const userAgent = navigator.userAgent;
  // Largest image the page will encode (the 512x512 timing case).
  const gpu = await requestGpuDevice(navigator.gpu, {
    required: requiredLimits(512, 512, DEFAULT_ENCODE_PARAMS),
  });

  const env: SelftestEnv = gpu.ok
    ? { userAgent, webgpu: true, adapter: gpu.adapter.label }
    : { userAgent, webgpu: false, failure: { code: gpu.code, message: gpu.message } };
  const limits: LimitSummary | undefined = gpu.ok ? gpu.limits : undefined;
  const cases: CaseResult[] = [];

  const status = document.getElementById("status");
  const envEl = document.getElementById("env");
  if (envEl) {
    envEl.textContent = `Browser: ${env.userAgent}\nAdapter: ${env.adapter ?? "none"}`;
    if (limits) {
      const shown = Object.entries(limits).map(([k, v]) => `${k}: ${v}`).join("\n");
      envEl.textContent += `\nLimits:\n${shown}`;
    }
  }

  if (!gpu.ok) {
    if (status) status.textContent = `WebGPU unavailable [${gpu.code}]: ${gpu.message}`;
    window.__selftest = { status: "done", env, cases };
    return;
  }

  window.__selftest = { status: "running", env, cases };
  for (const c of STATS_CASES) {
    if (status) status.textContent = `Running ${c.name}…`;
    cases.push(await runStatsCase(gpu, c));
    render(cases);
  }

  const failed = cases.filter((c) => !c.ok).length;
  if (status) status.textContent = failed === 0 ? `Done. ${cases.length} cases ok.` : `Done. ${failed} of ${cases.length} cases FAILED.`;
  window.__selftest = { status: "done", env, cases };
}

void main();
