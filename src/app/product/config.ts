/**
 * Product configuration (product-ui design D7, Q1 to Q5; decision 0012). Every product choice the
 * author can revisit is one constant here.
 */
import { EFFECTS_ENABLED, type EffectFlags } from "../../core/effects";

/** Effects that ship: abstraction is cut (decision 0012); the code stays behind this flag. */
export const PRODUCT_EFFECTS: EffectFlags = { ...EFFECTS_ENABLED, abstraction: false };

export interface Sample {
  /** Path under test-images/ without ".png" ("colour/<name>" for the colour crops). */
  readonly path: string;
  readonly label: string;
  /** Alt text of the thumbnail. */
  readonly alt: string;
}

/** One-click samples (design Q4); sources in test-images/SOURCES.md. */
export const PRODUCT_SAMPLES: readonly Sample[] = [
  { path: "colour/dresden-zwinger", label: "Dresden, 1890s", alt: "Colour photochrom print of the Dresden Zwinger palace and its gardens" },
  { path: "colour/documerica-rowan", label: "Desert rock", alt: "Colour photograph of eroded desert rock ridges" },
  { path: "colour/apollo8-earthrise", label: "Earthrise", alt: "The Earth rising over the Moon's horizon, photographed from Apollo 8" },
  { path: "migrant-mother", label: "Migrant Mother", alt: "Black-and-white portrait of a mother with her children, 1936" },
];

/** The product's encoder host loop gives the browser a turn every this many ms (design D4). */
export const ENCODE_YIELD_MS = 12;
