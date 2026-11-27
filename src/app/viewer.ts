// Development viewer at /viewer (effects spec task 12.2; R4.5, R7.6, R7.7, R11.3 to R11.8, R15.3).
// Not the product UI. The page contract is in the header of viewer.spec.ts.
//
// GPU path: LiveViewer. CPU path (no WebGPU, or ?forceFallback=<code>), images of at most
// 128 x 128 only: decodeReal + ladderView from src/core. The CPU path re-decodes from the
// photo on every change, so equal inputs give equal pixels.

import {
  checkColourSize,
  chromaSettings,
  colourWindow,
  DEFAULT_CHROMA_SWITCHES,
  isGreyscale,
  rgbaToPlanes,
  type ChromaSwitches,
  type ColourEncoding,
  type ColourPlanes,
} from "../core/colour";
import { DEFAULT_ENCODE_PARAMS, type Encoding } from "../core/encoder";
import {
  composeIsos,
  composeSO,
  controlsFor,
  DEFAULT_SETTINGS,
  domainMeans,
  EFFECTS_ENABLED,
  type EffectId,
  type EffectSettings,
} from "../core/effects";
import { makePlane, rgbToYCbCr, type Plane } from "../core/image";
import type { Isometry } from "../core/isometry";
import { inspectPixel } from "../core/inspect";
import { ladderView, rangeCellMap } from "../core/ladder";
import { decodeReal, toRealTransforms } from "../core/realdecode";
import { advanceClock, needsAnimation } from "../core/shimmer";
import { BASE_ZOOM, clampView, panBy, scaleLevelFor, toZ64, viewOrigin, ZOOM_MAX, type View } from "../core/viewport";
import { encodeAuto, isFallbackCode } from "../gpu/auto";
import { encodeColour } from "../gpu/colourencoder";
import { requestGpuDevice, type FallbackCode, type GpuFailure, type GpuSuccess } from "../gpu/device";
import { LiveViewer } from "../gpu/liveviewer";

/** An image is greyscale (one plane, the existing path) when |R-G| and |G-B| stay within this (JPEG noise). */
const GREY_TOLERANCE = 2;
/** What the page shows: one luma plane, or Y with half-size Cb and Cr (colour spec). */
type Source = { readonly kind: "grey"; readonly plane: Plane } | { readonly kind: "colour"; readonly planes: ColourPlanes };
type SourceEncoding = { readonly kind: "grey"; readonly enc: Encoding } | { readonly kind: "colour"; readonly enc: ColourEncoding };

const CPU_MAX_SIDE = 128;
const CPU_ITERATIONS = 16;
const STEP_SEC = 0.25;
const KEY_PAN_PX = 16;
const SAMPLES = [
  "abergavenny", "adams-aaa-1", "adams-aab-02", "adams-q01", "apollo8-earthrise", "atlanta-1864",
  "battle-mountain", "blue-marble-west", "cathedral-rock", "detroit-ferry", "documerica-class",
  "documerica-rowan", "dresden-zwinger", "earth-apollo17", "fsa-arthur-rothstein", "fsa-russell-lee",
  "glacier-leaves", "half-dome-orchard", "hine-powerhouse", "hine-scout-troop", "migrant-mother",
  "mulberry-street", "san-juan-harbor", "tetons-snake-river",
];
/** Colour originals in test-images/colour/ (colour spec R8); sample value is "colour/<name>". */
const COLOUR_SAMPLES = [
  "abergavenny", "apollo8-earthrise", "blue-marble-west", "documerica-class", "documerica-rowan",
  "dresden-zwinger", "earth-apollo17",
].map((n) => `colour/${n}`);

interface ViewerState {
  status: "loading" | "ready" | "error";
  backend: "gpu" | "cpu" | null;
  adapter: string | null;
  level: number;
  zoom: number;
  lastFrameMs: number | null;
  idle: boolean;
  shimmerTimeSec: number;
  reducedMotion: boolean;
  gpuError: { code: string; message: string } | null;
  /** True when the loaded image went down the three-plane (colour) path. */
  colour: boolean;
  /** Which effects also apply to the Cb and Cr planes. */
  chromaSwitches: Record<EffectId, boolean>;
  checksum: () => Promise<string>;
}

declare global {
  interface Window {
    __viewer?: ViewerState;
  }
}

/** A running backend. */
interface Active {
  /** Inputs changed (settings, view, clock step, reduced motion). */
  poke(): void;
  stepClock(sec: number): void;
  checksum(): Promise<string>;
  destroy(): void;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

const query = new URLSearchParams(location.search);
let sampleName = query.get("sample") ?? "migrant-mother";
const side = Number(query.get("size") ?? "256");
const forcedParam = query.get("forceFallback");
const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

const state: ViewerState = {
  status: "loading",
  backend: null,
  adapter: null,
  level: 0,
  zoom: BASE_ZOOM,
  lastFrameMs: null,
  idle: false,
  shimmerTimeSec: 0,
  reducedMotion: reducedQuery.matches,
  gpuError: null,
  colour: false,
  chromaSwitches: { ...DEFAULT_CHROMA_SWITCHES },
  checksum: () => (active ? active.checksum() : Promise.resolve("")),
};
window.__viewer = state;

/** The chroma switches in force (a copy is published in `state.chromaSwitches`). */
let chromaSwitches: ChromaSwitches = { ...DEFAULT_CHROMA_SWITCHES };

let active: Active | null = null;
let generation = 0;
let inputSeq = 0;

// Block inspector (effects spec R14.3): the encoding as encoded, before any effect.
let inspectData: { ts: ReturnType<typeof toRealTransforms>; cellMap: Uint32Array; width: number; height: number } | null = null;

function setInspectData(encoding: Encoding): void {
  const ts = toRealTransforms(encoding, 0);
  inspectData = { ts, cellMap: rangeCellMap(encoding.width, encoding.height, ts), width: encoding.width, height: encoding.height };
}

/** Which block made output pixel (i, j) of the current view? Writes the readout. */
function inspectAt(i: number, j: number): void {
  const el = document.getElementById("viewer-inspector");
  if (!el || !inspectData) return;
  const v = currentView();
  const L = scaleLevelFor(v.zoom);
  const K = BASE_ZOOM * 2 ** L;
  const o = viewOrigin(v, K, side, side);
  const z64 = toZ64(v.zoom);
  const off = (n: number): number => Math.floor(((2 * n + 1) * K * 32) / z64);
  // Same sampling as the ladder: origin plus offset, clamped to the canvas edge.
  const cx = Math.min(Math.max(0, o.ox) + off(i), inspectData.width * K - 1);
  const cy = Math.min(Math.max(0, o.oy) + off(j), inspectData.height * K - 1);
  const r = inspectPixel(inspectData.ts, inspectData.cellMap, cx, cy, 2 ** L);
  const iso = r.iso === 0 ? "none" : ISO_NAMES[r.iso];
  // In colour the inspector still reads the LUMA encoding (R7.6): chroma blocks are not shown.
  el.textContent =
    `${state.colour ? "Luma block" : "Block"} ${r.index}: range ${r.range.w}x${r.range.h} at (${r.range.x}, ${r.range.y}) on the level ${L} canvas; ` +
    `domain ${r.domain.w}x${r.domain.h} at (${r.domain.x}, ${r.domain.y}) in the photo; ` +
    `isometry ${iso}; s ${r.s.toFixed(3)}, o ${r.o.toFixed(1)}`;
}
let view: View = { zoom: BASE_ZOOM, cx: side / 2, cy: side / 2 };

// ---------------------------------------------------------------------------
// Controls, built only from controlsFor()
// ---------------------------------------------------------------------------

const values = { dream: 0, abstraction: 0, negative: 0, kaleidoscope: 0, shimmer: 0.5, shimmerOn: false };

function currentSettings(): EffectSettings {
  return {
    lambda: Math.min(1, Math.max(-1, values.dream + values.abstraction)),
    negative: values.negative,
    kaleidoscope: values.kaleidoscope as Isometry,
    shimmer: { ...DEFAULT_SETTINGS.shimmer, on: values.shimmerOn, amplitude: values.shimmer },
  };
}

const ISO_NAMES = ["none", "rotate 90", "rotate 180", "rotate 270", "flip horizontal", "flip vertical", "transpose", "anti-transpose"];

function buildControls(): void {
  const host = $("controls");
  for (const c of controlsFor()) {
    const row = document.createElement("div");
    row.className = "row";
    const label = document.createElement("label");
    const inputId = `ctl-${c.id}`;
    label.htmlFor = inputId;
    label.textContent = c.label;
    row.append(label);
    if (c.id === "kaleidoscope") {
      const select = document.createElement("select");
      select.id = inputId;
      select.dataset.testid = `control-${c.id}`;
      for (let i = 0; i < 8; i++) {
        const o = document.createElement("option");
        o.value = String(i);
        o.textContent = i === 0 ? "none" : `${i}: ${ISO_NAMES[i]}`;
        select.append(o);
      }
      select.value = "0";
      select.addEventListener("change", () => {
        values.kaleidoscope = Number(select.value);
        onInput();
      });
      row.append(select);
    } else {
      const input = document.createElement("input");
      input.type = "range";
      input.id = inputId;
      input.dataset.testid = `control-${c.id}`;
      input.setAttribute("min", String(c.min));
      input.setAttribute("max", String(c.max));
      input.setAttribute("step", String(c.step));
      input.value = String(c.default);
      const key = c.id as "dream" | "abstraction" | "negative" | "shimmer";
      values[key] = c.default;
      input.addEventListener("input", () => {
        values[key] = Number(input.value);
        onInput();
      });
      row.append(input);
    }
    host.append(row);
  }
}

// ---------------------------------------------------------------------------
// Text output
// ---------------------------------------------------------------------------

let errorNote = "";

function renderStatus(): void {
  const parts = [`status: ${state.status}`, `backend: ${state.backend ?? "none"}`];
  if (state.adapter) parts.push(`adapter: ${state.adapter}`);
  if (errorNote) parts.push(errorNote);
  $("viewer-status").textContent = parts.join("; ");
  const slot = $("failure-slot");
  slot.replaceChildren();
  if (state.gpuError) {
    const p = document.createElement("p");
    p.id = "viewer-failure";
    p.dataset.testid = "viewer-failure";
    p.textContent = `[${state.gpuError.code}] ${state.gpuError.message}`;
    slot.append(p);
  }
}

function renderReadout(): void {
  state.level = scaleLevelFor(view.zoom);
  state.zoom = view.zoom;
  const ms = state.lastFrameMs === null ? "none yet" : `${state.lastFrameMs.toFixed(1)} ms`;
  const el = $("viewer-readout");
  el.dataset.testid = "viewer-readout";
  el.textContent = `Level ${state.level}, zoom ${view.zoom.toFixed(2)}x, last frame ${ms}`;
}

function setError(message: string): void {
  state.status = "error";
  errorNote = message;
  renderStatus();
}

// ---------------------------------------------------------------------------
// Photo loading
// ---------------------------------------------------------------------------

/** RGBA of the centre square of the bitmap, scaled to n x n. */
function rgbaFromBitmap(bmp: ImageBitmap, n: number): Uint8ClampedArray {
  const canvas = document.createElement("canvas");
  canvas.width = n;
  canvas.height = n;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no 2d canvas context");
  ctx.imageSmoothingQuality = "high";
  const s = Math.min(bmp.width, bmp.height);
  ctx.drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, n, n);
  return ctx.getImageData(0, 0, n, n).data;
}

/** A greyscale image keeps the one-plane path with its luma exactly as before; anything else is colour (R7.1). */
function sourceFromBitmap(bmp: ImageBitmap, n: number): Source {
  const rgba = rgbaFromBitmap(bmp, n);
  if (isGreyscale(rgba, GREY_TOLERANCE)) {
    const data = new Float32Array(n * n);
    for (let i = 0; i < data.length; i++) {
      const y = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y;
      data[i] = Math.min(255, Math.max(0, Math.round(y)));
    }
    return { kind: "grey", plane: makePlane(n, n, data) };
  }
  return { kind: "colour", planes: rgbaToPlanes(rgba, n, n) };
}

async function loadSample(name: string): Promise<Source> {
  // "colour/<name>" is a file of test-images/colour/ (the colour original of <name>).
  const m = /^(colour\/)?([a-z0-9-]+)$/i.exec(name);
  if (!m) throw new Error(`bad sample name ${name}`);
  // Two literal directories: Vite turns `new URL(`dir/${x}.png`)` into a glob of ONE directory,
  // so a "colour/" inside the variable would not be bundled (404 in dev and in the build).
  const url = m[1]
    ? new URL(`../../test-images/colour/${m[2]}.png`, import.meta.url)
    : new URL(`../../test-images/${m[2]}.png`, import.meta.url);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`cannot load ${name}.png: HTTP ${resp.status}`);
  return sourceFromBitmap(await createImageBitmap(await resp.blob()), side);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** FNV-1a over the bytes of one or more typed arrays (the three windows in colour mode). */
function fnv1a(...datas: ArrayBufferView[]): string {
  let h = 0x811c9dc5;
  for (const d of datas) {
    const bytes = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i]!;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16).padStart(8, "0");
}

/** The luma plane of a source (grey photo or Y), used for the inspector and the one-plane encode. */
const lumaOf = (s: Source): Plane => (s.kind === "grey" ? s.plane : s.planes.y);

/** Chroma switch checkboxes, built from the effect list; shown only for colour images (R7.3). */
function buildChromaSwitches(): void {
  const host = $("chroma-switch-list");
  for (const c of controlsFor()) {
    const row = document.createElement("label");
    row.className = "inline-check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = `chroma-${c.id}`;
    box.dataset.testid = `chroma-${c.id}`;
    box.checked = chromaSwitches[c.id];
    box.addEventListener("change", () => {
      chromaSwitches = { ...chromaSwitches, [c.id]: box.checked };
      state.chromaSwitches = { ...chromaSwitches };
      onInput();
    });
    row.append(box, document.createTextNode(` ${c.label}`));
    host.append(row);
  }
}

/** Replace the canvas with a fresh one (a canvas keeps the first context type it gave out). */
function freshCanvas(): HTMLCanvasElement {
  const old = $<HTMLCanvasElement>("viewer-canvas");
  const c = document.createElement("canvas");
  c.id = "viewer-canvas";
  c.dataset.testid = "viewer-canvas";
  c.tabIndex = 0;
  c.width = side;
  c.height = side;
  c.setAttribute("aria-label", old.getAttribute("aria-label") ?? "Photo view");
  old.replaceWith(c);
  return c;
}

function toFailure(f: GpuFailure): { code: string; message: string } {
  return { code: f.code, message: f.message };
}

function currentView(): View {
  return clampView(view, side, side, side, side);
}

// ---------------------------------------------------------------------------
// GPU backend
// ---------------------------------------------------------------------------

async function startGpu(
  my: number,
  gpu: GpuSuccess,
  source: Source,
  encoding: SourceEncoding,
  onFailure: (f: GpuFailure) => void,
): Promise<GpuFailure | null> {
  const canvas = freshCanvas();
  const lumaEncoding = encoding.kind === "grey" ? encoding.enc : encoding.enc.y;
  const made = await LiveViewer.create(gpu, {
    encoding: lumaEncoding,
    photo: lumaOf(source),
    canvas,
    ...(encoding.kind === "colour" && source.kind === "colour"
      ? {
          colour: {
            cb: { encoding: encoding.enc.cb, plane: source.planes.cb },
            cr: { encoding: encoding.enc.cr, plane: source.planes.cr },
            switches: chromaSwitches,
          },
        }
      : {}),
  });
  if (!made.ok) return made;
  setInspectData(lumaEncoding);
  const viewer = made.viewer;
  if (my !== generation) {
    viewer.destroy();
    return null;
  }
  viewer.setReducedMotion(state.reducedMotion);
  viewer.setSettings(currentSettings());
  viewer.setView(currentView());

  let stopped = false;
  let inFlight = false;
  const tick = async (now: number): Promise<void> => {
    if (stopped) return;
    if (!inFlight) {
      inFlight = true;
      const seq = inputSeq;
      let failure: GpuFailure | undefined;
      let report: Awaited<ReturnType<LiveViewer["frame"]>> | undefined;
      try {
        report = await viewer.frame(now);
        failure = report.failure;
      } catch (e) {
        failure = { ok: false, code: "validation-error", message: e instanceof Error ? e.message : String(e) };
      }
      inFlight = false;
      if (stopped) return;
      if (failure) {
        stopped = true;
        viewer.destroy();
        onFailure(failure);
        return;
      }
      if (report) {
        state.shimmerTimeSec = report.timeSec;
        if (report.worked) {
          state.lastFrameMs = report.totalMs;
          state.idle = false;
          if (state.status === "loading") {
            state.status = "ready";
            renderStatus();
          }
          renderReadout();
        } else if (seq === inputSeq) {
          state.idle = true;
        }
      }
    }
    requestAnimationFrame((t) => void tick(t));
  };
  requestAnimationFrame((t) => void tick(t));

  active = {
    poke: () => {
      viewer.setSettings(currentSettings());
      viewer.setView(currentView());
      viewer.setReducedMotion(state.reducedMotion);
      if (encoding.kind === "colour") viewer.setChromaSwitches(chromaSwitches);
    },
    stepClock: (sec) => viewer.stepClock(sec),
    checksum: async () => {
      if (encoding.kind === "colour") {
        const r = await viewer.readDisplayedColour();
        if (!r.ok) throw new Error(`[${r.code}] ${r.message}`);
        return fnv1a(r.value.y.data, r.value.cb.data, r.value.cr.data);
      }
      const r = await viewer.readDisplayed();
      if (!r.ok) throw new Error(`[${r.code}] ${r.message}`);
      return fnv1a(r.value.data);
    },
    destroy: () => {
      stopped = true;
      if (!inFlight) viewer.destroy();
      else void (async () => { while (inFlight) await new Promise((r) => setTimeout(r, 5)); viewer.destroy(); })();
    },
  };
  state.backend = "gpu";
  state.adapter = gpu.adapter.label;
  return null;
}

// ---------------------------------------------------------------------------
// CPU backend
// ---------------------------------------------------------------------------

function startCpu(my: number, source: Source, encoding: SourceEncoding): void {
  const canvas = freshCanvas();
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    setError("The page could not get a 2D canvas context.");
    return;
  }
  const colour = source.kind === "colour" && encoding.kind === "colour";
  // One rig per plane: luma alone for a grey photo, Y, Cb and Cr for colour (D8).
  const keys = colour ? (["y", "cb", "cr"] as const) : (["y"] as const);
  const rigs = keys.map((k) => {
    const enc = encoding.kind === "grey" ? encoding.enc : encoding.enc[k];
    const plane = source.kind === "grey" ? source.plane : source.planes[k];
    const ts = toRealTransforms(enc, 0);
    return { ts, means: domainMeans(ts, plane), sMax: enc.params.quant.sMax, plane, width: enc.width, height: enc.height };
  });
  setInspectData(encoding.kind === "grey" ? encoding.enc : encoding.enc.y);
  let dirty = true;
  let stopped = false;
  let lastNow: number | undefined;
  let stepSec = 0;
  let timeSec = 0;
  let displayedKey = "";

  const render = (): void => {
    const t0 = performance.now();
    const settings = currentSettings();
    // Luma gets the user's settings; chroma planes get them filtered by the chroma switches.
    const composed = rigs.map((r, i) => {
      const s = i === 0 ? settings : chromaSettings(settings, chromaSwitches);
      const so = composeSO(r.ts, r.means, s, timeSec, r.sMax, EFFECTS_ENABLED);
      const isos = composeIsos(r.ts, s, EFFECTS_ENABLED);
      return r.ts.map((t, j) => ({ ...t, s: so[2 * j]!, o: so[2 * j + 1]!, iso: isos[j] as Isometry }));
    });
    const bases = rigs.map((r, i) => decodeReal(r.width, r.height, composed[i]!, r.plane, 1, CPU_ITERATIONS));
    const v = currentView();
    const L = scaleLevelFor(v.zoom);
    const K = BASE_ZOOM * 2 ** L;
    const o = viewOrigin(v, K, side, side);
    const params = { L, ox: Math.max(0, o.ox), oy: Math.max(0, o.oy), outW: side, outH: side, z64: toZ64(v.zoom) };
    const img = ctx.createImageData(side, side);
    if (colour) {
      const rgba = colourWindow({
        bases: { y: bases[0]!, cb: bases[1]!, cr: bases[2]! },
        ts: { y: composed[0]!, cb: composed[1]!, cr: composed[2]! },
        view: params,
      });
      img.data.set(rgba);
      displayedKey = fnv1a(rgba);
    } else {
      const displayed = ladderView(bases[0]!, composed[0]!, rigs[0]!.width, rigs[0]!.height, params);
      for (let i = 0; i < displayed.data.length; i++) {
        const g = Math.min(255, Math.max(0, Math.round(displayed.data[i]!)));
        img.data[4 * i] = g;
        img.data[4 * i + 1] = g;
        img.data[4 * i + 2] = g;
        img.data[4 * i + 3] = 255;
      }
      displayedKey = fnv1a(displayed.data);
    }
    ctx.putImageData(img, 0, 0);
    state.lastFrameMs = performance.now() - t0;
  };

  const tick = (now: number): void => {
    if (stopped || my !== generation) return;
    const dt = lastNow === undefined ? 0 : now - lastNow;
    lastNow = now;
    const step = stepSec;
    stepSec = 0;
    timeSec = advanceClock({ timeSec }, dt, {
      reducedMotion: state.reducedMotion,
      ...(step !== 0 ? { userStepSec: step } : {}),
    }).timeSec;
    state.shimmerTimeSec = timeSec;
    const animating = needsAnimation({ shimmer: { on: values.shimmerOn } }, state.reducedMotion);
    if (dirty || animating) {
      dirty = false;
      try {
        render();
      } catch (e) {
        stopped = true;
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      state.idle = !animating;
      if (state.status === "loading") {
        state.status = "ready";
        renderStatus();
      }
      renderReadout();
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  active = {
    poke: () => { dirty = true; },
    stepClock: (sec) => { stepSec += sec; dirty = true; },
    checksum: async () => displayedKey,
    destroy: () => { stopped = true; },
  };
  state.backend = "cpu";
  state.adapter = null;
}

// ---------------------------------------------------------------------------
// Start / input
// ---------------------------------------------------------------------------

function onInput(): void {
  inputSeq++;
  state.idle = false;
  state.reducedMotion = reducedQuery.matches;
  state.zoom = view.zoom;
  renderReadout();
  active?.poke();
}

async function start(source: Source): Promise<void> {
  const my = ++generation;
  active?.destroy();
  active = null;
  state.status = "loading";
  state.backend = null;
  state.adapter = null;
  state.lastFrameMs = null;
  state.idle = false;
  state.gpuError = null;
  state.shimmerTimeSec = 0;
  state.colour = source.kind === "colour";
  $("chroma-switches").hidden = !state.colour;
  errorNote = "";
  renderStatus();

  if (source.kind === "colour") {
    try {
      checkColourSize(side, side);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
  }

  const goCpu = async (failure: GpuFailure, encoding: SourceEncoding | null): Promise<void> => {
    if (my !== generation) return;
    state.gpuError = toFailure(failure);
    state.backend = null;
    if (side > CPU_MAX_SIDE) {
      setError(`The CPU path covers images of at most ${CPU_MAX_SIDE} x ${CPU_MAX_SIDE}${source.kind === "colour" ? " (colour included)" : ""}; this one is ${side} x ${side}. Use a smaller size or a browser with WebGPU.`);
      return;
    }
    let enc: SourceEncoding;
    if (encoding) enc = encoding;
    else if (source.kind === "grey") {
      enc = { kind: "grey", enc: (await encodeAuto(source.plane, DEFAULT_ENCODE_PARAMS, { forceFallback: failure.code })).encoding };
    } else {
      enc = { kind: "colour", enc: (await encodeColour(source.planes, DEFAULT_ENCODE_PARAMS, { forceFallback: failure.code })).encoding };
    }
    if (my !== generation) return;
    startCpu(my, source, enc);
    renderStatus();
  };

  let failure: GpuFailure | null = null;
  let gpu: GpuSuccess | null = null;
  if (forcedParam !== null) {
    failure = { ok: false, code: forcedParam as FallbackCode, message: `Forced by forceFallback=${forcedParam}; the GPU path was not tried.` };
  } else {
    const g = await requestGpuDevice();
    if (g.ok) gpu = g;
    else failure = g;
  }
  if (my !== generation) return;

  let cpuEncoding: SourceEncoding | null = null;
  if (gpu) {
    // One encode result shape for both kinds: the encoding, and the first reason a plane fell back (if any).
    let encoded: SourceEncoding;
    let fallback: { code: FallbackCode; message: string } | undefined;
    if (source.kind === "grey") {
      const r = await encodeAuto(source.plane, DEFAULT_ENCODE_PARAMS, { gpu });
      encoded = { kind: "grey", enc: r.encoding };
      fallback = r.backend === "gpu" ? undefined : r.fallback;
    } else {
      const r = await encodeColour(source.planes, DEFAULT_ENCODE_PARAMS, { gpu });
      encoded = { kind: "colour", enc: r.encoding };
      fallback = r.firstFallback;
    }
    if (my !== generation) return;
    if (!fallback) {
      const failed = await startGpu(my, gpu, source, encoded, (f) => void goCpu(f, encoded));
      if (my !== generation) return;
      if (!failed) {
        renderStatus();
        renderReadout();
        return;
      }
      failure = failed;
      cpuEncoding = encoded;
    } else {
      failure = { ok: false, code: fallback.code, message: fallback.message };
      cpuEncoding = encoded;
    }
  }
  await goCpu(failure!, cpuEncoding);
}

// ---------------------------------------------------------------------------
// Pointer and keyboard on the canvas (the canvas element is replaced per backend,
// so listeners sit on the stable parent)
// ---------------------------------------------------------------------------

function pan(dx: number, dy: number): void {
  view = panBy(currentView(), dx, dy, side, side, side, side);
  onInput();
}

function wireStage(): void {
  const stage = $("stage");
  let drag: { x: number; y: number } | null = null;
  stage.addEventListener("pointerdown", (e) => {
    if (!(e.target instanceof HTMLCanvasElement)) return;
    drag = { x: e.clientX, y: e.clientY };
    e.target.setPointerCapture(e.pointerId);
  });
  stage.addEventListener("pointermove", (e) => {
    if (!(e.target instanceof HTMLCanvasElement)) return;
    if (!drag) {
      const r = e.target.getBoundingClientRect();
      const i = Math.min(side - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * side)));
      const j = Math.min(side - 1, Math.max(0, Math.floor(((e.clientY - r.top) / r.height) * side)));
      inspectAt(i, j);
      return;
    }
    const scale = side / e.target.getBoundingClientRect().width;
    const dx = (e.clientX - drag.x) * scale;
    const dy = (e.clientY - drag.y) * scale;
    drag = { x: e.clientX, y: e.clientY };
    pan(-dx, -dy); // the content follows the pointer
  });
  const end = (): void => { drag = null; };
  stage.addEventListener("pointerup", end);
  stage.addEventListener("pointercancel", end);
  stage.addEventListener("keydown", (e) => {
    if (!(e.target instanceof HTMLCanvasElement)) return;
    const d: Record<string, [number, number]> = {
      ArrowLeft: [-KEY_PAN_PX, 0], ArrowRight: [KEY_PAN_PX, 0], ArrowUp: [0, -KEY_PAN_PX], ArrowDown: [0, KEY_PAN_PX],
    };
    const v = d[e.key];
    if (!v) return;
    e.preventDefault();
    pan(v[0], v[1]);
    inspectAt(side >> 1, side >> 1); // keyboard: inspect the pixel at the centre of the view
  });
  stage.addEventListener("focusin", (e) => {
    if (e.target instanceof HTMLCanvasElement) inspectAt(side >> 1, side >> 1);
  });
}

function wireControls(): void {
  const zoom = $<HTMLInputElement>("viewer-zoom");
  zoom.max = String(ZOOM_MAX);
  zoom.addEventListener("input", () => {
    view = clampView({ ...view, zoom: Number(zoom.value) }, side, side, side, side);
    onInput();
  });
  $<HTMLInputElement>("viewer-shimmer-on").addEventListener("change", (e) => {
    values.shimmerOn = (e.target as HTMLInputElement).checked;
    onInput();
  });
  $("viewer-shimmer-step").addEventListener("click", () => {
    inputSeq++;
    state.idle = false;
    active?.stepClock(STEP_SEC);
  });
  reducedQuery.addEventListener("change", () => onInput());

  const select = $<HTMLSelectElement>("viewer-sample");
  for (const n of SAMPLES) {
    const o = document.createElement("option");
    o.value = n;
    o.textContent = n;
    select.append(o);
  }
  for (const n of COLOUR_SAMPLES) {
    const o = document.createElement("option");
    o.value = n;
    o.textContent = `${n.slice("colour/".length)} (colour)`;
    select.append(o);
  }
  if (!SAMPLES.includes(sampleName) && !COLOUR_SAMPLES.includes(sampleName)) {
    const o = document.createElement("option");
    o.value = sampleName;
    o.textContent = sampleName;
    select.append(o);
  }
  select.value = sampleName;
  select.addEventListener("change", () => {
    sampleName = select.value;
    void loadSample(sampleName).then((p) => start(p)).catch((e) => setError(e instanceof Error ? e.message : String(e)));
  });
  $<HTMLInputElement>("viewer-file").addEventListener("change", (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    void createImageBitmap(file)
      .then((bmp) => start(sourceFromBitmap(bmp, side)))
      .catch((err) => setError(`Could not read that file as an image. ${err instanceof Error ? err.message : String(err)}`));
  });
}

async function main(): Promise<void> {
  buildControls();
  buildChromaSwitches();
  wireControls();
  wireStage();
  renderReadout();
  if (!Number.isInteger(side) || side < 16 || side > 512 || side % 8 !== 0) {
    setError(`size must be a multiple of 8 from 16 to 512, got "${query.get("size")}".`);
    return;
  }
  if (forcedParam !== null && !isFallbackCode(forcedParam)) {
    setError(`Unknown forceFallback code "${forcedParam}".`);
    return;
  }
  try {
    await start(await loadSample(sampleName));
  } catch (e) {
    setError(e instanceof Error ? e.message : String(e));
  }
}

void main();
