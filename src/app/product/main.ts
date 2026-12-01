/**
 * The product page (product-ui task 7.2; design D1 to D9). Wiring only: the state machine is
 * `state.ts`, sizing is `photoprep.ts`, encoding is `encodejob.ts`, the live view is `liveview.ts`,
 * the drawer is `drawer.ts`. This file turns DOM events into App_State events, runs the commands
 * the reducer returns, and renders the state.
 */
import { animateSettings, ANIMATION_HZ_DEFAULT, type AnimationSpec } from "../../core/animate";
import { controlsFor, DEFAULT_SETTINGS, type EffectSettings } from "../../core/effects";
import type { Isometry } from "../../core/isometry";
import { BASE_ZOOM, clampView, panBy, zoomAt, type View } from "../../core/viewport";
import { isFallbackCode } from "../../gpu/auto";
import { requestGpuDevice, type FallbackCode, type GpuFailure, type GpuResult, type GpuSuccess } from "../../gpu/device";
import { LiveViewer } from "../../gpu/liveviewer";
import { ISOMETRY_NAMES, PRODUCT_EFFECTS, PRODUCT_SAMPLES, PRODUCT_ZOOM_MAX, sampleUrl } from "./config";
import { initMethod } from "./method";
import { syncAllFills, syncFill } from "./fill";
import { runCpuJob, runGpuJob, type CpuJob, type EncodeOutput, type JobDeps, type WorkerLike } from "./encodejob";
import { decodeImage, prepare, type Prepared } from "./input";
import { CpuLiveView, GpuLiveView, type CpuSource, type LiveView } from "./liveview";
import { INITIAL_STATE, reduce, type AppEvent, type AppState, type Command, type PreparedPhoto } from "./state";

// ---------------------------------------------------------------------------
// Page-level state outside the reducer: resources the commands create.
// ---------------------------------------------------------------------------

const query = new URLSearchParams(location.search);
const forced = query.get("forceFallback");
const forceLoss = query.get("forceLoss") === "1";
const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

let state: AppState = INITIAL_STATE;
let gpuStatus: GpuResult | null = null;
/** The decoded original of the current photo, kept so a CPU restart can re-prepare it. */
let original: { bitmap: ImageBitmap; name: string } | null = null;
/** What each job actually encoded (the CPU path prepares at a smaller size). */
const jobInputs = new Map<number, Prepared>();
const jobOutputs = new Map<number, { output: EncodeOutput; backend: "gpu" | "cpu" }>();
let cpuJob: CpuJob | null = null;
let view: LiveView | null = null;
let liveSize = { width: 0, height: 0 };
let viewState: View = { zoom: BASE_ZOOM, cx: 0, cy: 0 };
let idle = false;
let inputSeq = 0;
let lossInjected = false;
let elapsedTimer: number | undefined;
/** The effects clock of the last live frame (drives the live-value markers; null before one). */
let lastTimeSec: number | null = null;
/** The job whose elapsed time the loading panel is counting. */
let elapsedJob: number | null = null;
/** The last working frame times in ms (for the measurement of task 10; not shown in the UI). */
const frameTimes: number[] = [];

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

declare global {
  interface Window {
    __product?: {
      state: string; backend: string | null; jobId: number; idle: boolean; width: number; height: number;
      frameTimes(): number[]; encodeMs: number | null; checksum(): Promise<string>;
      /** GPU encodes still running (an abandoned one counts until it has stopped). */
      gpuEncoding(): number;
    };
  }
}

function fnv1a(bytes: Uint8ClampedArray): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function publish(): void {
  window.__product = {
    state: state.kind,
    backend: state.kind === "live" || state.kind === "loading" ? state.backend : null,
    jobId: state.jobId,
    idle,
    width: liveSize.width,
    height: liveSize.height,
    frameTimes: () => [...frameTimes],
    encodeMs: state.kind === "live" ? state.encodeMs : null,
    checksum: async () => (view ? fnv1a((await view.snapshotRgba()).data) : ""),
    gpuEncoding: () => gpuRunning,
  };
}

// ---------------------------------------------------------------------------
// Encode deps (one device for the session)
// ---------------------------------------------------------------------------

/** The one device request of the session, shared by startup and any job started before it ends. */
let gpuReady: Promise<GpuResult> | null = null;

async function acquire(): Promise<GpuResult> {
  if (!gpuStatus) gpuStatus = await (gpuReady ??= requestGpuDevice().then(watchLoss));
  return gpuStatus;
}

/**
 * Switch the live view to the CPU as soon as the device is lost, not at the next input (device-loss
 * probe, 2026-11-27: an idle GPU view kept a stale picture until a slider moved). A loss during an
 * encode is handled by the job, and with the drawer open by the paused live loop once it closes.
 */
function watchLoss(g: GpuResult): GpuResult {
  if (g.ok) {
    void g.device.lost.then((info) => {
      if (state.kind !== "live" || state.drawerOpen || !(view instanceof GpuLiveView)) return;
      onGpuFailure({ ok: false, code: "device-lost", message: `The GPU device was lost (${String(info.reason)}): ${info.message || "no message"}` });
    });
  }
  return g;
}

const deps: JobDeps = {
  acquire,
  gpuEncode: async (gpu, plane, params, options) => (await import("../../gpu/qtencoder")).encodeGpuQuadtree(gpu, plane, params, options),
  makeWorker: () => new Worker(new URL("./encode.worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike,
  clock: () => performance.now(),
};

// ---------------------------------------------------------------------------
// Dispatch and commands
// ---------------------------------------------------------------------------

function dispatch(event: AppEvent): void {
  const r = reduce(state, event);
  state = r.state;
  for (const c of r.commands) run(c);
  render();
}

function run(c: Command): void {
  switch (c.type) {
    case "announce":
      $("status").textContent = c.text;
      return;
    case "cancelJob":
      cpuJob?.cancel();
      cpuJob = null;
      gpuAbort?.abort();
      gpuAbort = null;
      jobInputs.delete(c.id);
      return;
    case "destroyView":
      view?.destroy();
      view = null;
      return;
    case "startJob":
      void startJob(c.id, c.photo, c.backend);
      return;
    case "createView":
      void createView(c.id);
      return;
  }
}

/**
 * A job may act (store results, start the worker, dispatch) only while the page is still loading
 * it. Cancel, PrepRejected and Dismiss keep the job id, so the id alone is not enough (review, task 12).
 */
const isCurrent = (id: number): boolean => state.kind === "loading" && state.jobId === id;

/** The running GPU encode's abort handle, and the chain that keeps GPU encodes one at a time. */
let gpuAbort: AbortController | null = null;
let gpuQueue: Promise<unknown> = Promise.resolve();
let gpuRunning = 0;

/** Drop the stored inputs and outputs of every job but `id` (one photo's planes and encodings is plenty). */
function retainOnly(id: number): void {
  for (const k of [...jobInputs.keys()]) if (k !== id) jobInputs.delete(k);
  for (const k of [...jobOutputs.keys()]) if (k !== id) jobOutputs.delete(k);
}

async function startJob(id: number, photo: PreparedPhoto, backend: "gpu" | "cpu"): Promise<void> {
  retainOnly(id);
  let prepared = photo.data as Prepared;
  showPreview(prepared);
  if (backend === "gpu") {
    jobInputs.set(id, prepared);
    // An abandoned encode stops at its next host turn; wait for it so two encodes never share the device.
    const ctl = new AbortController();
    gpuAbort = ctl;
    const before = gpuQueue;
    const job = before.then(async () => {
      gpuRunning++;
      try {
        return await runGpuJob(prepared.request, deps, ctl.signal);
      } finally {
        gpuRunning--;
      }
    });
    gpuQueue = job.catch(() => undefined);
    let r;
    try {
      r = await job;
    } catch (e) {
      if (isCurrent(id)) dispatch({ type: "JobFailed", id, message: "This photo could not be encoded.", details: e instanceof Error ? e.message : String(e) });
      return;
    } finally {
      if (gpuAbort === ctl) gpuAbort = null;
    }
    if (!isCurrent(id) || (!r.ok && r.cancelled)) return;
    if (r.ok) {
      jobOutputs.set(id, { output: r.result, backend: "gpu" });
      dispatch({ type: "JobDone", id, encodeMs: r.ms, backend: "gpu", ...(r.adapter ? { adapter: r.adapter } : {}) });
      return;
    }
    dispatch({ type: "JobFellBack", id, code: r.code, message: gpuMessage(r.code, r.message) });
    if (!isCurrent(id)) return;
  } else if (gpuStatus && !gpuStatus.ok && state.kind === "loading" && !state.notice) {
    dispatch({ type: "JobFellBack", id, code: gpuStatus.code, message: gpuMessage(gpuStatus.code, gpuStatus.message) });
  }
  // CPU path: re-prepare at the CPU size, then encode in the worker.
  if (prepared.width > 128 || prepared.height > 128) {
    if (!original) return;
    const re = prepare(original.bitmap, original.name, "cpu");
    if (!re.ok) {
      dispatch({ type: "PrepRejected", message: re.message, next: re.next, fatal: true });
      return;
    }
    prepared = re.prepared;
    showPreview(prepared);
  }
  jobInputs.set(id, prepared);
  cpuJob = runCpuJob(prepared.request, deps);
  const r = await cpuJob.promise;
  cpuJob = null;
  if (!isCurrent(id) || (!r.ok && r.cancelled)) return;
  if (!r.ok) {
    dispatch({ type: "JobFailed", id, message: "The CPU encoder could not encode this photo.", details: `${r.code}: ${r.message}` });
    return;
  }
  jobOutputs.set(id, { output: r.result, backend: "cpu" });
  dispatch({ type: "JobDone", id, encodeMs: r.ms, backend: "cpu" });
}

function gpuMessage(code: string, message: string): string {
  switch (code) {
    case "no-webgpu":
      return "This browser has no WebGPU, so Collage runs a smaller (128-pixel), slower version on the CPU. Chrome, Edge and recent Safari and Firefox support WebGPU.";
    case "no-adapter":
    case "device-request-failed":
      return "No usable GPU was found, so Collage runs a smaller (128-pixel), slower version on the CPU. Try another browser, or check that hardware acceleration is on.";
    case "device-lost":
      return "The GPU stopped responding, so Collage switched to a smaller (128-pixel), slower version on the CPU. Reload the page to try the GPU again.";
    case "limit-insufficient":
      return "This GPU cannot hold this photo, so Collage runs a smaller (128-pixel) version on the CPU.";
    default:
      return `The GPU path failed (${message}), so Collage runs a smaller (128-pixel), slower version on the CPU.`;
  }
}

// ---------------------------------------------------------------------------
// Live view
// ---------------------------------------------------------------------------

function freshCanvas(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.id = "live-canvas";
  c.dataset.testid = "live-canvas";
  c.width = width;
  c.height = height;
  c.tabIndex = 0;
  c.setAttribute("role", "img");
  $("stage").replaceChildren(c);
  return c;
}

/** Pair the encoding with the planes it was made from; null if they disagree (never expected). */
function sourceOf(output: EncodeOutput, prepared: Prepared): CpuSource | null {
  const req = prepared.request;
  if (output.kind === "grey" && req.kind === "grey") return { kind: "grey", encoding: output.encoding, plane: req.plane };
  if (output.kind === "colour" && req.kind === "colour") return { kind: "colour", encoding: output.encoding, planes: req.planes };
  return null;
}

async function createView(id: number): Promise<void> {
  const out = jobOutputs.get(id);
  const prepared = jobInputs.get(id);
  const isLive = (): boolean => state.kind === "live" && state.jobId === id;
  if (!out || !prepared || !isLive()) return;
  const { width, height } = prepared;
  const canvas = freshCanvas(width, height);
  $("stage").closest<HTMLElement>(".stage-frame")?.style.setProperty("--ar", String(width / height)); // the CSS fits the photo to the viewport
  liveSize = { width, height };
  viewState = homeView(width, height);
  lastTimeSec = null; // a new view starts its own effects clock
  resetControls();
  const source = sourceOf(out.output, prepared);
  if (!source) {
    dispatch({ type: "PrepRejected", message: "The encoded photo does not match its planes, so it cannot be shown.", next: "Try the photo again, or reload the page.", fatal: true });
    return;
  }
  let made: LiveView;
  if (out.backend === "gpu" && gpuStatus?.ok) {
    const gpu: GpuSuccess = gpuStatus;
    const r =
      source.kind === "grey"
        ? await LiveViewer.create(gpu, { encoding: source.encoding, photo: source.plane, canvas, effects: PRODUCT_EFFECTS })
        : await LiveViewer.create(gpu, {
            encoding: source.encoding.y,
            photo: source.planes.y,
            canvas,
            effects: PRODUCT_EFFECTS,
            colour: {
              cb: { encoding: source.encoding.cb, plane: source.planes.cb },
              cr: { encoding: source.encoding.cr, plane: source.planes.cr },
            },
          });
    if (!r.ok) {
      onGpuFailure(r);
      return;
    }
    made = new GpuLiveView(r.viewer, out.output.kind === "colour");
  } else {
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      dispatch({ type: "PrepRejected", message: "The page could not get a 2D canvas.", next: "Reload the page.", fatal: true });
      return;
    }
    const img = ctx.createImageData(width, height);
    const draw = (rgba: Uint8ClampedArray): void => {
      img.data.set(rgba);
      ctx.putImageData(img, 0, 0);
    };
    made = new CpuLiveView(source, width, height, draw, PRODUCT_EFFECTS);
  }
  if (!isLive()) {
    made.destroy();
    return;
  }
  view = made;
  // Bring the photo and its toolbar into view (the header would otherwise push the toolbar down).
  $("live").scrollIntoView({ block: "start", behavior: reducedQuery.matches ? "auto" : "smooth" });
  pushInputs();
  canvas.setAttribute("aria-label", altText());
  startLoop(made);
}

function onGpuFailure(f: GpuFailure): void {
  view?.destroy();
  view = null;
  dispatch({ type: "GpuLost", code: f.code, message: gpuMessage(f.code, f.message) });
}

function startLoop(v: LiveView): void {
  let inFlight = false;
  const tick = async (now: number): Promise<void> => {
    if (view !== v) return;
    // The drawer decodes on the same device; the live view waits behind the modal (review, task 12).
    const paused = state.kind === "live" && state.drawerOpen;
    if (!inFlight && !paused) {
      inFlight = true;
      const seq = inputSeq;
      let r;
      try {
        r = await v.frame(now);
      } catch (e) {
        r = { worked: false, timeSec: 0, failure: { ok: false, code: "validation-error", message: e instanceof Error ? e.message : String(e) } as GpuFailure };
      }
      inFlight = false;
      if (view !== v) return;
      if (r.failure) {
        onGpuFailure(r.failure);
        return;
      }
      lastTimeSec = r.timeSec;
      showLiveValues(r.timeSec);
      if (r.worked) {
        idle = false;
        if (r.totalMs !== undefined) frameTimes.push(r.totalMs);
        if (frameTimes.length > 600) frameTimes.shift();
        if (forceLoss && !lossInjected && gpuStatus?.ok) {
          lossInjected = true;
          gpuStatus.device.destroy(); // dev hook (R6.3 test): the next GPU frame fails with device-lost
        }
      } else if (seq === inputSeq) {
        idle = true;
      }
      publish();
    }
    requestAnimationFrame((t) => void tick(t));
  };
  requestAnimationFrame((t) => void tick(t));
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

const KALEIDOSCOPE_NAMES = ISOMETRY_NAMES;

const num = (id: string): number => Number($<HTMLInputElement>(id).value);
const checked = (id: string): boolean => $<HTMLInputElement>(id).checked;

function readSettings(): EffectSettings {
  return {
    ...DEFAULT_SETTINGS,
    lambda: num("dream"),
    negative: num("negative"),
    kaleidoscope: Number($<HTMLSelectElement>("kaleido").value) as Isometry,
    kaleidoscopeAmount: num("kaleido-amount"),
    // Shimmer is on when its strength is above 0; its Animate switch decides whether it moves.
    shimmer: { ...DEFAULT_SETTINGS.shimmer, on: num("shimmer-amount") > 0, amplitude: num("shimmer-amount") },
  };
}

const PHASE_EFFECTS = ["dream", "negative", "kaleidoscope", "shimmer"] as const;
const DEFAULT_PHASE_DEG = { dream: 0, negative: 120, kaleidoscope: 240, shimmer: 0 } as const;

function readAnimation(): AnimationSpec {
  const rad = (e: (typeof PHASE_EFFECTS)[number]) => (num(`phase-${e}`) * Math.PI) / 180;
  return {
    dream: checked("animate-dream"),
    negative: checked("animate-negative"),
    kaleidoscope: checked("animate-kaleidoscope"),
    shimmer: checked("animate-shimmer"),
    hz: num("anim-speed"),
    phases: { dream: rad("dream"), negative: rad("negative"), kaleidoscope: rad("kaleidoscope"), shimmer: rad("shimmer") },
  };
}

function pushInputs(): void {
  if (!view) return;
  inputSeq++;
  idle = false;
  view.setSettings(readSettings());
  view.setAnimation(readAnimation());
  view.setView(viewState);
  view.setReducedMotion(reducedQuery.matches);
  publish();
}

function onControl(): void {
  updateOutputs();
  dispatch({ type: "Control", settings: readSettings(), animation: readAnimation() });
  pushInputs();
  const c = document.getElementById("live-canvas");
  if (c) c.setAttribute("aria-label", altText());
}

function updateOutputs(): void {
  const fmt = (v: number) => v.toFixed(2);
  $("dream-out").textContent = fmt(num("dream"));
  $("negative-out").textContent = fmt(num("negative"));
  $("kaleido-amount-out").textContent = fmt(num("kaleido-amount"));
  $("shimmer-amount-out").textContent = fmt(num("shimmer-amount"));
  $("anim-speed-out").textContent = `${num("anim-speed").toFixed(2)} Hz`;
  for (const [id, label] of [["dream", "Dream"], ["negative", "Detail negative"], ["kaleido-amount", "Kaleidoscope amount"], ["shimmer-amount", "Shimmer"]] as const) {
    $(id).setAttribute("aria-valuetext", `${label} ${fmt(num(id))}`);
  }
  // Phase controls (design (b)): shown only while their effect animates.
  for (const e of PHASE_EFFECTS) {
    const deg = num(`phase-${e}`);
    $(`phase-${e}-out`).textContent = `${deg}°`;
    $(`phase-${e}`).setAttribute("aria-valuetext", `Phase ${deg} degrees`);
    const box = $(`phase-${e}`).closest<HTMLElement>(".phase");
    if (box) box.hidden = !checked(`animate-${e}`);
  }
  $("anim-speed").setAttribute("aria-valuetext", `${num("anim-speed").toFixed(2)} cycles per second`);
  const z = viewState.zoom;
  const zt = `${z < 10 ? z.toFixed(z % 1 === 0 ? 0 : 1) : Math.round(z)}×`;
  $("zoom-out").textContent = zt;
  const name = state.kind === "live" || state.kind === "loading" ? state.photo.name : "The photograph";
  $("zoom-text").textContent = `Plate I. ${name}, at ${zt}${z > 1 ? "; the detail past 1× is invented" : ""}.`;
  $("zoom").setAttribute("aria-valuetext", `Magnification ${zt}`);
  syncAllFills();
  showLiveValues(lastTimeSec);
}

function altText(): string {
  const s = readSettings();
  const parts = [`${state.kind === "live" ? state.photo.name : "Photo"}, zoom ${viewState.zoom.toFixed(1)}×`];
  if (s.lambda > 0) parts.push(`dream ${s.lambda.toFixed(2)}`);
  if (s.negative > 0) parts.push(`detail negative ${s.negative.toFixed(2)}`);
  if (s.kaleidoscope !== 0) parts.push(`kaleidoscope ${KALEIDOSCOPE_NAMES.find(([k]) => k === s.kaleidoscope)?.[1] ?? ""}`);
  if (s.shimmer.on) parts.push(`shimmer ${s.shimmer.amplitude.toFixed(2)}`);
  return parts.join(", ");
}

function resetControls(): void {
  const set = (id: string, v: string) => ($<HTMLInputElement>(id).value = v);
  set("dream", "0");
  set("negative", "0");
  set("kaleido-amount", "1");
  set("shimmer-amount", "0");
  set("anim-speed", String(ANIMATION_HZ_DEFAULT));
  for (const e of PHASE_EFFECTS) set(`phase-${e}`, String(DEFAULT_PHASE_DEG[e]));
  $<HTMLSelectElement>("kaleido").value = "0";
  for (const e of PHASE_EFFECTS) $<HTMLInputElement>(`animate-${e}`).checked = false;
  $<HTMLInputElement>("zoom").value = "0";
  viewState = homeView(liveSize.width, liveSize.height);
  updateOutputs();
}

/**
 * The starting view. Its centre is offset by a third of a pixel from the middle: the exact middle
 * of a 512 (or any multiple-of-32) photo is a corner shared by four blocks at every block size, so
 * zooming in there always ends on the same four-way split (found 2026-11-27). A third is not a
 * dyadic fraction, so the block maps never carry it onto a block edge.
 */
function homeView(width: number, height: number): View {
  return { zoom: BASE_ZOOM, cx: width / 2 + 1 / 3, cy: height / 2 + 1 / 3 };
}

/** The animated effects and their slider ids (Option A, 2026-11-27). */
const ANIMATED = [
  { anim: "dream", input: "dream", out: "dream-out", read: (s: EffectSettings) => s.lambda },
  { anim: "negative", input: "negative", out: "negative-out", read: (s: EffectSettings) => s.negative },
  { anim: "kaleidoscope", input: "kaleido-amount", out: "kaleido-amount-out", read: (s: EffectSettings) => s.kaleidoscopeAmount ?? 1 },
  { anim: "shimmer", input: "shimmer-amount", out: "shimmer-amount-out", read: (s: EffectSettings) => s.shimmer.amplitude },
] as const;

/**
 * Show where each animated value is now, without moving the thumb (the thumb is the peak the user
 * set). An effect counts as animating only when its switch is on and it can move: a peak above 0,
 * and for the kaleidoscope a symmetry chosen.
 */
function showLiveValues(timeSec: number | null): void {
  const user = readSettings();
  const anim = readAnimation();
  const now = timeSec === null ? user : animateSettings(user, anim, timeSec);
  for (const a of ANIMATED) {
    const control = document.querySelector<HTMLElement>(`.control[data-anim="${a.anim}"]`);
    if (!control) continue;
    const peak = a.read(user);
    const moving = timeSec !== null && anim[a.anim] && peak > 0 && (a.anim !== "kaleidoscope" || user.kaleidoscope !== 0);
    const out = $(a.out);
    if (!moving) {
      control.removeAttribute("data-animating");
      out.textContent = peak.toFixed(2);
      continue;
    }
    const v = a.read(now);
    control.setAttribute("data-animating", "");
    control.querySelector<HTMLElement>(".slider")?.style.setProperty("--now", String(v));
    const span = document.createElement("span");
    span.className = "now";
    span.textContent = v.toFixed(2);
    out.replaceChildren("now ", span, ` of ${peak.toFixed(2)}`);
  }
}

function setZoom(z: number, anchor?: [number, number]): void {
  const { width, height } = liveSize;
  const target = Math.min(PRODUCT_ZOOM_MAX, Math.max(BASE_ZOOM, z));
  viewState = anchor
    ? zoomAt(clampView(viewState, width, height, width, height), target / viewState.zoom, { x: anchor[0], y: anchor[1] }, width, height, width, height)
    : clampView({ ...viewState, zoom: target }, width, height, width, height);
  $<HTMLInputElement>("zoom").value = String(Math.log2(viewState.zoom));
  updateOutputs();
  pushInputs();
}

function pan(dx: number, dy: number): void {
  const { width, height } = liveSize;
  viewState = panBy(clampView(viewState, width, height, width, height), dx, dy, width, height, width, height);
  pushInputs();
}

function wireControls(): void {
  const select = $<HTMLSelectElement>("kaleido");
  for (const [code, name] of KALEIDOSCOPE_NAMES) {
    const o = document.createElement("option");
    o.value = String(code);
    o.textContent = name;
    select.append(o);
  }
  // Hide controls of effects the product does not ship (PRODUCT_EFFECTS, decision 0012).
  const shipped = new Set(controlsFor(PRODUCT_EFFECTS).map((c) => c.id));
  for (const [id, effect] of [["dream", "dream"], ["negative", "negative"], ["kaleido", "kaleidoscope"], ["shimmer-amount", "shimmer"]] as const) {
    if (!shipped.has(effect)) $(id).closest(".control")?.setAttribute("hidden", "");
  }
  for (const id of ["dream", "negative", "kaleido-amount", "shimmer-amount", "anim-speed", ...PHASE_EFFECTS.map((e) => `phase-${e}`)]) $(id).addEventListener("input", onControl);
  for (const id of ["kaleido", ...PHASE_EFFECTS.map((e) => `animate-${e}`)]) $(id).addEventListener("change", onControl);
  // Sync (design (c)): every effect to the same phase, so all animating effects move together.
  $("sync").addEventListener("click", () => {
    for (const e of PHASE_EFFECTS) $<HTMLInputElement>(`phase-${e}`).value = "0";
    onControl();
    $("status").textContent = "All effects now share one phase.";
  });
  $("zoom").addEventListener("input", () => setZoom(2 ** num("zoom")));
  // Every slider's filled track follows its value as it is dragged (the drawer's too).
  document.addEventListener("input", (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && t.type === "range") syncFill(t);
  });
  syncAllFills();
  $("reset").addEventListener("click", () => {
    dispatch({ type: "Reset" });
    resetControls();
    pushInputs();
  });
  $("download").addEventListener("click", () => void download());
  // The homepage and the viewer are separate pages (author, 2026-11-27): both go home.
  $("new-photo").addEventListener("click", () => goHome());
  $("home-link").addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // let the browser open a new tab
    e.preventDefault();
    goHome();
  });
  reducedQuery.addEventListener("change", () => {
    updateMotionNote();
    pushInputs();
  });
  updateMotionNote();

  const stage = $("stage");
  let drag: { x: number; y: number } | null = null;
  stage.addEventListener("pointerdown", (e) => {
    if (!(e.target instanceof HTMLCanvasElement)) return;
    drag = { x: e.clientX, y: e.clientY };
    e.target.setPointerCapture(e.pointerId);
  });
  stage.addEventListener("pointermove", (e) => {
    if (!drag || !(e.target instanceof HTMLCanvasElement)) return;
    const scale = liveSize.width / e.target.getBoundingClientRect().width;
    const dx = (e.clientX - drag.x) * scale;
    const dy = (e.clientY - drag.y) * scale;
    drag = { x: e.clientX, y: e.clientY };
    pan(-dx, -dy);
  });
  const end = (): void => { drag = null; };
  stage.addEventListener("pointerup", end);
  stage.addEventListener("pointercancel", end);
  stage.addEventListener("wheel", (e) => {
    if (!(e.target instanceof HTMLCanvasElement)) return;
    e.preventDefault();
    const r = e.target.getBoundingClientRect();
    const ax = ((e.clientX - r.left) / r.width) * liveSize.width;
    const ay = ((e.clientY - r.top) / r.height) * liveSize.height;
    setZoom(viewState.zoom * Math.pow(2, -e.deltaY / 400), [ax, ay]);
  }, { passive: false });
  stage.addEventListener("keydown", (e) => {
    if (!(e.target instanceof HTMLCanvasElement)) return;
    const step = 16;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const m = moves[e.key];
    if (m) {
      e.preventDefault();
      pan(m[0], m[1]);
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      setZoom(viewState.zoom * 2);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      setZoom(viewState.zoom / 2);
    }
  });
}

function updateMotionNote(): void {
  $("motion-note").textContent = reducedQuery.matches
    ? "Your system asks for reduced motion, so nothing moves by itself. The sliders still change the picture."
    : "Animated effects move between 0 and the value you set.";
}

async function download(): Promise<void> {
  if (!view || state.kind !== "live") return;
  try {
    const snap = await view.snapshotRgba();
    const c = document.createElement("canvas");
    c.width = snap.width;
    c.height = snap.height;
    const ctx = c.getContext("2d")!;
    const img = ctx.createImageData(snap.width, snap.height);
    img.data.set(snap.data);
    ctx.putImageData(img, 0, 0);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
    if (!blob) throw new Error("the browser could not make a PNG");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${state.photo.name.replace(/[^a-z0-9-]+/gi, "-")}-collage.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    $("status").textContent = "Saved the picture as a PNG.";
  } catch (e) {
    $("status").textContent = `Could not save the picture: ${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---------------------------------------------------------------------------
// Pages (author, 2026-11-27): the homepage at / and the viewer at /photo, two routes of one app
// so the GPU device and the encoded photo do not have to be handed between documents. A sample
// is linkable (/photo?sample=dresden-zwinger); a dropped photo exists only in memory, so
// reloading /photo without a sample goes home.
// ---------------------------------------------------------------------------

/** The sample key (file name) of the current photo, or null for a dropped or pasted one. */
let currentSample: string | null = null;
/** True while a sample named in the start address loads (the homepage stays hidden meanwhile). */
let holdUrl = false;
/** Test hooks that must survive navigation within the app. */
const keptQuery = ["forceFallback", "forceLoss"].filter((k) => query.has(k)).map((k) => `${k}=${encodeURIComponent(query.get(k)!)}`);

const sampleKey = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

function urlFor(s: AppState): string | null {
  const extra = (first: string[]) => {
    const q = [...first, ...keptQuery];
    return q.length ? `?${q.join("&")}` : "";
  };
  if (s.kind === "loading" || s.kind === "live") return `/photo${extra(currentSample ? [`sample=${currentSample}`] : [])}`;
  if (s.kind === "empty") return `/${extra([])}`;
  return null; // an error stays on the page where it happened
}

/** Keep the address in step with the state (called from render). */
function syncUrl(): void {
  if (holdUrl) return; // a deep-linked sample is still loading; keep its address
  const want = urlFor(state);
  if (want === null || want === location.pathname + location.search) return;
  const toHome = want.startsWith("/?") || want === "/";
  history.pushState(null, "", want);
  if (toHome) window.scrollTo({ top: 0, behavior: "auto" });
}

function goHome(): void {
  dispatch({ type: "GoHome" });
}

/** Back and Forward: the address leads, the state follows. */
function onPopState(): void {
  if (location.pathname === "/photo") {
    const key = new URLSearchParams(location.search).get("sample");
    const i = PRODUCT_SAMPLES.findIndex((s) => sampleKey(s.path) === key);
    if (state.kind === "empty" || state.kind === "error") {
      if (i >= 0) void chooseSample(i);
      else history.replaceState(null, "", urlFor({ kind: "empty", jobId: 0, forceCpu: false }));
    }
    return;
  }
  if (state.kind !== "empty") dispatch({ type: "GoHome" });
}

// ---------------------------------------------------------------------------
// Photo intake
// ---------------------------------------------------------------------------

async function choose(blob: Blob, name: string, sample: string | null = null): Promise<void> {
  const decoded = await decodeImage(blob, name);
  if (!decoded.ok) {
    dispatch({ type: "PrepRejected", message: decoded.message, next: decoded.next, ...(decoded.details ? { details: decoded.details } : {}) });
    return;
  }
  const p = prepare(decoded.bitmap, name, state.forceCpu ? "cpu" : "gpu");
  if (!p.ok) {
    dispatch({ type: "PrepRejected", message: p.message, next: p.next });
    return;
  }
  // Only an accepted photo replaces the original (a CPU restart re-prepares it).
  original = { bitmap: decoded.bitmap, name };
  currentSample = sample;
  dispatch({ type: "PhotoChosen", photo: { name, kind: p.prepared.kind, width: p.prepared.width, height: p.prepared.height, data: p.prepared } });
}

async function chooseSample(index: number): Promise<void> {
  const s = PRODUCT_SAMPLES[index]!;
  try {
    const resp = await fetch(sampleUrl(s.path));
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    await choose(await resp.blob(), s.label, sampleKey(s.path));
  } catch (e) {
    dispatch({ type: "PrepRejected", message: `The sample "${s.label}" could not be loaded.`, next: "Check the connection and try again, or drop your own photo.", details: e instanceof Error ? e.message : String(e) });
  }
}

function wireInput(): void {
  const list = $("samples");
  PRODUCT_SAMPLES.forEach((s, i) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sample";
    b.dataset.testid = `sample-${i}`;
    const img = document.createElement("img");
    img.src = sampleUrl(s.path).href;
    img.alt = s.alt;
    img.loading = "lazy";
    const label = document.createElement("span");
    label.textContent = s.label;
    b.append(img, label);
    b.addEventListener("click", () => void chooseSample(i));
    li.append(b);
    list.append(li);
  });

  // Credits on the page itself (the repository copy of SOURCES.md is not public yet).
  const credits = $("credits");
  PRODUCT_SAMPLES.forEach((s) => {
    const li = document.createElement("li");
    const title = document.createElement("span");
    title.className = "credit-title";
    title.textContent = s.label;
    const text = document.createElement("span");
    text.className = "credit-text";
    text.textContent = ` ${s.credit} `;
    const a = document.createElement("a");
    a.href = s.href;
    a.textContent = "Source";
    a.rel = "noopener";
    li.append(title, text, a);
    credits.append(li);
  });

  const input = $<HTMLInputElement>("file-input");
  const zone = $("drop-zone");
  zone.addEventListener("click", () => input.click());
  zone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener("change", () => {
    const f = input.files?.[0];
    if (f) void choose(f, f.name);
    input.value = "";
  });
  const isFileDrag = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
  document.addEventListener("dragover", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    zone.classList.add("over");
  });
  document.addEventListener("dragleave", () => zone.classList.remove("over"));
  document.addEventListener("drop", (e) => {
    zone.classList.remove("over");
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    e.preventDefault();
    void choose(f, f.name);
  });
  document.addEventListener("paste", (e) => {
    const f = Array.from(e.clipboardData?.files ?? []).find((x) => x.type.startsWith("image/")) ?? e.clipboardData?.files?.[0];
    if (!f) return;
    e.preventDefault();
    void choose(f, f.name || "Pasted image");
  });
  $("cancel").addEventListener("click", () => dispatch({ type: "Cancel" }));
  $("dismiss").addEventListener("click", () => dispatch({ type: "Dismiss" }));
  $("rejected-dismiss").addEventListener("click", () => dispatch({ type: "Dismiss" }));
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

function showPreview(p: Prepared): void {
  const c = $<HTMLCanvasElement>("loading-preview");
  c.width = p.width;
  c.height = p.height;
  const ctx = c.getContext("2d");
  if (!ctx) return;
  const img = ctx.createImageData(p.width, p.height);
  img.data.set(p.rgba);
  ctx.putImageData(img, 0, 0);
}

function render(): void {
  const s = state;
  const keepLive = s.kind === "loading" && s.keepLastFrame === true;
  // The homepage (drop, samples, notes, How it works) shows only in the empty state.
  $("home").hidden = s.kind !== "empty" || holdUrl;
  document.title = s.kind === "loading" || s.kind === "live" ? `${s.photo.name}, in Collage` : "Collage: your photo, rebuilt from copies of itself";
  $("loading").hidden = s.kind !== "loading";
  $("live").hidden = !(s.kind === "live" || keepLive);
  $("error").hidden = s.kind !== "error";

  const notice = s.kind === "loading" || s.kind === "live" ? s.notice : undefined;
  $("notice").hidden = !notice;
  if (notice) $("notice").textContent = notice.message;

  const rejected = s.kind === "loading" || s.kind === "live" ? s.rejected : undefined;
  $("rejected").hidden = !rejected;
  $("rejected-message").textContent = rejected?.message ?? "";
  $("rejected-next").textContent = rejected?.next ?? "";

  // The counter belongs to the job: a re-render of the same job (a CPU fallback, an alert) keeps
  // counting from the job's start (low review item, task 12).
  if (s.kind === "loading") {
    $("loading-stage").textContent = s.backend === "gpu" ? `Encoding ${s.photo.name} on your GPU…` : `Encoding ${s.photo.name} on the CPU…`;
    if (elapsedJob !== s.jobId) {
      clearInterval(elapsedTimer);
      elapsedJob = s.jobId;
      const t0 = performance.now();
      const el = $("loading-elapsed");
      el.textContent = "0.0";
      elapsedTimer = window.setInterval(() => {
        el.textContent = ((performance.now() - t0) / 1000).toFixed(1);
      }, 200);
    }
  } else {
    clearInterval(elapsedTimer);
    elapsedJob = null;
  }
  if (s.kind === "live") {
    const secs = (s.encodeMs / 1000).toFixed(2);
    $("encode-info").textContent = s.backend === "gpu" ? `Encoded in ${secs} s on your GPU${s.adapter ? ` (${s.adapter})` : ""}.` : `Encoded in ${secs} s on the CPU.`;
  }
  if (s.kind === "error") {
    $("error-message").textContent = s.message;
    $("error-next").textContent = s.next;
    $("error-details-wrap").hidden = !s.details;
    $("error-details").textContent = s.details ?? "";
  }
  if (s.kind !== "live") liveSize = s.kind === "loading" && keepLive ? liveSize : { width: 0, height: 0 };
  syncUrl();
  publish();
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  wireInput();
  wireControls();
  window.addEventListener("popstate", onPopState);
  // A link to /photo?sample=<name> opens that sample; /photo without one goes home.
  const startKey = location.pathname === "/photo" ? new URLSearchParams(location.search).get("sample") : null;
  const startIndex = PRODUCT_SAMPLES.findIndex((s) => sampleKey(s.path) === startKey);
  if (location.pathname !== "/" && startIndex < 0) history.replaceState(null, "", urlFor(INITIAL_STATE));
  initMethod({
    openInViewer: () => void chooseSample(0),
    reducedMotion: () => reducedQuery.matches,
  });
  if (startIndex >= 0) {
    holdUrl = true;
    void chooseSample(startIndex).finally(() => {
      holdUrl = false;
      render();
    });
  }
  if (forced !== null) {
    if (!isFallbackCode(forced)) {
      dispatch({ type: "PrepRejected", message: `Unknown forceFallback code "${forced}".`, next: "Remove it from the address.", fatal: true });
      return;
    }
    gpuStatus = { ok: false, code: forced as FallbackCode, message: `Forced by forceFallback=${forced}; the GPU path was not tried.` };
    dispatch({ type: "GpuUnavailable" });
    return;
  }
  // Show the empty state at once; the device request runs meanwhile (low review item, task 12).
  // A photo chosen before it ends starts on the GPU path, whose job awaits the same request and
  // falls back to the CPU if there is no GPU.
  render();
  const g = await acquire();
  if (!g.ok) dispatch({ type: "GpuUnavailable" });
}

void main();
