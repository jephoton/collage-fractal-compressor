/**
 * Product configuration (product-ui design D7, Q1 to Q5; decision 0012). Every product choice the
 * author can revisit is one constant here.
 */
import { EFFECTS_ENABLED, type EffectFlags } from "../../core/effects";
import type { Isometry } from "../../core/isometry";

/** Effects that ship: abstraction is cut (decision 0012); the code stays behind this flag. */
export const PRODUCT_EFFECTS: EffectFlags = { ...EFFECTS_ENABLED, abstraction: false };

export interface Sample {
  /** Path under test-images/ without ".png" ("colour/<name>" for the colour crops). */
  readonly path: string;
  readonly label: string;
  /** Alt text of the thumbnail. */
  readonly alt: string;
  /** Short credit line shown on the page (from test-images/SOURCES.md). */
  readonly credit: string;
  /** The source page (Wikimedia Commons). */
  readonly href: string;
}

/** URL of a sample image. Two literal directories: Vite bundles `new URL(`dir/${x}`)` as a glob of ONE directory. */
export function sampleUrl(path: string): URL {
  return path.startsWith("colour/")
    ? new URL(`../../../test-images/colour/${path.slice("colour/".length)}.png`, import.meta.url)
    : new URL(`../../../test-images/${path}.png`, import.meta.url);
}

/** The 8 isometries of a square in plain words, in the order the kaleidoscope menu lists them. */
export const ISOMETRY_NAMES: ReadonlyArray<[Isometry, string]> = [
  [0, "Off"],
  [4, "Mirror left-right"],
  [5, "Mirror top-bottom"],
  [2, "Turn half a turn"],
  [1, "Turn a quarter turn"],
  [3, "Turn three quarters"],
  [6, "Mirror along the diagonal"],
  [7, "Mirror along the other diagonal"],
];

/** One-click samples (design Q4); sources in test-images/SOURCES.md, credited on the page. */
export const PRODUCT_SAMPLES: readonly Sample[] = [
  {
    path: "colour/dresden-zwinger", label: "Dresden, 1890s", alt: "Colour photochrom print of the Dresden Zwinger palace and its gardens",
    credit: "Detroit Publishing Co., photochrom, c. 1890–1900; Library of Congress; restoration by Adam Cuerden. Public domain.",
    href: "https://commons.wikimedia.org/wiki/File:Dresden._Zwinger_%26_Sophienkirche._-_Detroit_Publishing_Co.jpg",
  },
  {
    path: "colour/documerica-rowan", label: "Desert rock", alt: "Colour photograph of eroded desert rock ridges",
    credit: "Dick Rowan, EPA Documerica; US National Archives 543148. Public domain.",
    href: "https://commons.wikimedia.org/wiki/File:Documerica_Photograph_by_Dick_Rowan_-_NARA_-_543148.jpg",
  },
  {
    path: "colour/apollo8-earthrise", label: "Earthrise", alt: "The Earth rising over the Moon's horizon, photographed from Apollo 8",
    credit: "Bill Anders, NASA, Apollo 8, 1968. Public domain.",
    href: "https://commons.wikimedia.org/wiki/File:NASA-Apollo8-Dec24-Earthrise.jpg",
  },
  {
    path: "migrant-mother", label: "Migrant Mother", alt: "Black-and-white portrait of a mother with her children, 1936",
    credit: "Dorothea Lange, Farm Security Administration, 1936; Library of Congress. Public domain.",
    href: "https://commons.wikimedia.org/wiki/File:Lange-MigrantMother02.jpg",
  },
];

/**
 * Largest zoom the product offers (author, 2026-11-27, option B). The ladder goes to 1024×
 * (ZOOM_MAX, decision 0009), but each doubling multiplies the remaining detail by |s| < 1, so past
 * about 32× the invented detail has faded to flat colour. The dev viewer keeps 1024×.
 */
export const PRODUCT_ZOOM_MAX = 32;

/** The product's encoder host loop gives the browser a turn every this many ms (design D4). */
export const ENCODE_YIELD_MS = 12;
