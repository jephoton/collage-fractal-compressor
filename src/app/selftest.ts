// /selftest page: detects WebGPU, runs the GPU cases sequentially and publishes
// window.__selftest. Encoder oracle cases are added by later tasks.

import { DEFAULT_ENCODE_PARAMS, encodeGrey } from "../core/encoder";
import { downsample2x, makePlane, rgbToYCbCr, type Plane } from "../core/image";
import { requiredLimits } from "../gpu/buffers";
import { encodeAuto, isFallbackCode } from "../gpu/auto";
import { requestGpuDevice, type FallbackCode, type GpuSuccess, type LimitSummary } from "../gpu/device";
import { computeStatsIntermediates, readbackFailure, type EncodeGpuOptions } from "../gpu/encoder";
import { domainGrid, indexOf } from "../gpu/layout";
import { checkInvariants, compareEncodings } from "../gpu/oracle";
import {
  DOWNSAMPLE_TOL,
  STATS_ABS_TOL,
  STATS_REL_TOL,
  compareWithTolerance,
  expectedDomainStats,
  expectedRangeStats,
} from "../gpu/statscheck";
import { QUADTREE_CASES, SELFTEST_CASES, generateImage, type CaseKind } from "./selftest-cases";
import { runDecodeCases, type DecodeShaderState } from "./selftest-decode";
import { loadColourPlanes, runColourCases } from "./selftest-colour";
import { runDrawerCases } from "./selftest-drawer";
import { runLadderCases, type LadderShaderState } from "./selftest-ladder";
import { runOverlapCases } from "./selftest-overlap";
import { runQuadtreeCase, runQuadtreeCases } from "./selftest-quadtree";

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
  /** Blocks whose exact (f64) error differs from the CPU best at all; null when not applicable. */
  differingBlocks: number | null;
  /** Blocks searched exactly on the host (completeness check failed); null when not applicable. */
  unresolvedBlocks: number | null;
  /** GPU encode wall clock (upload to Transform[], including host work); never summed with cpuMs. */
  gpuMs: number | null;
  /** Host part of gpuMs (refit, completeness, exact scans); null when not applicable. */
  hostMs: number | null;
  cpuMs: number | null;
  /** Backend that produced the encoding; null for cases that are not encodes (stats). */
  backend: "gpu" | "cpu" | null;
  /** Decode cases: true when reported as waiting for the author's decode.wgsl body; null for other cases. */
  waiting: boolean | null;
}

export interface SelftestEnv {
  userAgent: string;
  webgpu: boolean;
  adapter?: string;
  /** Set once the decode probe has run (not set on the forced-fallback and no-WebGPU paths). */
  decodeShader?: DecodeShaderState;
  /** Set once the ladder probe has run: "waiting" until ladder.wgsl writes output (effects task 10). */
  ladderShader?: LadderShaderState;
  failure?: { code: string; message: string };
  /** Set by ?forceFallback=<code>: the code that was forced. */
  forcedFallback?: string;
}

export interface SelftestState {
  status: "running" | "done";
  env: SelftestEnv;
  cases: CaseResult[];
  /** Set by ?bench=<photo> (dev only, adaptive-blocks task 12). */
  bench?: import("./selftest-bench").BenchReport;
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
  return { name, ok: false, detail, maxRatio: null, blocks: null, absAllowanceBlocks: null, differingBlocks: null, unresolvedBlocks: null, gpuMs: null, hostMs: null, cpuMs: null, backend: null, waiting: null };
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
    differingBlocks: null,
    unresolvedBlocks: null,
    gpuMs,
    hostMs: null,
    cpuMs: null,
    backend: null,
    waiting: null,
  };
}

interface EncodeCase {
  name: string;
  kind: CaseKind;
  size: number;
  seed: number;
  options?: EncodeGpuOptions;
  /** Exact-tie expectation (R9.4): every block picks domain index 0 (and iso 0 for "domain0-iso0"). */
  tie?: "domain0" | "domain0-iso0";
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

/**
 * Task 11 breadth: every SELFTEST_CASES entry (all kinds, sizes 32 to 256, plus
 * the 512 timing case), extra noise seeds and the two named exact-tie cases.
 * Constant and tiled-8 images must choose domain 0 in every block (R9.4).
 * ENCODE_CASES stay first and unchanged (the forced-fallback test uses two).
 */
const EXTRA_CASES: ReadonlyArray<EncodeCase> = [
  { name: "noise-32-s2", kind: "noise", size: 32, seed: 9001 },
  { name: "noise-32-s3", kind: "noise", size: 32, seed: 9002 },
  { name: "noise-64-s2", kind: "noise", size: 64, seed: 9003 },
  { name: "noise-128-s2", kind: "noise", size: 128, seed: 9004 },
  { name: "constant-tie", kind: "constant", size: 64, seed: 9005, tie: "domain0-iso0" },
  { name: "tiled8-tie", kind: "tiled-8", size: 64, seed: 9006, tie: "domain0" },
];

function breadthCases(): EncodeCase[] {
  const fromList: EncodeCase[] = SELFTEST_CASES.map((c) => ({
    name: c.name,
    kind: c.kind,
    size: c.width,
    seed: c.seed,
    ...(c.kind === "constant" ? { tie: "domain0-iso0" as const } : c.kind === "tiled-8" ? { tie: "domain0" as const } : {}),
  }));
  // The 512 timing case goes last so a slow case does not hide the others.
  return [
    ...ENCODE_CASES,
    ...EXTRA_CASES,
    ...fromList.filter((c) => c.name !== "timing-512"),
    ...fromList.filter((c) => c.name === "timing-512"),
  ];
}

/**
 * Encode through `encodeAuto` (GPU, or CPU when forced or failed), compare with
 * the CPU oracle, check the invariants. The GPU and CPU times stay separate: on
 * the GPU backend the CPU encode is run here as the oracle and timed on its own.
 */
async function runEncodePlane(
  gpu: GpuSuccess | undefined,
  name: string,
  plane: Plane,
  label: string,
  options: EncodeGpuOptions,
  forceFallback?: FallbackCode,
  tie?: EncodeCase["tie"],
): Promise<CaseResult> {
  const r = await encodeAuto(plane, DEFAULT_ENCODE_PARAMS, {
    ...(gpu ? { gpu } : {}),
    ...(forceFallback ? { forceFallback } : {}),
    encodeOptions: options,
  });
  let cpu = r.encoding;
  let cpuMs = r.timings.cpuMs;
  if (r.backend === "gpu") {
    const c0 = performance.now();
    cpu = encodeGrey(plane, DEFAULT_ENCODE_PARAMS);
    cpuMs = performance.now() - c0;
  }
  const cmp = compareEncodings(plane, r.encoding, cpu);
  const inv = checkInvariants(r.encoding, plane);
  // R9.4: in the exact-tie cases every block must choose domain index 0 (and iso 0 for a constant image).
  let tieBad = 0;
  if (tie) {
    const grid = domainGrid(plane.width, plane.height, DEFAULT_ENCODE_PARAMS.domainStride);
    for (const t of r.encoding.transforms[0] ?? []) {
      if (indexOf(grid, t.dx, t.dy) !== 0 || (tie === "domain0-iso0" && t.iso !== 0)) tieBad++;
    }
  }
  const ok = cmp.ok && inv.length === 0 && !cmp.mismatch && tieBad === 0 && (forceFallback === undefined || r.backend === "cpu");
  const bad = cmp.failures
    .slice(0, 3)
    .map((f) => `block ${f.index} gpu ${f.gpuErr.toPrecision(8)} cpu ${f.cpuErr.toPrecision(8)}`)
    .join("; ");
  const d = r.gpuDetail;
  const detail =
    `${label}: backend ${r.backend}` +
    (r.fallback ? ` (fallback [${r.fallback.code}] ${r.fallback.message})` : "") +
    `, worst gpuErr/cpuErr ${cmp.worstRatio.toPrecision(8)}, ${cmp.failures.length} blocks over bound` +
    `, ${cmp.absAllowanceBlocks} on abs allowance, ${cmp.differingBlocks} differ from CPU error` +
    (d
      ? `, ${d.unresolvedBlocks} of ${cmp.blocks} unresolved, ${d.dispatches} dispatch(es), device ${d.deviceMs.toFixed(1)} ms + host ${d.hostMs.toFixed(1)} ms`
      : "") +
    (tie ? `, tie check ${tieBad === 0 ? "ok" : `FAIL (${tieBad} blocks off domain 0)`}` : "") +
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
    differingBlocks: cmp.differingBlocks,
    unresolvedBlocks: d?.unresolvedBlocks ?? null,
    gpuMs: r.timings.gpuMs,
    hostMs: d?.hostMs ?? null,
    cpuMs,
    backend: r.backend,
    waiting: null,
  };
}
async function runEncodeCase(gpu: GpuSuccess | undefined, c: EncodeCase, forceFallback?: FallbackCode): Promise<CaseResult> {
  const plane = generateImage(c.kind, c.size, c.size, c.seed);
  return runEncodePlane(gpu, c.name, plane, `${c.kind} ${c.size}x${c.size} seed ${c.seed}`, c.options ?? {}, forceFallback, c.tie);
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
      c.waiting ? "WAITING" : c.ok ? "ok" : "FAIL",
      c.backend ?? "",
      c.detail,
      c.maxRatio === null ? "" : c.maxRatio.toExponential(2),
      c.blocks === null ? "" : String(c.blocks),
      c.absAllowanceBlocks === null ? "" : String(c.absAllowanceBlocks),
      c.differingBlocks === null ? "" : String(c.differingBlocks),
      c.unresolvedBlocks === null ? "" : String(c.unresolvedBlocks),
      c.gpuMs === null ? "" : c.gpuMs.toFixed(1),
      c.hostMs === null ? "" : c.hostMs.toFixed(1),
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

/**
 * ?forceFallback=<code>: run the encode cases with the GPU path skipped, as
 * though that failure occurred (R2.5). Needs no WebGPU, so it also runs where
 * WebGPU is missing.
 */
async function runForcedFallback(code: FallbackCode, userAgent: string): Promise<void> {
  const env: SelftestEnv = { userAgent, webgpu: false, forcedFallback: code };
  const cases: CaseResult[] = [];
  const status = document.getElementById("status");
  const envEl = document.getElementById("env");
  if (envEl) envEl.textContent = `Browser: ${userAgent}\nAdapter: not used (forced fallback)`;
  window.__selftest = { status: "running", env, cases };
  for (const c of ENCODE_CASES.slice(0, 2)) {
    if (status) status.textContent = `Running ${c.name} (forced fallback ${code})�`;
    cases.push(await runEncodeCase(undefined, c, code));
    render(cases);
  }
  // R13.4: the adaptive option falls back to the CPU quadtree too (synthetic cases only, no photo fetch).
  for (const c of QUADTREE_CASES.filter((q) => "kind" in q.source && q.size === 32 && q.variant === "default").slice(0, 1)) {
    if (status) status.textContent = `Running ${c.name} (forced fallback ${code})…`;
    cases.push(await runQuadtreeCase(undefined, c, (n, s) => loadPhotoPlane(n, s, "crop"), code));
    render(cases);
  }
  const backends = [...new Set(cases.map((c) => c.backend))].join(", ");
  const failed = cases.filter((c) => !c.ok).length;
  const msg = `Forced fallback [${code}]: backend ${backends}. ` + (failed === 0 ? `${cases.length} cases ok.` : `${failed} of ${cases.length} cases FAILED.`);
  if (status) status.textContent = msg;
  const backendEl = document.getElementById("backend");
  if (backendEl) backendEl.textContent = `Backend: ${backends}. Reason: [${code}] forced by ?forceFallback.`;
  window.__selftest = { status: "done", env, cases };
}

async function main(): Promise<void> {
  const userAgent = navigator.userAgent;
  const forced = new URLSearchParams(location.search).get("forceFallback");
  if (forced !== null) {
    if (!isFallbackCode(forced)) {
      const status = document.getElementById("status");
      if (status) status.textContent = `Unknown forceFallback code "${forced}".`;
      window.__selftest = { status: "done", env: { userAgent, webgpu: false, failure: { code: "bad-query", message: forced } }, cases: [] };
      return;
    }
    await runForcedFallback(forced, userAgent);
    return;
  }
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
  if (query.has("live") && query.get("colour") === "1") {
    // Dev only: colour timing check (colour spec task 13.2). Not part of `pnpm test:gpu`.
    const { runLiveColour } = await import("./selftest-live-colour");
    await runLiveColour(gpu, query.get("live") ?? "", loadColourPlanes);
    window.__selftest = { status: "done", env, cases };
    return;
  }
  if (query.has("live")) {
    // Dev only: live-slider smoke check (task 9). Not part of `pnpm test:gpu`.
    const { runLive } = await import("./selftest-live");
    await runLive(gpu, query.get("live") ?? "", (n, size) => loadPhotoPlane(n, size, "crop"));
    window.__selftest = { status: "done", env, cases };
    return;
  }
  if (query.has("bench")) {
    // Dev only: adaptive-blocks measurements (task 12). Not part of `pnpm test:gpu`.
    const { runBench } = await import("./selftest-bench");
    try {
      await runBench(gpu, query, (n, size) => loadPhotoPlane(n, size, "crop"));
    } catch {
      /* reported on the page and in window.__bench */
    }
    window.__selftest = { ...window.__selftest!, status: "done" };
    return;
  }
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
  for (const c of breadthCases()) {
    if (status) status.textContent = `Running ${c.name}…`;
    cases.push(await runEncodeCase(gpu, c));
    render(cases);
  }

  await runQuadtreeCases(gpu, (name, size) => loadPhotoPlane(name, size, "crop"), (c, name) => {
    if (status) status.textContent = `Running ${name}…`;
    cases.push(c);
    render(cases);
  });

  const decodeEl = document.getElementById("decode-status");
  env.decodeShader = await runDecodeCases(gpu, (c, name) => {
    if (status) status.textContent = `Running ${name}…`;
    cases.push(c);
    render(cases);
  });
  await runOverlapCases(gpu, (name, size) => loadPhotoPlane(name, size, "crop"), env.decodeShader, (c, name) => {
    if (status) status.textContent = `Running ${name}…`;
    cases.push(c);
    render(cases);
  });
  env.ladderShader = await runLadderCases(gpu, (name, size) => loadPhotoPlane(name, size, "crop"), env.decodeShader, (c, name) => {
    if (status) status.textContent = `Running ${name}…`;
    cases.push(c);
    render(cases);
  });
  await runDrawerCases(gpu, env.decodeShader, (c, name) => {
    const status = document.getElementById("status");
    if (status) status.textContent = `Running ${name}…`;
    cases.push(c);
    render(cases);
  });
  await runColourCases(gpu, loadColourPlanes, env.decodeShader, (c, name) => {
    const status = document.getElementById("status");
    if (status) status.textContent = `Running ${name}…`;
    cases.push(c);
    render(cases);
  });
  if (decodeEl) {
    decodeEl.textContent =
      env.decodeShader === "implemented"
        ? "Decode shader: implemented. Decode cases ran against the CPU reference."
        : "Decode shader: waiting for author (decode.wgsl body empty). GPU decode cases are WAITING, not run.";
  }

  const backendEl = document.getElementById("backend");
  if (backendEl) backendEl.textContent = `Backend: ${[...new Set(cases.map((c) => c.backend).filter((b) => b))].join(", ")}. Adapter: ${env.adapter ?? "none"}.`;
  const failed = cases.filter((c) => !c.ok).length;
  const waitingCount = cases.filter((c) => c.waiting).length;
  const tail = waitingCount > 0 ? ` ${waitingCount} waiting for author.` : "";
  if (status) status.textContent = (failed === 0 ? `Done. ${cases.length} cases ok.` : `Done. ${failed} of ${cases.length} cases FAILED.`) + tail;
  window.__selftest = { status: "done", env, cases };
}

void main();
