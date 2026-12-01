/**
 * "How it works" on the homepage (author, 2026-11-27; replaces the viewer's drawer).
 *
 * Four plates worked by the real CPU codec from src/core on a 64 × 64 piece of the Dresden sample,
 * with fixed 4 × 4 blocks (8 × 8 rebuilt the piece at about 18 dB, 4 × 4 at about 24 dB, so the
 * rebuilt plates look like the photo):
 *   I.   the block grid; choose a block (click or arrow keys; no hover, so the pointer can cross the grid);
 *   II.  that block's rule, step by step: the region it copies, shrunk, turned, contrast and
 *        brightness, against the block itself;
 *   III. rebuilding the piece from a pumpkin, round by round (scrub or Play);
 *   IV.  the same rules bent by Dream, Detail negative and Kaleidoscope, rebuilt live.
 * Animations start only on a user action; under reduced motion the steps appear at once.
 * The plates are prepared when the section comes near the viewport, so the homepage loads fast.
 */
import { composeIsos, composeSO, DEFAULT_SETTINGS, domainMeans, type EffectSettings } from "../../core/effects";
import { DEFAULT_ENCODE_PARAMS, encodeGrey, type Encoding, type Transform } from "../../core/encoder";
import { clamp255, downsample2x, makePlane, rgbToYCbCr, type Plane } from "../../core/image";
import { applyIsometry, type Isometry } from "../../core/isometry";
import { iterateGrey } from "../../core/iterate";
import { decodeReal, toRealTransforms, type RealTransform } from "../../core/realdecode";
import { pumpkinPlane } from "../pumpkin";
import { ISOMETRY_NAMES, PRODUCT_EFFECTS, PRODUCT_SAMPLES, sampleUrl } from "./config";
import { syncFill } from "./fill";

const N = 64; // the piece is N × N
const B = 4; // block size (see the header comment for why 4, not 8)
const ROUNDS = 12;
const PLAY_MS = 250; // Play steps at most 4 times a second
const STEP_MS = 280; // delay between the revealed steps of plate II

export interface MethodOptions {
  /** Open the Dresden sample in the viewer. */
  openInViewer(): void;
  reducedMotion(): boolean;
}

const el = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`#${id} missing`);
  return e as T;
};

export function initMethod(opts: MethodOptions): void {
  const root = document.getElementById("method");
  if (!root) return;
  let started = false;
  const start = (): void => {
    if (started) return;
    started = true;
    build(opts).catch((e: unknown) => {
      el("method-loading").textContent = `The plates could not be prepared (${e instanceof Error ? e.message : String(e)}). The viewer still works.`;
    });
  };
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((x) => x.isIntersecting)) {
        io.disconnect();
        start();
      }
    }, { rootMargin: "600px" });
    io.observe(root);
  }
  // Also prepare them once the page is idle, so they are ready before anyone scrolls down.
  window.setTimeout(start, 1500);
}

/** A quarter of the Dresden photo around the palace front, scaled to N × N grey. */
async function loadPiece(): Promise<Plane> {
  const img = new Image();
  img.src = sampleUrl(PRODUCT_SAMPLES[0]!.path).href;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = N;
  c.height = N;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.imageSmoothingQuality = "high";
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  g.drawImage(img, w * 0.26, h * 0.1, w * 0.5, h * 0.5, 0, 0, N, N);
  const rgba = g.getImageData(0, 0, N, N).data;
  const data = new Float32Array(N * N);
  for (let i = 0; i < data.length; i++) data[i] = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y;
  return makePlane(N, N, data);
}

function draw(canvas: HTMLCanvasElement, p: Plane): void {
  canvas.width = p.width;
  canvas.height = p.height;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(p.width, p.height);
  for (let i = 0; i < p.data.length; i++) {
    const v = Math.round(clamp255(p.data[i]!));
    img.data.set([v, v, v, 255], 4 * i);
  }
  ctx.putImageData(img, 0, 0);
}

function crop(p: Plane, x: number, y: number, n: number): Plane {
  const out = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) out[j * n + i] = p.data[(y + j) * p.width + x + i]!;
  return makePlane(n, n, out);
}

function turnName(iso: Isometry): string {
  if (iso === 0) return "not turned";
  const name = ISOMETRY_NAMES.find(([k]) => k === iso)?.[1] ?? "";
  return name.charAt(0).toLowerCase() + name.slice(1);
}

async function build(opts: MethodOptions): Promise<void> {
  const piece = await loadPiece();
  const enc: Encoding = encodeGrey(piece, { ...DEFAULT_ENCODE_PARAMS, minRange: B, maxRange: 8, domainStride: 2 });
  const raw: Transform[] = enc.transforms[0]!;
  const ts: RealTransform[] = toRealTransforms(enc);
  const cols = N / B;
  const index = (col: number, row: number) => ts.findIndex((t) => t.rx === col * B && t.ry === row * B);

  el("method-loading").hidden = true;
  el("method-plates").hidden = false;

  // ------------------------------------------------------------ Plates I and II
  draw(el<HTMLCanvasElement>("m-photo"), piece);
  const overlay = el("m-overlay");
  const cells = el("m-cells");
  cells.setAttribute("role", "group");
  cells.style.setProperty("--cols", String(cols));
  const buttons: HTMLButtonElement[] = [];
  let sel = { col: 6, row: 4 };
  for (let row = 0; row < cols; row++) {
    for (let col = 0; col < cols; col++) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mcell";
      b.setAttribute("aria-label", `Block in column ${col + 1}, row ${row + 1}`);
      b.addEventListener("click", () => select(col, row, true));
      b.addEventListener("keydown", (e) => {
        const d: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
        const m = d[e.key];
        if (!m) return;
        e.preventDefault();
        const c = Math.min(cols - 1, Math.max(0, sel.col + m[0]));
        const r = Math.min(cols - 1, Math.max(0, sel.row + m[1]));
        select(c, r, true);
        buttons[r * cols + c]!.focus();
      });
      buttons.push(b);
      cells.append(b);
    }
  }

  const steps = Array.from(el("m-steps").querySelectorAll("li"));
  const stepCanvas = steps.map((li) => li.querySelector("canvas")!);
  let revealTimers: number[] = [];

  function reveal(): void {
    for (const t of revealTimers) clearTimeout(t);
    revealTimers = [];
    if (opts.reducedMotion()) {
      for (const li of steps) li.classList.add("on");
      return;
    }
    for (const li of steps) li.classList.remove("on");
    steps.forEach((li, k) => revealTimers.push(window.setTimeout(() => li.classList.add("on"), 60 + k * STEP_MS)));
  }

  function select(col: number, row: number, animate: boolean): void {
    if (sel.col === col && sel.row === row && !animate) return;
    sel = { col, row };
    buttons.forEach((b, k) => {
      const on = k === row * cols + col;
      b.tabIndex = on ? 0 : -1;
      b.setAttribute("aria-pressed", String(on));
    });
    const i = index(col, row);
    const t = ts[i]!;
    const q = raw[i]!;
    // Overlay: the grid, the chosen block, the region it copies, and an arrow from region to block.
    const grid = Array.from({ length: cols - 1 }, (_, k) => (k + 1) * B)
      .map((v) => `<line x1="${v}" y1="0" x2="${v}" y2="${N}"/><line x1="0" y1="${v}" x2="${N}" y2="${v}"/>`)
      .join("");
    const [bx, by] = [t.rx + B / 2, t.ry + B / 2];
    const [dx, dy] = [t.dx + B, t.dy + B];
    overlay.innerHTML =
      `<g class="mgrid">${grid}</g>` +
      `<rect class="mdomain" x="${t.dx + 0.25}" y="${t.dy + 0.25}" width="${2 * B - 0.5}" height="${2 * B - 0.5}"/>` +
      `<line class="marrow" x1="${dx}" y1="${dy}" x2="${bx}" y2="${by}"/>` +
      `<circle class="mdot" cx="${dx}" cy="${dy}" r="0.9"/>` +
      `<rect class="mblock" x="${t.rx + 0.25}" y="${t.ry + 0.25}" width="${B - 0.5}" height="${B - 0.5}"/>`;
    // Plate II: the five steps of the rule.
    const region = crop(piece, t.dx, t.dy, 2 * B);
    const shrunk = downsample2x(region);
    const turned = makePlane(B, B, applyIsometry(t.iso, shrunk.data, B));
    const adjusted = makePlane(B, B, turned.data.map((v) => clamp255(t.s * v + t.o)));
    const block = crop(piece, t.rx, t.ry, B);
    [region, shrunk, turned, adjusted, block].forEach((p, k) => draw(stepCanvas[k]!, p));
    el("m-turn-label").textContent = `Turned: ${turnName(t.iso)}`;
    el("m-adjust-label").textContent = `Contrast × ${t.s.toFixed(2)}, brightness ${t.o >= 0 ? "+" : "−"} ${Math.abs(t.o).toFixed(0)}`;
    el("m-block-label").textContent = `Chosen: the block in column ${col + 1}, row ${row + 1}. Click, or use the arrow keys, to choose another.`;
    el("m-rule").textContent =
      `Its rule: copy the region at (${t.dx}, ${t.dy}), shrink it, ${turnName(t.iso)}, multiply its contrast by ${t.s.toFixed(2)} and ` +
      `${t.o >= 0 ? "add" : "subtract"} ${Math.abs(t.o).toFixed(0)} to its brightness. The copy is off by ${q.collageRms.toFixed(1)} grey levels on average.`;
    if (animate) reveal();
  }
  select(sel.col, sel.row, true);
  el("m-replay").addEventListener("click", () => reveal());

  // ------------------------------------------------------------ Plate III
  const iterCanvas = el<HTMLCanvasElement>("iter-canvas");
  const iterSlider = el<HTMLInputElement>("iter");
  const play = el<HTMLButtonElement>("play");
  const frames = iterateGrey(N, N, ts, pumpkinPlane(N), ROUNDS);
  iterSlider.max = String(ROUNDS);
  const show = (k: number): void => {
    draw(iterCanvas, frames[k]!);
    iterSlider.value = String(k);
    syncFill(iterSlider);
    el("iter-out").textContent = String(k);
    iterSlider.setAttribute("aria-valuetext", `${k} round${k === 1 ? "" : "s"}`);
    const text = k === 0 ? "Start image: a pumpkin." : `After ${k} round${k === 1 ? "" : "s"} of the photo's rules.`;
    el("iter-text").textContent = text;
    iterCanvas.setAttribute("aria-label", text);
  };
  let timer: number | undefined;
  const stop = (): void => {
    clearInterval(timer);
    timer = undefined;
    play.textContent = "Play";
  };
  iterSlider.addEventListener("input", () => {
    stop();
    show(Number(iterSlider.value));
  });
  // Play is user-started, so it is allowed under reduced motion; it stops at the last round.
  play.addEventListener("click", () => {
    if (timer !== undefined) return stop();
    if (Number(iterSlider.value) >= ROUNDS) show(0);
    play.textContent = "Pause";
    timer = window.setInterval(() => {
      const k = Number(iterSlider.value) + 1;
      show(k);
      if (k >= ROUNDS) stop();
    }, PLAY_MS);
  });
  show(0);

  // ------------------------------------------------------------ Plate IV
  const means = domainMeans(ts, piece);
  const sMax = enc.params.quant.sMax;
  const kal = el<HTMLSelectElement>("m-kaleido");
  for (const [code, name] of ISOMETRY_NAMES) {
    const o = document.createElement("option");
    o.value = String(code);
    o.textContent = name;
    kal.append(o);
  }
  const dream = el<HTMLInputElement>("m-dream");
  const negative = el<HTMLInputElement>("m-negative");
  let pending = false;
  const rebuild = (): void => {
    pending = false;
    const s: EffectSettings = { ...DEFAULT_SETTINGS, lambda: Number(dream.value), negative: Number(negative.value), kaleidoscope: Number(kal.value) as Isometry };
    const so = composeSO(ts, means, s, 0, sMax, PRODUCT_EFFECTS);
    const isos = composeIsos(ts, s, PRODUCT_EFFECTS);
    const bent = ts.map((t, i) => ({ ...t, s: so[2 * i]!, o: so[2 * i + 1]!, iso: isos[i] as Isometry }));
    draw(el<HTMLCanvasElement>("m-bent"), decodeReal(N, N, bent, piece, 1, ROUNDS));
    el("m-dream-out").textContent = s.lambda.toFixed(2);
    el("m-negative-out").textContent = s.negative.toFixed(2);
    const parts = [s.lambda > 0 ? `dream ${s.lambda.toFixed(2)}` : "", s.negative > 0 ? `detail negative ${s.negative.toFixed(2)}` : "", s.kaleidoscope !== 0 ? `kaleidoscope: ${turnName(s.kaleidoscope)}` : ""].filter(Boolean);
    const caption = parts.length ? `The rules bent: ${parts.join(", ")}.` : "The rules as encoded.";
    el("m-bent-text").textContent = caption;
    el("m-bent").setAttribute("aria-label", `The piece rebuilt from ${parts.length ? "the bent rules" : "its rules"}`);
  };
  const schedule = (): void => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(rebuild);
  };
  for (const c of [dream, negative]) c.addEventListener("input", schedule);
  kal.addEventListener("change", schedule);
  rebuild();
  el("m-open").addEventListener("click", () => opts.openInViewer());
}
