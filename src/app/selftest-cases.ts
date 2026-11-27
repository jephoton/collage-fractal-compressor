/**
 * Seeded image generators and the case list for the /selftest page
 * (gpu-encoder spec, R7.7, R13.6). Pure: no DOM, no WebGPU. A failure
 * reproduces from the case name and seed shown in the results table.
 */

import { makePlane, type Plane } from "../core/image";

export type CaseKind =
  | "noise"
  | "smooth-noise"
  | "gradient"
  | "constant"
  | "tiled-8"
  | "high-contrast"
  | "near-flat";

export const CASE_KINDS: readonly CaseKind[] = [
  "noise",
  "smooth-noise",
  "gradient",
  "constant",
  "tiled-8",
  "high-contrast",
  "near-flat",
];

/** Kinds whose winner is exactly known: domain index 0 (R9.4). */
export const EXACT_TIE_KINDS: readonly CaseKind[] = ["constant", "tiled-8"];

export interface SelftestCase {
  readonly name: string;
  readonly kind: CaseKind;
  readonly width: number;
  readonly height: number;
  readonly seed: number;
  /** True for the 512x512 timing case (R10.4). */
  readonly timing?: boolean;
}

/** mulberry32: small seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampInt(v: number): number {
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}

/** Generate a plane of the given kind. Same arguments give identical pixels. */
export function generateImage(kind: CaseKind, width: number, height: number, seed: number): Plane {
  const rnd = mulberry32(seed);
  const data = new Float32Array(width * height);
  switch (kind) {
    case "noise":
      for (let i = 0; i < data.length; i++) data[i] = clampInt(rnd() * 255);
      break;
    case "smooth-noise": {
      const fx = 0.5 + rnd() * 2;
      const fy = 0.5 + rnd() * 2;
      const ph = rnd() * Math.PI * 2;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const base =
            128 + 90 * Math.sin((fx * x * 2 * Math.PI) / width + ph) * Math.cos((fy * y * 2 * Math.PI) / height);
          data[y * width + x] = clampInt(base + (rnd() - 0.5) * 24);
        }
      }
      break;
    }
    case "gradient": {
      const gx = 0.5 + rnd();
      const gy = rnd();
      const norm = gx * width + gy * height;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) data[y * width + x] = clampInt((255 * (gx * x + gy * y)) / norm);
      }
      break;
    }
    case "constant":
      data.fill(clampInt(rnd() * 255));
      break;
    case "tiled-8": {
      const tile = new Float32Array(64);
      for (let i = 0; i < 64; i++) tile[i] = clampInt(rnd() * 255);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) data[y * width + x] = tile[(y % 8) * 8 + (x % 8)]!;
      }
      break;
    }
    case "high-contrast":
      for (let i = 0; i < data.length; i++) data[i] = rnd() < 0.5 ? 0 : 255;
      break;
    case "near-flat": {
      const base = 20 + Math.floor(rnd() * 200);
      for (let i = 0; i < data.length; i++) data[i] = clampInt(base + Math.floor(rnd() * 3) - 1);
      break;
    }
  }
  return makePlane(width, height, data);
}

/** The case list as data: sizes 32 to 256 for every kind, plus the 512 timing case. */
export function buildCaseList(): SelftestCase[] {
  const sizes = [32, 64, 128, 256];
  const cases: SelftestCase[] = [];
  let seed = 1001;
  for (const kind of CASE_KINDS) {
    for (const size of sizes) {
      // Keep the page quick: the largest size runs only for a subset of kinds.
      if (size === 256 && kind !== "noise" && kind !== "smooth-noise" && kind !== "constant" && kind !== "tiled-8") {
        continue;
      }
      cases.push({ name: `${kind}-${size}`, kind, width: size, height: size, seed: seed++ });
    }
  }
  cases.push({ name: "timing-512", kind: "smooth-noise", width: 512, height: 512, seed: 5120, timing: true });
  return cases;
}

export const SELFTEST_CASES: readonly SelftestCase[] = buildCaseList();

// ---------------------------------------------------------------------------
// Quadtree oracle cases (adaptive-blocks spec, R10.5).
// ---------------------------------------------------------------------------

/** Split threshold that forces all three Levels (16, 8 and 4) on any textured image. */
export const QUADTREE_LOW_THRESHOLD = 0.25;

export interface QuadtreeCase {
  readonly name: string;
  /** A seeded generator kind, or a test-images/ photo (greyscale centre crop). */
  readonly source: { readonly kind: CaseKind; readonly seed: number } | { readonly photo: string };
  readonly size: number;
  /** "default" uses DEFAULT_QUADTREE_PARAMS; "low" lowers the threshold to QUADTREE_LOW_THRESHOLD. */
  readonly variant: "default" | "low";
}

const QUADTREE_KINDS: readonly CaseKind[] = ["noise", "smooth-noise", "gradient", "tiled-8"];

/** Debug order (gpu.md): every kind at 32, then 64, then 128; the real photo crop last. */
export function buildQuadtreeCases(): QuadtreeCase[] {
  const cases: QuadtreeCase[] = [];
  let seed = 31001;
  for (const size of [32, 64, 128]) {
    for (const kind of QUADTREE_KINDS) {
      for (const variant of ["default", "low"] as const) {
        cases.push({ name: `qt-${kind}-${size}-${variant}`, source: { kind, seed: seed++ }, size, variant });
      }
    }
  }
  for (const variant of ["default", "low"] as const) {
    cases.push({ name: `qt-dresden-zwinger-128-${variant}`, source: { photo: "dresden-zwinger" }, size: 128, variant });
  }
  return cases;
}

export const QUADTREE_CASES: readonly QuadtreeCase[] = buildQuadtreeCases();
