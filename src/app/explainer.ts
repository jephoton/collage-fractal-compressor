/**
 * Animated explainer of the whole Collage pipeline (served at /explainer).
 *
 * The encode, search, decode, zoom, provenance and confidence scenes run the
 * real CPU codec from src/core on one study photo, so what you see is actual
 * output, not a mock-up. Scenes for parts not built yet (provenance UI,
 * AI comparison) say "planned". This is a learning and presentation aid, not
 * part of the product flow.
 *
 * Controls: Space play/pause, Left/Right previous/next scene. With
 * prefers-reduced-motion the page starts paused and shows each scene's final
 * frame. ?record=1 autoplays with no controls and sets window.__explainerDone
 * at the end (used by scripts/record-explainer.mjs).
 */

import { encodeGrey, type Encoding, type Transform } from "../core/encoder";
import { decode } from "../core/decoder";
import { clamp255, downsample2x, makePlane, rgbToYCbCr, type Plane } from "../core/image";
import { dequantiseO, dequantiseS, fit, momentsOf } from "../core/fit";
import { applyMap, forwardMap, ISOMETRIES, type Isometry } from "../core/isometry";
import { localVariance, psnr } from "../core/metrics";

declare global {
  interface Window {
    __explainerDone?: boolean;
  }
}

const W = 960;
const H = 540;
const PHOTO = "migrant-mother";
const ZOOM = 4;
const DECODE_ITERS = 12;
const PUMPKIN_FRAMES = 10;

const css = getComputedStyle(document.documentElement);
const tok = (name: string) => css.getPropertyValue(name).trim();
const C = {
  bg: tok("--bg"),
  panel: tok("--panel"),
  line: tok("--line"),
  text: tok("--text"),
  muted: tok("--muted"),
  range: tok("--range"),
  domain: tok("--domain"),
  best: tok("--best"),
  font: tok("--font"),
};

const ISO_NAMES = [
  "identity",
  "rotate 90°",
  "rotate 180°",
  "rotate 270°",
  "flip left-right",
  "flip top-bottom",
  "transpose",
  "anti-transpose",
];

// ---------------------------------------------------------------- data

interface Hop {
  x: number;
  y: number;
  t: Transform;
  sx: number;
  sy: number;
  s: number;
  o: number;
  decoded: number;
  recomputed: number;
}

interface Data {
  O: Plane;
  S: Plane;
  enc: Encoding;
  ts: Transform[];
  encodeMs: number;
  focus: Transform;
  focusIndex: number;
  domains: { dx: number; dy: number }[];
  domErr: number[];
  domIso: number[];
  bestSoFar: number[];
  winner: number;
  matchesEncoder: boolean;
  frames: Plane[];
  framePsnr: number[];
  fixedPsnr: number;
  Z: Plane;
  NN: Plane;
  psnrZ: number;
  psnrNN: number;
  chain: Hop[];
  rmsMin: number;
  rmsMax: number;
  cv: {
    O: HTMLCanvasElement;
    S: HTMLCanvasElement;
    Z: HTMLCanvasElement;
    NN: HTMLCanvasElement;
    range: HTMLCanvasElement;
    frames: HTMLCanvasElement[];
    shrunk: HTMLCanvasElement[];
    fitted: HTMLCanvasElement[];
    isos: HTMLCanvasElement[];
    heat: HTMLCanvasElement;
  };
}

function toCanvas(p: Plane): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = p.width;
  c.height = p.height;
  const g = c.getContext("2d")!;
  const img = g.createImageData(p.width, p.height);
  for (let i = 0; i < p.data.length; i++) {
    const v = Math.round(clamp255(p.data[i]!));
    img.data[4 * i] = v;
    img.data[4 * i + 1] = v;
    img.data[4 * i + 2] = v;
    img.data[4 * i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return c;
}

function block(p: Plane, ox: number, oy: number, n: number): Float32Array {
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) out[y * n + x] = p.data[(oy + y) * p.width + ox + x]!;
  return out;
}

async function loadLuma(name: string): Promise<Plane> {
  const resp = await fetch(new URL(`../../test-images/${name}.png`, import.meta.url));
  if (!resp.ok) throw new Error(`cannot load ${name}.png (HTTP ${resp.status})`);
  const bmp = await createImageBitmap(await resp.blob());
  const c = document.createElement("canvas");
  c.width = bmp.width;
  c.height = bmp.height;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(bmp, 0, 0);
  const rgba = g.getImageData(0, 0, c.width, c.height).data;
  const data = new Float32Array(c.width * c.height);
  for (let i = 0; i < data.length; i++) {
    data[i] = Math.round(rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y);
  }
  return makePlane(c.width, c.height, data);
}

/** A jack-o'-lantern drawn procedurally, as a luma plane (the "any start image"). */
function pumpkinPlane(n: number): Plane {
  const c = document.createElement("canvas");
  c.width = n;
  c.height = n;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.fillStyle = "#1b1b2a";
  g.fillRect(0, 0, n, n);
  const cx = n / 2, cy = n * 0.56;
  for (const [dx, rx, col] of [[-0.22, 0.2, "#c85f12"], [0.22, 0.2, "#c85f12"], [-0.1, 0.22, "#e8751a"], [0.1, 0.22, "#e8751a"], [0, 0.2, "#f08a24"]] as const) {
    g.fillStyle = col;
    g.beginPath();
    g.ellipse(cx + dx * n, cy, rx * n, 0.3 * n, 0, 0, Math.PI * 2);
    g.fill();
  }
  g.fillStyle = "#3d6b2a";
  g.fillRect(cx - 0.03 * n, cy - 0.4 * n, 0.06 * n, 0.14 * n);
  g.fillStyle = "#1b1b2a";
  const tri = (pts: number[]) => {
    g.beginPath();
    g.moveTo(pts[0]! * n, pts[1]! * n);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i]! * n, pts[i + 1]! * n);
    g.closePath();
    g.fill();
  };
  tri([0.32, 0.5, 0.42, 0.5, 0.37, 0.4]);
  tri([0.58, 0.5, 0.68, 0.5, 0.63, 0.4]);
  tri([0.3, 0.64, 0.7, 0.64, 0.62, 0.74, 0.5, 0.68, 0.38, 0.74]);
  const rgba = g.getImageData(0, 0, n, n).data;
  const data = new Float32Array(n * n);
  for (let i = 0; i < data.length; i++) data[i] = rgbToYCbCr({ r: rgba[4 * i]!, g: rgba[4 * i + 1]!, b: rgba[4 * i + 2]! }).y;
  return makePlane(n, n, data);
}

/** Cividis, approximated by 5 stops of matplotlib's map (perceptually uniform, colour-blind safe). */
const CIVIDIS: [number, number, number][] = [
  [0, 32, 77],
  [65, 77, 107],
  [124, 123, 120],
  [188, 175, 111],
  [255, 234, 70],
];
function cividis(t: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, t)) * (CIVIDIS.length - 1);
  const i = Math.min(CIVIDIS.length - 2, Math.floor(x));
  const f = x - i;
  const a = CIVIDIS[i]!, b = CIVIDIS[i + 1]!;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

async function prepare(): Promise<Data> {
  const O = await loadLuma(PHOTO); // 512x512 greyscale study crop: the truth
  const S = downsample2x(downsample2x(O)); // 128x128: what gets encoded
  const t0 = performance.now();
  const enc = encodeGrey(S);
  const encodeMs = performance.now() - t0;
  const ts = enc.transforms[0]!;
  const q = enc.params.quant;
  const cols = S.width / 8;

  // Focus block: the most textured block in the central half of the image.
  let focusIndex = 0, bestVar = -1;
  ts.forEach((t, i) => {
    if (t.rx < 32 || t.rx >= 96 || t.ry < 32 || t.ry >= 96) return;
    const v = localVariance(block(S, t.rx, t.ry, 8));
    if (v > bestVar) { bestVar = v; focusIndex = i; }
  });
  const focus = ts[focusIndex]!;

  // Re-run the search for the focus block, keeping every domain's best error
  // (same pairing as encodePlane: shrunk[map[i]] against b[i]).
  const b = block(S, focus.rx, focus.ry, 8);
  const maps = ISOMETRIES.map((iso) => forwardMap(iso, 8));
  const domains: { dx: number; dy: number }[] = [];
  const domErr: number[] = [], domIso: number[] = [], bestSoFar: number[] = [];
  const shrunkCv: HTMLCanvasElement[] = [], fittedCv: HTMLCanvasElement[] = [];
  let winner = 0;
  const shrunkPlanes: Float32Array[] = [];
  for (let dy = 0; dy + 16 <= S.height; dy += 8) {
    for (let dx = 0; dx + 16 <= S.width; dx += 8) {
      const shrunk = downsample2x(makePlane(16, 16, block(S, dx, dy, 16))).data;
      let e = Infinity, iso = 0, sQ = 0, oQ = 0;
      maps.forEach((map, k) => {
        const r = fit(momentsOf(applyMap(shrunk, map), b), q);
        if (r.error < e) { e = r.error; iso = k; sQ = r.sQ; oQ = r.oQ; }
      });
      const d = domains.length;
      domains.push({ dx, dy });
      domErr.push(e);
      domIso.push(iso);
      if (d === 0 || e < domErr[winner]!) winner = d;
      bestSoFar.push(winner);
      shrunkPlanes.push(shrunk);
      shrunkCv.push(toCanvas(makePlane(8, 8, shrunk)));
      const a = applyMap(shrunk, maps[iso]!);
      const s = dequantiseS(sQ, q), o = dequantiseO(oQ, q);
      fittedCv.push(toCanvas(makePlane(8, 8, a.map((v) => clamp255(s * v + o)))));
    }
  }
  const win = domains[winner]!;
  const matchesEncoder = win.dx === focus.dx && win.dy === focus.dy && domIso[winner] === focus.iso;
  const isoCv = maps.map((map) => toCanvas(makePlane(8, 8, applyMap(shrunkPlanes[winner]!, map))));

  // Decode from a pumpkin at zoom 1, frame by frame, then at zoom 4.
  const pumpkin = pumpkinPlane(S.width);
  const frames: Plane[] = [];
  for (let i = 0; i <= PUMPKIN_FRAMES; i++) frames.push(i === 0 ? pumpkin : decode(enc, pumpkin, 1, i));
  const framePsnr = frames.map((f) => psnr(f.data, S.data));
  const fixedPsnr = psnr(decode(enc, pumpkin, 1, 40).data, S.data);
  const Z = decode(enc, pumpkin, ZOOM, DECODE_ITERS);
  const nn = new Float32Array(O.width * O.height);
  for (let y = 0; y < O.height; y++) for (let x = 0; x < O.width; x++) nn[y * O.width + x] = S.data[Math.floor(y / ZOOM) * S.width + Math.floor(x / ZOOM)]!;
  const NN = makePlane(O.width, O.height, nn);

  // Provenance chain on the zoom-4 canvas, starting inside the focus block.
  const zAt = (x: number, y: number) => Z.data[y * Z.width + x]!;
  const n = 8 * ZOOM;
  const chain: Hop[] = [];
  let px = focus.rx * ZOOM + n / 2 + 3, py = focus.ry * ZOOM + n / 2 - 5;
  for (let h = 0; h < 4; h++) {
    const t = ts[Math.floor(py / n) * cols + Math.floor(px / n)]!;
    const m = forwardMap(t.iso, n)[(py - t.ry * ZOOM) * n + (px - t.rx * ZOOM)]!;
    const sx = t.dx * ZOOM + 2 * (m % n), sy = t.dy * ZOOM + 2 * Math.floor(m / n);
    const s = dequantiseS(t.sQ, q), o = dequantiseO(t.oQ, q);
    const mean = (zAt(sx, sy) + zAt(sx + 1, sy) + zAt(sx, sy + 1) + zAt(sx + 1, sy + 1)) / 4;
    chain.push({ x: px, y: py, t, sx, sy, s, o, decoded: zAt(px, py), recomputed: clamp255(s * mean + o) });
    px = sx;
    py = sy;
  }

  // Confidence heat-map: per-block RMS collage error.
  const rmsVals = ts.map((t) => t.collageRms);
  const rmsMin = Math.min(...rmsVals), rmsMax = Math.max(...rmsVals);
  const heat = document.createElement("canvas");
  heat.width = cols;
  heat.height = S.height / 8;
  const hg = heat.getContext("2d")!;
  const himg = hg.createImageData(heat.width, heat.height);
  ts.forEach((t, i) => {
    const [r, g, bl] = cividis((t.collageRms - rmsMin) / (rmsMax - rmsMin || 1));
    himg.data[4 * i] = r; himg.data[4 * i + 1] = g; himg.data[4 * i + 2] = bl; himg.data[4 * i + 3] = 255;
  });
  hg.putImageData(himg, 0, 0);

  return {
    O, S, enc, ts, encodeMs, focus, focusIndex, domains, domErr, domIso, bestSoFar, winner, matchesEncoder,
    frames, framePsnr, fixedPsnr, Z, NN, psnrZ: psnr(Z.data, O.data), psnrNN: psnr(NN.data, O.data), chain, rmsMin, rmsMax,
    cv: {
      O: toCanvas(O), S: toCanvas(S), Z: toCanvas(Z), NN: toCanvas(NN),
      range: toCanvas(makePlane(8, 8, b)), frames: frames.map(toCanvas),
      shrunk: shrunkCv, fitted: fittedCv, isos: isoCv, heat,
    },
  };
}

// ---------------------------------------------------------------- drawing helpers

const canvas = document.getElementById("stage") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const dpr = Math.max(1, Math.round(window.devicePixelRatio || 1));
canvas.width = W * dpr;
canvas.height = H * dpr;

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const ease = (x: number) => { const t = clamp01(x); return t * t * (3 - 2 * t); };
const seg = (t: number, a: number, b: number) => clamp01((t - a) / (b - a));
const f1 = (x: number) => x.toFixed(1);
const f3 = (x: number) => x.toFixed(3);

function clear(): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = C.panel;
  ctx.fillRect(0, 0, W, H);
}

function heading(s: string, step?: string): void {
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  if (step) {
    ctx.fillStyle = C.range;
    ctx.font = `600 14px ${C.font}`;
    ctx.fillText(step.toUpperCase(), 40, 24);
  }
  ctx.fillStyle = C.text;
  ctx.font = `600 26px ${C.font}`;
  ctx.fillText(s, 40, step ? 44 : 32);
}

function text(s: string, x: number, y: number, o: { size?: number; color?: string; align?: CanvasTextAlign; weight?: number } = {}): void {
  ctx.textBaseline = "top";
  ctx.textAlign = o.align ?? "left";
  ctx.fillStyle = o.color ?? C.muted;
  ctx.font = `${o.weight ?? 400} ${o.size ?? 15}px ${C.font}`;
  ctx.fillText(s, x, y);
}

/** Word-wrapped text; returns the y below the last line. */
function para(s: string, x: number, y: number, maxW: number, o: { size?: number; color?: string; weight?: number } = {}): number {
  const size = o.size ?? 16;
  ctx.font = `${o.weight ?? 400} ${size}px ${C.font}`;
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = o.color ?? C.text;
  let line = "";
  for (const word of s.split(" ")) {
    const tryLine = line ? `${line} ${word}` : word;
    if (ctx.measureText(tryLine).width > maxW && line) {
      ctx.fillText(line, x, y);
      y += size * 1.35;
      line = word;
    } else line = tryLine;
  }
  if (line) { ctx.fillText(line, x, y); y += size * 1.35; }
  return y;
}

function img(c: CanvasImageSource, x: number, y: number, w: number, h: number, smooth = false, src?: [number, number, number, number]): void {
  ctx.imageSmoothingEnabled = smooth;
  ctx.imageSmoothingQuality = "high";
  if (src) ctx.drawImage(c, src[0], src[1], src[2], src[3], x, y, w, h);
  else ctx.drawImage(c, x, y, w, h);
}

function box(x: number, y: number, w: number, h: number, color: string, lw = 2, dash: number[] = []): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.setLineDash(dash);
  ctx.strokeRect(x, y, w, h);
  ctx.restore();
}

function arrow(x1: number, y1: number, x2: number, y2: number, color: string, lw = 2.5, frac = 1): void {
  const xe = x1 + (x2 - x1) * frac, ye = y1 + (y2 - y1) * frac;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lw;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(xe, ye);
  ctx.stroke();
  if (frac > 0.05) {
    const a = Math.atan2(y2 - y1, x2 - x1), hl = 10;
    ctx.beginPath();
    ctx.moveTo(xe, ye);
    ctx.lineTo(xe - hl * Math.cos(a - 0.45), ye - hl * Math.sin(a - 0.45));
    ctx.lineTo(xe - hl * Math.cos(a + 0.45), ye - hl * Math.sin(a + 0.45));
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function dot(x: number, y: number, r: number, color: string): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

function chip(s: string, x: number, y: number, color: string): number {
  ctx.font = `600 12px ${C.font}`;
  const w = ctx.measureText(s).width + 14;
  const a = ctx.globalAlpha;
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, 20);
  ctx.fillStyle = "#0f1117";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillText(s, x + 7, y + 10.5);
  ctx.globalAlpha = a;
  return w;
}

// ---------------------------------------------------------------- scenes

interface Scene {
  title: string;
  ms: number;
  caption: (d: Data) => string;
  draw: (d: Data, t: number) => void;
}

const scenes: Scene[] = [
  {
    title: "The idea",
    ms: 8000,
    caption: () =>
      "<strong>Collage lets you zoom into any photo and see where every new pixel came from.</strong> It revives fractal image coding, a 1990s compression method that died because encoding took minutes to hours. WebGPU makes it take milliseconds.",
    draw: (d, t) => {
      clear();
      ctx.globalAlpha = ease(seg(t, 0, 0.3));
      text("Collage", W / 2, 110, { size: 64, color: C.text, weight: 700, align: "center" });
      text("Zoom into any photo and see where every new pixel came from.", W / 2, 200, { size: 24, color: C.text, align: "center" });
      text("Fractal image coding (Jacquin, 1992), revived with WebGPU.", W / 2, 242, { size: 17, align: "center" });
      ctx.globalAlpha = ease(seg(t, 0.3, 0.6));
      img(d.cv.O, W / 2 - 110, 290, 220, 220, true);
      text("Study photo: Dorothea Lange, Migrant Mother (1936), public domain", W / 2, 516, { size: 12, align: "center" });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "Why it matters",
    ms: 11000,
    caption: () =>
      "AI upscalers invent detail and hide where it came from. Collage's zoom invents detail too, and it looks <strong>less pretty</strong> than an AI upscale. The difference is that every invented pixel can be traced to a specific region of the same photo, and each region gets a score for how well its copy fits.",
    draw: (_d, t) => {
      clear();
      heading("Two ways to enlarge a photo");
      const col = (x: number, title: string, color: string, lines: string[], start: number) => {
        ctx.globalAlpha = ease(seg(t, start, start + 0.1));
        ctx.fillStyle = C.bg;
        ctx.fillRect(x, 110, 410, 360);
        box(x, 110, 410, 360, color, 2);
        text(title, x + 24, 130, { size: 22, color: C.text, weight: 600 });
        let y = 180;
        lines.forEach((l, i) => {
          ctx.globalAlpha = ease(seg(t, start + 0.1 + i * 0.1, start + 0.2 + i * 0.1));
          y = para(`• ${l}`, x + 24, y, 362, { size: 17 }) + 14;
        });
        ctx.globalAlpha = 1;
      };
      col(50, "AI upscaler", C.muted, [
        "Sharp, plausible detail.",
        "No record of where any of it came from.",
        "Known failure: PULSE (2020) turned a pixelated photo of Barack Obama into a white man's face.",
      ], 0);
      col(500, "Collage", C.range, [
        "Invents detail too, and it looks less pretty.",
        "Provenance: every new pixel is a shrunk copy of a specific region of the same photo.",
        "Confidence: the encoder scores how well each copy fits.",
      ], 0.4);
    },
  },
  {
    title: "The photo",
    ms: 9000,
    caption: (d) =>
      `For this demo the 512×512 study photo is kept as the truth and shrunk 4× to ${d.S.width}×${d.S.height}. That small image is all the encoder sees. Later we zoom it back up 4× and compare with the truth. Colour photos are converted to brightness (BT.601 luma) first.`,
    draw: (d, t) => {
      clear();
      heading("Start with a photo", "Step 1");
      ctx.globalAlpha = ease(seg(t, 0, 0.25));
      img(d.cv.O, 60, 110, 360, 360, true);
      text("Original, 512×512 (kept as the truth)", 60, 480, { size: 15 });
      ctx.globalAlpha = 1;
      arrow(440, 290, 520, 290, C.range, 3, ease(seg(t, 0.25, 0.45)));
      text("shrink 4×", 480, 300, { size: 14, align: "center" });
      ctx.globalAlpha = ease(seg(t, 0.45, 0.7));
      img(d.cv.S, 540, 110, 360, 360);
      text(`${d.S.width}×${d.S.height}: this is what gets encoded`, 540, 480, { size: 15 });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "Range blocks",
    ms: 9000,
    caption: (d) =>
      `The small image is cut into 8×8 <strong>range blocks</strong>, ${d.ts.length} of them. The encoder's job is to describe each one as a shrunk, rotated, contrast-adjusted copy of a bigger block somewhere else in the same image.`,
    draw: (d, t) => {
      clear();
      heading("Cut it into range blocks", "Step 2");
      const X = 60, Y = 100, S = 384, sc = S / d.S.width;
      img(d.cv.S, X, Y, S, S);
      const rows = Math.floor(ease(seg(t, 0.05, 0.6)) * (d.S.height / 8 + 1));
      ctx.strokeStyle = "rgba(230,159,0,0.55)";
      ctx.lineWidth = 1;
      for (let r = 0; r < rows; r++) {
        ctx.beginPath(); ctx.moveTo(X, Y + r * 8 * sc); ctx.lineTo(X + S, Y + r * 8 * sc); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(X + r * 8 * sc, Y); ctx.lineTo(X + r * 8 * sc, Y + S); ctx.stroke();
      }
      ctx.globalAlpha = ease(seg(t, 0.6, 0.8));
      const f = d.focus;
      box(X + f.rx * sc, Y + f.ry * sc, 8 * sc, 8 * sc, C.range, 3);
      img(d.cv.range, 560, 140, 200, 200);
      box(560, 140, 200, 200, C.range, 3);
      text("One range block, 8×8 pixels", 560, 352, { size: 15, color: C.text });
      text(`block #${d.focusIndex} at (${f.rx}, ${f.ry})`, 560, 374, { size: 14 });
      para(`${d.ts.length} blocks in total. Each will be replaced by a description, not pixels.`, 560, 410, 340, { size: 16 });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "Domain pool",
    ms: 10000,
    caption: (d) =>
      `Candidate sources are the <strong>domain blocks</strong>: every 16×16 block at 8-pixel steps, ${d.domains.length} of them here. Each is shrunk 2× by averaging every 2×2 group of pixels, so it becomes 8×8, the size of a range block.`,
    draw: (d, t) => {
      clear();
      heading("Gather candidate sources: domain blocks", "Step 3");
      const X = 60, Y = 100, S = 384, sc = S / d.S.width;
      img(d.cv.S, X, Y, S, S);
      const i = Math.floor(ease(seg(t, 0.05, 0.9)) * (d.domains.length - 1));
      const dm = d.domains[i]!;
      box(X + dm.dx * sc, Y + dm.dy * sc, 16 * sc, 16 * sc, C.domain, 3);
      img(d.cv.S, 520, 150, 160, 160, false, [dm.dx, dm.dy, 16, 16]);
      box(520, 150, 160, 160, C.domain, 2);
      text("16×16 domain", 520, 320, { size: 15, color: C.text });
      arrow(692, 230, 738, 230, C.domain, 3);
      text("average 2×2", 715, 240, { size: 12, align: "center" });
      img(d.cv.shrunk[i]!, 750, 150, 160, 160);
      box(750, 150, 160, 160, C.domain, 2);
      text("shrunk to 8×8", 750, 320, { size: 15, color: C.text });
      text(`domain ${i + 1} of ${d.domains.length}, at (${dm.dx}, ${dm.dy})`, 520, 370, { size: 15 });
    },
  },
  {
    title: "Eight orientations",
    ms: 9000,
    caption: (d) =>
      `Each shrunk domain is also tried in all <strong>8 orientations</strong> of a square: 4 rotations, each with or without a flip. So every range block has ${d.domains.length} × 8 = ${d.domains.length * 8} candidates. The green one is the orientation the search picks for our block.`,
    draw: (d, t) => {
      clear();
      heading("Try every rotation and flip", "Step 4");
      ISOMETRIES.forEach((iso: Isometry, k) => {
        ctx.globalAlpha = ease(seg(t, 0.05 + k * 0.08, 0.15 + k * 0.08));
        const x = 70 + (k % 4) * 220, y = 110 + Math.floor(k / 4) * 210;
        img(d.cv.isos[iso]!, x, y, 150, 150);
        const chosen = iso === d.domIso[d.winner] && t > 0.8;
        box(x, y, 150, 150, chosen ? C.best : C.line, chosen ? 4 : 1);
        text(`${iso}: ${ISO_NAMES[iso]}`, x, y + 160, { size: 15, color: chosen ? C.text : C.muted });
        if (chosen) text("chosen for this block", x, y + 180, { size: 13, color: C.best });
      });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "Fit and search",
    ms: 15000,
    caption: (d) => {
      const w = d.domains[d.winner]!;
      const q = d.enc.params.quant;
      return `For each candidate, least squares (your L1 derivation) gives the contrast <strong>s</strong> and brightness <strong>o</strong> that make s·(domain) + o closest to the block; s and o are rounded to short codes, and the error is measured with the rounded values. The search keeps the lowest error. Winner: domain at (${w.dx}, ${w.dy}), ${ISO_NAMES[d.domIso[d.winner]!]}, s = ${f3(dequantiseS(d.focus.sQ, q))}, o = ${f1(dequantiseO(d.focus.oQ, q))}, RMS error ${f1(d.focus.collageRms)} grey levels. ${d.matchesEncoder ? "This replay matches the encoder's own choice." : "Note: this replay differs from the encoder's choice."}`;
    },
    draw: (d, t) => {
      clear();
      heading("Fit every candidate, keep the best", "Step 5");
      const X = 40, Y = 100, S = 360, sc = S / d.S.width;
      img(d.cv.S, X, Y, S, S);
      const f = d.focus;
      const n = d.domains.length;
      const i = Math.min(n - 1, Math.floor(ease(seg(t, 0.03, 0.8)) * n));
      const best = d.bestSoFar[i]!;
      const bd = d.domains[best]!, cd = d.domains[i]!;
      box(X + cd.dx * sc, Y + cd.dy * sc, 16 * sc, 16 * sc, C.domain, 2, [5, 4]);
      box(X + bd.dx * sc, Y + bd.dy * sc, 16 * sc, 16 * sc, C.best, 3);
      box(X + f.rx * sc, Y + f.ry * sc, 8 * sc, 8 * sc, C.range, 3);
      const tiles: [HTMLCanvasElement, string, string, number[]][] = [
        [d.cv.range, "range block", C.range, []],
        [d.cv.fitted[i]!, "current: s·a + o", C.domain, [5, 4]],
        [d.cv.fitted[best]!, "best so far", C.best, []],
      ];
      tiles.forEach(([c, label, color, dash], k) => {
        const x = 440 + k * 165;
        img(c, x, 100, 130, 130);
        box(x, 100, 130, 130, color, 3, dash);
        text(label, x, 238, { size: 14, color: C.text });
      });
      // Error per domain (RMS, best orientation), drawn as the search goes.
      const PX = 440, PY = 290, PW = 480, PH = 150;
      ctx.fillStyle = C.bg;
      ctx.fillRect(PX, PY, PW, PH);
      const rmsOf = (e: number) => Math.sqrt(Math.max(0, e) / 64);
      const maxR = Math.max(...d.domErr.map(rmsOf));
      for (let k = 0; k <= i; k++) {
        const x = PX + (k / (n - 1)) * PW, y = PY + PH - (rmsOf(d.domErr[k]!) / maxR) * PH;
        if (k !== best) dot(x, y, 2, C.domain);
      }
      const by = PY + PH - (rmsOf(d.domErr[best]!) / maxR) * PH;
      dot(PX + (best / (n - 1)) * PW, by, 5, C.best);
      ctx.strokeStyle = C.best; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(PX, by); ctx.lineTo(PX + PW, by); ctx.stroke(); ctx.setLineDash([]);
      text("RMS error of each domain (best of its 8 orientations); dashed line = best so far", PX, PY + PH + 8, { size: 13 });
      text(`candidate ${(i + 1) * 8} of ${n * 8}`, PX, PY + PH + 28, { size: 14, color: C.text });
      if (t > 0.82) {
        const q = d.enc.params.quant;
        ctx.globalAlpha = ease(seg(t, 0.82, 0.9));
        text(`Winner: ${ISO_NAMES[d.domIso[d.winner]!]}, s = ${f3(dequantiseS(f.sQ, q))}, o = ${f1(dequantiseO(f.oQ, q))}, RMS ${f1(f.collageRms)} grey levels`, PX, PY + PH + 52, { size: 15, color: C.best, weight: 600 });
        ctx.globalAlpha = 1;
      }
    },
  },
  {
    title: "On the GPU",
    ms: 15000,
    caption: () =>
      "That search is the slow part, so it runs on the GPU: <strong>one workgroup of 256 threads per range block</strong>, all blocks at once. Each thread walks its share of the domains and compares each one against 8 rotated copies of the block. A halving tree merges the threads' results into the 4 best, and the CPU checks those 4 exactly in 64-bit. Measured on an AMD RDNA 2 in Chrome 157: a 512×512 photo-like image encodes in 315 ms on the GPU against 31.7 s on the CPU.",
    draw: (_d, t) => {
      clear();
      heading("Search every block at once on the GPU", "Step 6 (built: search.wgsl)");
      const X = 60, Y = 110, cell = 20;
      const gpu = t > 0.35;
      for (let r = 0; r < 16; r++) {
        for (let c = 0; c < 16; c++) {
          const k = r * 16 + c;
          let lit = 0;
          if (!gpu) lit = k < Math.floor(seg(t, 0.03, 0.33) * 30) ? 1 : 0;
          else lit = ease(seg(t, 0.36, 0.42));
          ctx.fillStyle = lit > 0 ? C.range : C.bg;
          ctx.globalAlpha = lit > 0 ? 0.35 + 0.65 * lit : 1;
          ctx.fillRect(X + c * cell + 1, Y + r * cell + 1, cell - 2, cell - 2);
        }
      }
      ctx.globalAlpha = 1;
      text(gpu ? "GPU: all 256 blocks in parallel" : "CPU: one block after another", X, Y + 330, { size: 17, color: C.text, weight: 600 });
      text(gpu ? "one workgroup per block" : "(sped up here; really far slower)", X, Y + 354, { size: 14 });

      // One workgroup: 256 threads as a 32x8 grid.
      const WX = 470, WY = 130, q = 13;
      text("Inside one workgroup (256 threads)", WX, WY - 26, { size: 15, color: C.text });
      const phase = seg(t, 0.45, 0.62);
      const red = seg(t, 0.64, 0.86);
      const alive = red > 0 ? 256 >> Math.min(8, Math.floor(red * 9)) : 256;
      for (let k = 0; k < 256; k++) {
        const x = WX + (k % 32) * q, y = WY + Math.floor(k / 32) * q;
        const on = t > 0.45 && k < alive && (phase >= 1 || ((k * 37) % 100) / 100 < phase);
        ctx.fillStyle = on ? C.domain : C.bg;
        ctx.fillRect(x, y, q - 2, q - 2);
      }
      let line1 = "", line2 = "";
      if (t < 0.45) line1 = "Range block loaded into fast shared memory, 8 times (one per orientation).";
      else if (t < 0.64) line1 = "Each thread takes every 256th domain and keeps its own 4 best.";
      else if (t < 0.88) { line1 = `Halving tree: ${alive} slot${alive === 1 ? "" : "s"} left.`; line2 = "Each step merges pairs of 4-best lists; barriers keep the steps in order."; }
      else { line1 = "Result: the 4 best candidates for this block."; line2 = "The CPU re-checks those 4 exactly and keeps the best."; }
      text(line1, WX, WY + 118, { size: 15, color: C.text });
      if (line2) text(line2, WX, WY + 140, { size: 15, color: C.text });
      ctx.globalAlpha = ease(seg(t, 0.88, 0.95));
      text("512×512 photo-like image: GPU 315 ms vs CPU 31.7 s (about 100×)", WX, WY + 200, { size: 16, color: C.best, weight: 600 });
      text("AMD RDNA 2, Chrome 157. On flat or repeating images many blocks fall", WX, WY + 226, { size: 13 });
      text("back to the CPU check and the GPU path is slower than the CPU.", WX, WY + 244, { size: 13 });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "The encoding",
    ms: 10000,
    caption: (d) => {
      const bits = Math.ceil(Math.log2(d.domains.length)) + 3 + d.enc.params.quant.sBits + d.enc.params.quant.oBits;
      return `The result is just a list: for each block, which domain, which orientation, and the s and o codes. ${d.ts.length} entries of about ${bits} bits is roughly ${Math.ceil((d.ts.length * bits) / 8)} bytes, against ${d.S.width * d.S.height} bytes of pixels. (A saved file format is a stretch goal, not built.) Encoding this image on the CPU took ${Math.round(d.encodeMs)} ms in this browser.`;
    },
    draw: (d, t) => {
      clear();
      heading("The encoding is a list of instructions", "Step 7");
      const q = d.enc.params.quant;
      const cols = ["block (x, y)", "copy from (x, y)", "orientation", "s", "o", "fit RMS"];
      const xs = [60, 210, 380, 560, 650, 750];
      cols.forEach((c, i) => text(c, xs[i]!, 110, { size: 14, color: C.text, weight: 600 }));
      ctx.fillStyle = C.line;
      ctx.fillRect(60, 134, 840, 1);
      const start = Math.max(0, d.focusIndex - 4);
      const rows = d.ts.slice(start, start + 11);
      const shown = Math.floor(ease(seg(t, 0.05, 0.7)) * rows.length);
      rows.slice(0, shown).forEach((r, k) => {
        const y = 146 + k * 30;
        const hl = start + k === d.focusIndex;
        const cells = [`(${r.rx}, ${r.ry})`, `(${r.dx}, ${r.dy})`, ISO_NAMES[r.iso]!, f3(dequantiseS(r.sQ, q)), f1(dequantiseO(r.oQ, q)), f1(r.collageRms)];
        cells.forEach((c, i) => text(c, xs[i]!, y, { size: 15, color: hl ? C.range : C.muted, weight: hl ? 600 : 400 }));
      });
      ctx.globalAlpha = ease(seg(t, 0.72, 0.85));
      text(`… ${d.ts.length} rows in total. No pixels are stored.`, 60, 486, { size: 16, color: C.text });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "Decode from a pumpkin",
    ms: 12000,
    caption: (d) =>
      `To decode, start from <strong>any image</strong>, here a pumpkin, and apply every instruction at once, over and over. Because every |s| is below 1, each round shrinks the difference from the answer, so it converges from anything (the Banach fixed-point theorem). After ${PUMPKIN_FRAMES} rounds it is ${f1(d.framePsnr[PUMPKIN_FRAMES]!)} dB PSNR from the encoded image, and running it to convergence only reaches ${f1(d.fixedPsnr)} dB: the result is the code's fixed point, an approximation of the image, not the image itself. With fixed 8×8 blocks the approximation is coarse; adaptive blocks (M6) should improve it.`,
    draw: (d, t) => {
      clear();
      heading("Decode: start anywhere, repeat", "Step 8 (CPU decoder: yours, L2)");
      const i = Math.min(PUMPKIN_FRAMES, Math.floor(ease(seg(t, 0.08, 0.85)) * (PUMPKIN_FRAMES + 1)));
      img(d.cv.frames[i]!, 60, 100, 300, 300);
      text(i === 0 ? "start image (a pumpkin)" : `after ${i} round${i === 1 ? "" : "s"}`, 60, 408, { size: 16, color: C.text });
      text(i === 0 ? "" : `PSNR vs target: ${f1(d.framePsnr[i]!)} dB`, 60, 430, { size: 15, color: C.best });
      arrow(380, 250, 440, 250, C.muted, 2);
      img(d.cv.S, 460, 100, 300, 300);
      text("target: the encoded 128×128 image", 460, 408, { size: 16, color: C.text });
      for (let k = 0; k <= PUMPKIN_FRAMES; k++) {
        const x = 60 + k * 78;
        img(d.cv.frames[k]!, x, 462, 64, 64);
        box(x, 462, 64, 64, k === i ? C.range : C.line, k === i ? 3 : 1);
      }
    },
  },
  {
    title: "Zoom",
    ms: 13000,
    caption: (d) =>
      `To zoom 4×, run the same instructions on a canvas 4× larger. The maps keep working at the finer scale and <strong>invent</strong> detail the small image never had: invented, not recovered. Compared with the real photo over the whole image: Collage ${f1(d.psnrZ)} dB, plain pixel-repeat ${f1(d.psnrNN)} dB.${d.psnrZ < d.psnrNN ? " <strong>By that measure Collage is less accurate than simply repeating pixels.</strong> Its value is that every pixel is traceable, not that it is closer to the truth." : ""} No method can recover detail the camera did not capture.`,
    draw: (d, t) => {
      clear();
      heading("Zoom 4×: same instructions, bigger canvas", "Step 9 (GPU decoder planned, M4)");
      const z = ease(seg(t, 0.15, 0.6));
      const f = d.focus;
      const cx = (f.rx + 4) * ZOOM, cy = (f.ry + 4) * ZOOM;
      const side = 512 + (128 - 512) * z;
      const sx = Math.min(512 - side, Math.max(0, cx - side / 2)), sy = Math.min(512 - side, Math.max(0, cy - side / 2));
      const panels: [HTMLCanvasElement, string, string, boolean][] = [
        [d.cv.NN, "pixel repeat 4× (blocky)", `${f1(d.psnrNN)} dB`, false],
        [d.cv.Z, "Collage 4× (invented detail)", `${f1(d.psnrZ)} dB`, false],
        [d.cv.O, "the real photo (truth)", "reference", true],
      ];
      panels.forEach(([c, label, score, smooth], k) => {
        const x = 40 + k * 300;
        img(c, x, 110, 280, 280, smooth && z < 0.5, [sx, sy, side, side]);
        box(x, 110, 280, 280, k === 1 ? C.range : C.line, k === 1 ? 3 : 1);
        text(label, x, 400, { size: 16, color: C.text });
        text(`PSNR vs truth: ${score}`, x, 424, { size: 14 });
      });
      ctx.globalAlpha = ease(seg(t, 0.65, 0.8));
      para(d.psnrZ < d.psnrNN ? "Honest limit: here Collage is less accurate than pixel repeat, and less pretty than an AI upscaler. What it offers instead is the next step." : "Honest limit: Collage's zoom is less pretty than an AI upscaler's. What it offers instead is the next step.", 40, 466, 880, { size: 16 });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "Provenance",
    ms: 15000,
    caption: (d) => {
      const h = d.chain[0]!;
      return `Pick any zoomed pixel. Its value is <strong>s × (average of 4 source pixels) + o</strong>, where the source sits in a known place, turned by a known orientation. Following the source's own instruction gives a chain of hops across the photo. Check for the first hop: decoded ${f1(h.decoded)}, recomputed from its source ${f1(h.recomputed)} grey levels (after ${DECODE_ITERS} rounds, near the fixed point). This is true by construction. The hover UI is planned (M5).`;
    },
    draw: (d, t) => {
      clear();
      heading("Provenance: where did this pixel come from?", "Step 10 (maths here; UI planned, M5)");
      const X = 40, Y = 90, S = 416, sc = S / d.Z.width, n = 8 * ZOOM;
      img(d.cv.Z, X, Y, S, S);
      const hops = Math.min(d.chain.length, 1 + Math.floor(seg(t, 0.1, 0.92) * d.chain.length));
      for (let k = 0; k < hops; k++) {
        const h = d.chain[k]!;
        const local = seg(t, 0.1 + (k / d.chain.length) * 0.82, 0.1 + ((k + 0.7) / d.chain.length) * 0.82);
        box(X + h.t.rx * ZOOM * sc, Y + h.t.ry * ZOOM * sc, n * sc, n * sc, C.range, 2);
        box(X + h.t.dx * ZOOM * sc, Y + h.t.dy * ZOOM * sc, 2 * n * sc, 2 * n * sc, C.domain, 2, [5, 4]);
        dot(X + h.x * sc, Y + h.y * sc, 5, C.range);
        arrow(X + h.x * sc, Y + h.y * sc, X + (h.sx + 1) * sc, Y + (h.sy + 1) * sc, C.best, 3, ease(local));
        if (local >= 1) dot(X + (h.sx + 1) * sc, Y + (h.sy + 1) * sc, 5, C.best);
        const ty = 100 + k * 100;
        text(`Hop ${k + 1}: pixel (${h.x}, ${h.y})`, 500, ty, { size: 16, color: C.text, weight: 600 });
        text(`← 2×2 source at (${h.sx}, ${h.sy}), ${ISO_NAMES[h.t.iso]}`, 500, ty + 22, { size: 14 });
        text(`s = ${f3(h.s)}, o = ${f1(h.o)}`, 500, ty + 42, { size: 14 });
        text(`decoded ${f1(h.decoded)}, recomputed ${f1(h.recomputed)}`, 500, ty + 62, { size: 14, color: C.best });
      }
      text("orange: the pixel's range block · dashed blue: its source domain · green arrow: the hop", X, Y + S + 8, { size: 13 });
    },
  },
  {
    title: "Confidence",
    ms: 13000,
    caption: () =>
      "Each block also has a score: how closely its best copy matched (RMS collage error). Bright means a poor match, so that zoomed detail is a weaker guess. The confidence study tested whether this predicts real zoom error better than texture alone. At 2× zoom it did, on 21 of 24 photos. At 4× it did not, so the app should only make the claim up to 2× (decision 0003 is still yours to write).",
    draw: (d, t) => {
      clear();
      heading("Confidence: how well did each copy fit?", "Step 11 (study done; overlay planned, M5)");
      const X = 60, Y = 100, S = 384;
      img(d.cv.Z, X, Y, S, S);
      ctx.globalAlpha = 0.7 * ease(seg(t, 0.1, 0.35));
      img(d.cv.heat, X, Y, S, S);
      ctx.globalAlpha = 1;
      const BX = 480, BY = 110, BH = 260;
      for (let k = 0; k < BH; k++) {
        const [r, g, b] = cividis(1 - k / BH);
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(BX, BY + k, 24, 1);
      }
      box(BX, BY, 24, BH, C.line, 1);
      text(`${f1(d.rmsMax)} poor fit`, BX + 34, BY - 2, { size: 14, color: C.text });
      text(`${f1(d.rmsMin)} close fit`, BX + 34, BY + BH - 16, { size: 14, color: C.text });
      text("RMS collage error, grey levels (cividis)", BX, BY + BH + 12, { size: 13 });
      ctx.globalAlpha = ease(seg(t, 0.4, 0.55));
      text("Confidence study, 24 photos:", 620, 120, { size: 16, color: C.text, weight: 600 });
      chip("2× zoom: beats texture", 620, 150, C.best);
      para("Rank correlation with real error 0.988 vs 0.951 for texture; better on 21 of 24 photos.", 620, 178, 300, { size: 14 });
      ctx.globalAlpha = ease(seg(t, 0.6, 0.75));
      chip("4× zoom: no advantage", 620, 260, C.muted);
      para("0.954 vs 0.956; better on only 15 of 24.", 620, 288, 300, { size: 14 });
      ctx.globalAlpha = ease(seg(t, 0.8, 0.9));
      para("Provenance is unaffected: it is true by construction.", 620, 340, 300, { size: 15, color: C.text });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "Compare (planned)",
    ms: 9000,
    caption: () =>
      "The finished app puts an AI upscale of the same photo in the same viewport. It will look sharper. Ask it where any detail came from and it cannot say. This panel is planned for the product UI (M7); no AI upscale is shown here.",
    draw: (d, t) => {
      clear();
      heading("Side by side with an AI upscale", "Step 12 (planned, M7)");
      const f = d.focus;
      const cx = (f.rx + 4) * ZOOM, cy = (f.ry + 4) * ZOOM;
      const sx = Math.min(352, Math.max(0, cx - 80)), sy = Math.min(352, Math.max(0, cy - 80));
      img(d.cv.Z, 70, 110, 360, 360, false, [sx, sy, 160, 160]);
      box(70, 110, 360, 360, C.range, 3);
      text("Collage: click any pixel to see its source", 70, 480, { size: 16, color: C.text });
      ctx.globalAlpha = ease(seg(t, 0.2, 0.4));
      box(530, 110, 360, 360, C.muted, 2, [8, 6]);
      text("AI upscale of the same photo", 710, 260, { size: 18, color: C.text, align: "center" });
      text("(planned; precomputed with an open model)", 710, 290, { size: 14, align: "center" });
      text("\u201CWhere did this come from? It can't say.\u201D", 530, 480, { size: 16, color: C.text });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "Where the project is",
    ms: 13000,
    caption: () =>
      "Built so far: the CPU codec, the confidence study and the GPU encoder. Next: the GPU decoder, where you write decode.wgsl (L4), then the provenance and confidence overlays. The brief's cut line is M0–M5 in greyscale with a plain UI. Deadline: 4 December 2026, 2:00 PM PT.",
    draw: (_d, t) => {
      clear();
      heading("Where the project is now");
      const ms: [string, string, string][] = [
        ["M0–M1", "Scaffold and CPU codec (your decoder, L2)", "done"],
        ["M2", "Confidence study", "done · decision 0003 pending"],
        ["M3", "GPU encoder (search.wgsl)", "done"],
        ["M4", "GPU decoder (your decode.wgsl, L4), zoom", "next"],
        ["M5", "Provenance and confidence overlays", "planned · cut line"],
        ["M6", "Colour and adaptive blocks", "planned"],
        ["M7", "Product UI, AI compare, accessibility, deploy", "planned"],
        ["M8", "Video and Kiro write-up", "planned"],
      ];
      ms.forEach(([m, what, status], k) => {
        ctx.globalAlpha = ease(seg(t, 0.03 + k * 0.06, 0.1 + k * 0.06));
        const y = 100 + k * 44;
        text(m, 60, y, { size: 16, color: C.text, weight: 600 });
        text(what, 160, y, { size: 16, color: C.text });
        const color = status.startsWith("done") ? C.best : status.startsWith("next") ? C.range : C.muted;
        chip(status, 600, y - 2, color);
      });
      ctx.globalAlpha = ease(seg(t, 0.6, 0.75));
      text("Your learning track: L1 done · L2 done · L3 now (read search.wgsl) · L4 after M4 · L5 before the video", 60, 470, { size: 15, color: C.text });
      ctx.globalAlpha = 1;
    },
  },
  {
    title: "End",
    ms: 6000,
    caption: () => "<strong>Collage: zoom into any photo and see where every new pixel came from.</strong>",
    draw: (d, t) => {
      clear();
      ctx.globalAlpha = ease(seg(t, 0, 0.4));
      img(d.cv.Z, W / 2 - 130, 80, 260, 260);
      text("Collage", W / 2, 370, { size: 48, color: C.text, weight: 700, align: "center" });
      text("Zoom into any photo and see where every new pixel came from.", W / 2, 432, { size: 22, color: C.text, align: "center" });
      ctx.globalAlpha = 1;
    },
  },
];

// ---------------------------------------------------------------- player

const query = new URLSearchParams(location.search);
const record = query.has("record");
if (record) document.body.classList.add("record");
const reduced = !record && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const captionEl = document.getElementById("caption")!;
const playBtn = document.getElementById("play") as HTMLButtonElement;
const bar = document.getElementById("bar") as HTMLDivElement;
const list = document.getElementById("scenes")!;

let data: Data | null = null;
let index = 0;
let elapsed = 0;
let playing = !reduced;
let last = 0;

function showScene(i: number): void {
  index = Math.max(0, Math.min(scenes.length - 1, i));
  elapsed = 0;
  const s = scenes[index]!;
  if (data) {
    captionEl.innerHTML = s.caption(data);
    canvas.setAttribute("aria-label", `Scene ${index + 1} of ${scenes.length}: ${s.title}. ${captionEl.textContent ?? ""}`);
  }
  list.querySelectorAll("button").forEach((b, k) => {
    if (k === index) b.setAttribute("aria-current", "step");
    else b.removeAttribute("aria-current");
  });
  render();
}

function render(): void {
  if (!data) return;
  const s = scenes[index]!;
  const t = reduced ? 1 : Math.min(1, elapsed / s.ms);
  s.draw(data, t);
  const total = scenes.reduce((a, x) => a + x.ms, 0);
  const done = scenes.slice(0, index).reduce((a, x) => a + x.ms, 0) + t * s.ms;
  bar.style.width = `${(100 * done) / total}%`;
}

function setPlaying(p: boolean): void {
  playing = p;
  playBtn.textContent = p ? "Pause" : "Play";
}

function frame(now: number): void {
  const dt = last ? Math.min(100, now - last) : 0;
  last = now;
  if (playing && data) {
    elapsed += dt;
    if (elapsed >= scenes[index]!.ms) {
      if (index < scenes.length - 1) showScene(index + 1);
      else {
        elapsed = scenes[index]!.ms;
        setPlaying(false);
        window.__explainerDone = true;
      }
    }
    render();
  }
  requestAnimationFrame(frame);
}

scenes.forEach((s, k) => {
  const li = document.createElement("li");
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = `${k + 1}. ${s.title}`;
  b.addEventListener("click", () => showScene(k));
  li.append(b);
  list.append(li);
});
document.getElementById("prev")!.addEventListener("click", () => showScene(index - 1));
document.getElementById("next")!.addEventListener("click", () => showScene(index + 1));
document.getElementById("restart")!.addEventListener("click", () => {
  showScene(0);
  if (!reduced) setPlaying(true);
});
playBtn.addEventListener("click", () => setPlaying(!playing));
document.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLButtonElement && (e.key === " " || e.key === "Enter")) return;
  if (e.key === " ") {
    e.preventDefault();
    setPlaying(!playing);
  } else if (e.key === "ArrowRight") showScene(index + 1);
  else if (e.key === "ArrowLeft") showScene(index - 1);
});
setPlaying(playing);

// Let the "loading" message paint before the synchronous encode runs.
requestAnimationFrame(() =>
  setTimeout(() => {
    prepare()
      .then((d) => {
        data = d;
        document.getElementById("loading")!.remove();
        showScene(0);
        requestAnimationFrame(frame);
      })
      .catch((e: unknown) => {
        const el = document.getElementById("loading")!;
        el.textContent = `Could not prepare the animation: ${e instanceof Error ? e.message : String(e)}. Open it through the Vite dev server from the repository root.`;
      });
  }, 30),
);
