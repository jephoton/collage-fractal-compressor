import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// product-ui task 9.1 (R7.1, R7.2; design D9): the colour tokens in product.css meet WCAG 2.2 AA.

const css = readFileSync(new URL("./product.css", import.meta.url), "utf8");

function token(name: string): string {
  const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css);
  if (!m) throw new Error(`token --${name} not found as a 6-digit hex colour`);
  return m[1]!;
}

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

export function contrast(a: string, b: string): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (l1 + 0.05) / (l2 + 0.05);
}

describe("design tokens", () => {
  it("contrast() matches known WCAG values (white on black is 21, equal colours 1)", () => {
    expect(contrast("#ffffff", "#000000")).toBeCloseTo(21, 6);
    expect(contrast("#777777", "#777777")).toBeCloseTo(1, 6);
  });

  it.each([
    ["text", "bg", 4.5],
    ["text", "surface", 4.5],
    ["text", "surface-2", 4.5],
    ["muted", "bg", 4.5],
    ["muted", "surface", 4.5],
    ["muted", "surface-2", 4.5],
    ["accent", "bg", 4.5],
    ["accent", "surface", 4.5],
    ["accent-text", "accent", 4.5],
    ["danger", "surface", 4.5],
  ])("text pair --%s on --%s has at least %s:1", (fg, bg, min) => {
    expect(contrast(token(fg), token(bg))).toBeGreaterThanOrEqual(min);
  });

  it.each([
    ["focus", "bg", 3],
    ["focus", "surface", 3],
    // control borders (select, secondary buttons) are UI component boundaries: 3:1 (WCAG 1.4.11)
    ["border", "surface", 3],
    ["border", "surface-2", 3],
  ])("UI pair --%s on --%s has at least %s:1", (fg, bg, min) => {
    expect(contrast(token(fg), token(bg))).toBeGreaterThanOrEqual(min);
  });

  it("the focus ring is at least 2 px", () => {
    const m = /:focus-visible\s*\{\s*outline:\s*(\d+)px/.exec(css);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(2);
  });
});
