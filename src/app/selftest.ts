// /selftest page: detects WebGPU, runs the GPU cases sequentially and publishes
// window.__selftest. Encoder oracle cases are added by later tasks.

import { DEFAULT_ENCODE_PARAMS, encodeGrey } from "../core/encoder";
import { downsample2x, makePlane, rgbToYCbCr, type Plane } from "../core/image";
import { requiredLimits } from "../gpu/buffers";
import { requestGpuDevice, type GpuSuccess, type LimitSummary } from "../gpu/device";
import { computeStatsIntermediates, encodeGpu, readbackFailure, type EncodeGpuOptions } from "../gpu/encoder";
import { checkInvariants, compareEncodings } from "../gpu/oracle";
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
  /** Blocks that passed only thanks to ORACLE_ABS_TOL; null when not applicable. */
  absAllowanceBlocks: number | null;
  /** Blocks searched exactly on the host (completeness check failed); null when not applicable. */
  unresolvedBlocks: number | null;
  /** GPU encode wall clock (upload to Transform[], including host work); never summed with cpuMs. */
  gpuMs: number | null;
  /** Host part of gpuMs (refit, completeness, exact scans); null when not applicable. */
  hostMs: number | null;
  cpuMs: number | null;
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
  return { name, ok: false, detail, maxRatio: null, blocks: null, absAllowanceBlocks: null, unresolvedBlocks: null, gpuMs: null, hostMs: null, cpuMs: null };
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
  return {
    name: c.name,
    ok,
    detail,
    maxRatio: worst,
    blocks: got.domainCount + got.rangeCount,
    absAllowanceBlocks: null,
    unresolvedBlocks: null,
    gpuMs,
    hostMs: null,
    cpuMs: null,
  };
}

interface EncodeCase {
  name: string;
  kind: CaseKind;
  size: number;
  seed: number;
  options?: EncodeGpuOptions;
}

/**
 * First end-to-end encode cases (task 8). Debug small first (gpu.md): 32, then 64.
 * The two dispatch cases split the 64 ranges of a 64x64 image over several
 * dispatches: the cap of 5 leaves a last dispatch of 4 (narrower than the
 * others), and limit 4 with cap 10 gives 4x3 workgroup grids whose last row has
 * 2 workgroups past the dispatch end while still below the global range count.
 */
const ENCODE_CASES: ReadonlyArray<EncodeCase> = [
  { name: "tiny-32", kind: "noise", size: 32, seed: 8001 },
  { name: "random-64", kind: "noise", size: 64, seed: 8002 },
  { name: "multi-dispatch-64", kind: "noise", size: 64, seed: 8003, options: { maxRangesPerDispatch: 5 } },
  { name: "dispatch-tail-64", kind: "noise", size: 64, seed: 8004, options: { dispatchLimit: 4, maxRangesPerDispatch: 10 } },
];

/** Encode on the GPU and on the CPU, compare with the oracle, check the invariants. */
async function runEncodePlane(
  gpu: GpuSuccess,
  name: string,
  plane: Plane,
  label: string,
  options: EncodeGpuOptions,
): Promise<CaseResult> {
  const r = await encodeGpu(gpu, plane, DEFAULT_ENCODE_PARAMS, options);
  if (!r.ok) return fail(name, `${r.code}: ${r.message}`);
  const c0 = performance.now();
  const cpu = encodeGrey(plane, DEFAULT_ENCODE_PARAMS);
  const cpuMs = performance.now() - c0;
  const cmp = compareEncodings(plane, r.encoding, cpu);
  const inv = checkInvariants(r.encoding, plane);
  const ok = cmp.ok && inv.length === 0 && !cmp.mismatch;
  const bad = cmp.failures
    .slice(0, 3)
    .map((f) => `block ${f.index} gpu ${f.gpuErr.toPrecision(8)} cpu ${f.cpuErr.toPrecision(8)}`)
    .join("; ");
  const detail =
    `${label}: worst gpuErr/cpuErr ${cmp.worstRatio.toPrecision(8)}, ${cmp.failures.length} blocks over bound` +
    `, ${cmp.absAllowanceBlocks} on abs allowance, ${r.unresolvedBlocks} of ${cmp.blocks} unresolved` +
    `, ${r.dispatches} dispatch(es), device ${r.deviceMs.toFixed(1)} ms + host ${r.hostMs.toFixed(1)} ms` +
    (cmp.mismatch ? `, MISMATCH ${cmp.mismatch}` : "") +
    (inv.length > 0 ? `, INVARIANTS ${inv.slice(0, 3).map((v) => `#${v.index} ${v.reason}`).join("; ")}` : "") +
    (bad ? `, FAILURES ${bad}` : "");
  return {
    name,
    ok,
    detail,
    maxRatio: cmp.worstRatio,
    blocks: cmp.blocks,
    absAllowanceBlocks: cmp.absAllowanceBlocks,
    unresolvedBlocks: r.unresolvedBlocks,
    gpuMs: r.gpuMs,
    hostMs: r.hostMs,
    cpuMs,
  };
}

async function runEncodeCase(gpu: GpuSuccess, c: EncodeCase): Promise<CaseResult> {
  const plane = generateImage(c.kind, c.size, c.size, c.seed);
  return runEncodePlane(gpu, c.name, plane, `${c.kind} ${c.size}x${c.size} seed ${c.seed}`, c.options ?? {});
}

// ---------------------------------------------------------------------------
// Real-photo measurement (dev only, task 8). Open /selftest?photos=name,name&size=128
// (&mode=crop). Photos come from test-images/; this replaces the case list and
// is not part of `pnpm test:gpu`.
// ---------------------------------------------------------------------------

/** Greyscale plane (BT.601 luma, rounded to 8 bits) of test-images/<name>.png, resized or cropped to size x size. */
async function loadPhotoPlane(name: string, size: number, mode: "resize" | "crop"): Promise<Plane> {
  if (!/^[a-z0-9-]+$/i.test(name)) throw new Error(`bad photo name ${name}`);
  const url = new URL(`../../test-images/${name}.png`, import.meta.url);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`cannot load ${name}.png: HTTP ${resp.status}`);
  const bmp = await createImageBitmap(await resp.blob());
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no 2d canvas context");
  ctx.imageSmoothingQuality = "high";
  if (mode === "resize") {
    // Centre square of the photo, resampled to size x size.
    const side = Math.min(bmp.width, bmp.height);
    ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  } else {
    // Native-resolution centre crop.
    ctx.drawImage(bmp, (bmp.width - size) / 2, (bmp.height - size) / 2, size, size, 0, 0, size, size);
  }
  const rgba = ctx.getImageData(0, 0, size, size).data;
  const data = new Float32Array(size * size);
  for (let i = 0; i < data.length; i++) {
    const y = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y;
    data[i] = Math.min(255, Math.max(0, Math.round(y)));
  }
  return makePlane(size, size, data);
}

async function runPhotoCases(gpu: GpuSuccess, query: URLSearchParams): Promise<CaseResult[]> {
  const names = (query.get("photos") ?? "").split(",").filter((s) => s);
  const size = Number(query.get("size") ?? "128");
  const mode = query.get("mode") === "crop" ? "crop" : "resize";
  const out: CaseResult[] = [];
  for (const n of names) {
    const name = `photo-${n}-${size}-${mode}`;
    try {
      const plane = await loadPhotoPlane(n, size, mode);
      const res = await runEncodePlane(gpu, name, plane, `${n} ${size}x${size} ${mode}`, {});
      out.push(res);
    } catch (e) {
      out.push(fail(name, e instanceof Error ? e.message : String(e)));
    }
  }
  return out;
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
      c.absAllowanceBlocks === null ? "" : String(c.absAllowanceBlocks),
      c.unresolvedBlocks === null ? "" : String(c.unresolvedBlocks),
      c.gpuMs === null ? "" : c.gpuMs.toFixed(1),
      c.cpuMs === null ? "" : c.cpuMs.toFixed(1),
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
  const query = new URLSearchParams(location.search);
  if (query.has("photos")) {
    if (status) status.textContent = "Running real-photo measurement…";
    cases.push(...(await runPhotoCases(gpu, query)));
    render(cases);
    if (status) status.textContent = `Done. ${cases.length} photo cases.`;
    window.__selftest = { status: "done", env, cases };
    return;
  }
  for (const c of STATS_CASES) {
    if (status) status.textContent = `Running ${c.name}…`;
    cases.push(await runStatsCase(gpu, c));
    render(cases);
  }
  for (const c of ENCODE_CASES) {
    if (status) status.textContent = `Running ${c.name}…`;
    cases.push(await runEncodeCase(gpu, c));
    render(cases);
  }

  const failed = cases.filter((c) => !c.ok).length;
  if (status) status.textContent = failed === 0 ? `Done. ${cases.length} cases ok.` : `Done. ${failed} of ${cases.length} cases FAILED.`;
  window.__selftest = { status: "done", env, cases };
}

void main();
