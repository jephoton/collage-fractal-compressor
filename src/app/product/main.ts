/**
 * The product page (product-ui task 7.2; design D1 to D9). Wiring only: the state machine is
 * `state.ts`, sizing is `photoprep.ts`, encoding is `encodejob.ts`, the live view is `liveview.ts`,
 * the drawer is `drawer.ts`. This file turns DOM events into App_State events, runs the commands
 * the reducer returns, and renders the state.
 */
import { ANIMATION_HZ_DEFAULT, type AnimationSpec } from "../../core/animate";
import { controlsFor, DEFAULT_SETTINGS, type EffectSettings } from "../../core/effects";
import type { Isometry } from "../../core/isometry";
import { BASE_ZOOM, clampView, panBy, zoomAt, ZOOM_MAX, type View } from "../../core/viewport";
import { isFallbackCode } from "../../gpu/auto";
import { gpuLossFailure, requestGpuDevice, type FallbackCode, type GpuFailure, type GpuResult, type GpuSuccess } from "../../gpu/device";
import { LiveViewer } from "../../gpu/liveviewer";
import { PRODUCT_EFFECTS, PRODUCT_SAMPLES } from "./config";
import { openDrawer } from "./drawer";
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
  liveSize = { width, height };
  viewState = { zoom: BASE_ZOOM, cx: width / 2, cy: height / 2 };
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

const KALEIDOSCOPE_NAMES: ReadonlyArray<[Isometry, string]> = [
  [0, "Off"],
  [4, "Mirror left-right"],
  [5, "Mirror top-bottom"],
  [2, "Turn half a turn"],
  [1, "Turn a quarter turn"],
  [3, "Turn three quarters"],
  [6, "Mirror along the diagonal"],
  [7, "Mirror along the other diagonal"],
];

const num = (id: string): number => Number($<HTMLInputElement>(id).value);
const checked = (id: string): boolean => $<HTMLInputElement>(id).checked;

function readSettings(): EffectSettings {
  return {
    ...DEFAULT_SETTINGS,
    lambda: num("dream"),
    negative: num("negative"),
    kaleidoscope: Number($<HTMLSelectElement>("kaleido").value) as Isometry,
    kaleidoscopeAmount: num("kaleido-amount"),
    shimmer: { ...DEFAULT_SETTINGS.shimmer, on: checked("shimmer-on"), amplitude: num("shimmer-amount") },
  };
}

function readAnimation(): AnimationSpec {
  return { dream: checked("animate-dream"), negative: checked("animate-negative"), kaleidoscope: checked("animate-kaleidoscope"), hz: num("anim-speed") };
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
  for (const [id, label] of [["dream", "Dream"], ["negative", "Detail negative"], ["kaleido-amount", "Kaleidoscope amount"], ["shimmer-amount", "Shimmer strength"]] as const) {
    $(id).setAttribute("aria-valuetext", `${label} ${fmt(num(id))}`);
  }
  $("anim-speed").setAttribute("aria-valuetext", `${num("anim-speed").toFixed(2)} cycles per second`);
  const z = viewState.zoom;
  const zt = `${z < 10 ? z.toFixed(z % 1 === 0 ? 0 : 1) : Math.round(z)}×`;
  $("zoom-out").textContent = zt;
  $("zoom-text").textContent = `Zoom ${zt}`;
  $("zoom").setAttribute("aria-valuetext", `Zoom ${zt}`);
}

function altText(): string {
  const s = readSettings();
  const parts = [`${state.kind === "live" ? state.photo.name : "Photo"}, zoom ${viewState.zoom.toFixed(1)}×`];
  if (s.lambda > 0) parts.push(`dream ${s.lambda.toFixed(2)}`);
  if (s.negative > 0) parts.push(`detail negative ${s.negative.toFixed(2)}`);
  if (s.kaleidoscope !== 0) parts.push(`kaleidoscope ${KALEIDOSCOPE_NAMES.find(([k]) => k === s.kaleidoscope)?.[1] ?? ""}`);
  if (s.shimmer.on) parts.push("shimmer on");
  return parts.join(", ");
}

function resetControls(): void {
  const set = (id: string, v: string) => ($<HTMLInputElement>(id).value = v);
  set("dream", "0");
  set("negative", "0");
  set("kaleido-amount", "1");
  set("shimmer-amount", String(DEFAULT_SETTINGS.shimmer.amplitude));
  set("anim-speed", String(ANIMATION_HZ_DEFAULT));
  $<HTMLSelectElement>("kaleido").value = "0";
  for (const id of ["shimmer-on", "animate-dream", "animate-negative", "animate-kaleidoscope"]) $<HTMLInputElement>(id).checked = false;
  $<HTMLInputElement>("zoom").value = "0";
  viewState = { zoom: BASE_ZOOM, cx: liveSize.width / 2, cy: liveSize.height / 2 };
  updateOutputs();
}

function setZoom(z: number, anchor?: [number, number]): void {
  const { width, height } = liveSize;
  const target = Math.min(ZOOM_MAX, Math.max(BASE_ZOOM, z));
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
  for (const [id, effect] of [["negative", "negative"], ["kaleido", "kaleidoscope"], ["shimmer-on", "shimmer"]] as const) {
    if (!shipped.has(effect)) $(id).closest(".control")?.setAttribute("hidden", "");
  }
  for (const id of ["dream", "negative", "kaleido-amount", "shimmer-amount", "anim-speed"]) $(id).addEventListener("input", onControl);
  for (const id of ["kaleido", "shimmer-on", "animate-dream", "animate-negative", "animate-kaleidoscope"]) $(id).addEventListener("change", onControl);
  $("zoom").addEventListener("input", () => setZoom(2 ** num("zoom")));
  $("step").addEventListener("click", () => {
    view?.stepClock(0.5);
    inputSeq++;
    idle = false;
    publish(); // window.__product.idle must turn false before the stepped frame runs
  });
  $("reset").addEventListener("click", () => {
    dispatch({ type: "Reset" });
    resetControls();
    pushInputs();
  });
  $("download").addEventListener("click", () => void download());
  $("how").addEventListener("click", () => void openHow());
  $("new-photo").addEventListener("click", () => $<HTMLInputElement>("file-input").click());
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
    ? "Your system asks for reduced motion, so nothing moves by itself. Use Step animation to move animated effects and shimmer forward."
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

async function openHow(): Promise<void> {
  if (state.kind !== "live") return;
  const out = jobOutputs.get(state.jobId);
  const prepared = jobInputs.get(state.jobId);
  if (!out || !prepared) return;
  dispatch({ type: "DrawerOpen" });
  await openDrawer({
    dialog: $<HTMLDialogElement>("how-dialog"),
    output: out.output,
    request: prepared.request,
    backend: out.backend,
    gpu: gpuStatus?.ok ? gpuStatus : null,
    settings: readSettings(),
    flags: PRODUCT_EFFECTS,
    reducedMotion: reducedQuery.matches,
    onClose: () => {
      dispatch({ type: "DrawerClose" });
      $("how").focus();
      // A loss while the drawer was open was left to this moment (see watchLoss); an idle live view
      // makes no GPU call that would notice it.
      const lost = gpuStatus?.ok ? gpuLossFailure(gpuStatus) : null;
      if (lost && view instanceof GpuLiveView) onGpuFailure(lost);
    },
  });
}

// ---------------------------------------------------------------------------
// Photo intake
// ---------------------------------------------------------------------------

async function choose(blob: Blob, name: string): Promise<void> {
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
  dispatch({ type: "PhotoChosen", photo: { name, kind: p.prepared.kind, width: p.prepared.width, height: p.prepared.height, data: p.prepared } });
}

function sampleUrl(path: string): URL {
  // Two literal directories: Vite bundles `new URL(`dir/${x}`)` as a glob of ONE directory.
  return path.startsWith("colour/")
    ? new URL(`../../../test-images/colour/${path.slice("colour/".length)}.png`, import.meta.url)
    : new URL(`../../../test-images/${path}.png`, import.meta.url);
}

async function chooseSample(index: number): Promise<void> {
  const s = PRODUCT_SAMPLES[index]!;
  try {
    const resp = await fetch(sampleUrl(s.path));
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    await choose(await resp.blob(), s.label);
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
  $("empty").hidden = s.kind !== "empty";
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
  publish();
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  wireInput();
  wireControls();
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
