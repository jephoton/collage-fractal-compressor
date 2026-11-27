import { expect, test, type Page } from "@playwright/test";
import { controlsFor } from "../core/effects";

/*
 * Smoke test for the development viewer at /viewer (effects spec R4.5, R7.7, R11.3 to R11.7).
 *
 * Written before the page exists (task 12.1); task 12.2 builds the page to this contract.
 * Until then every test fails because /viewer is missing (window.__viewer never appears).
 * Like selftest.spec.ts it runs in headed Chrome with WebGPU; a missing adapter is a
 * failure with the page's reason, not a skip.
 *
 * PAGE CONTRACT FOR TASK 12.2
 *
 * URL: /viewer?sample=<name>&size=<n>[&forceFallback=<FallbackCode>]
 *   sample  basename of a file in test-images without ".png" (default "migrant-mother");
 *           the page centre-crops it to size x size
 *   size    crop side in pixels (default 256); the tests use 128 for GPU runs and 64 for
 *           the CPU fallback run (the CPU path covers images of at most 128 x 128, R11.6)
 *   forceFallback  same codes as /selftest (FALLBACK_CODES); skips the GPU path
 *
 * window.__viewer (type ViewerState below), published as soon as the script starts:
 *   status           "loading" | "ready" | "error"; "ready" once the first frame is shown
 *   backend          "gpu" | "cpu" | null (null while loading)
 *   adapter          adapter description string, or null (CPU path, or still loading)
 *   level            current scale level L from scaleLevelFor(zoom)
 *   zoom             current zoom factor z (1 to ZOOM_MAX)
 *   lastFrameMs      total time of the last rendered frame, or null before the first
 *   idle             true when no change is pending and the settle frames are done
 *                    (FrameScheduler idle); the test waits for it before reading a checksum
 *   shimmerTimeSec   the effect clock handed to composeSO (advanceClock)
 *   reducedMotion    the matchMedia("(prefers-reduced-motion: reduce)") value the page used
 *   gpuError         null, or {code, message} of the GpuFailure that stopped or replaced
 *                    the GPU path (also set when a fallback is forced); never swallowed
 *   checksum()       async; resolves to a string (FNV-1a of the displayed f32 buffer, read
 *                    back for this call only; hex). Equal strings mean equal pixels.
 *
 * Test ids (data-testid):
 *   viewer-status    text with the status, backend, adapter, and the failure message when any
 *   viewer-failure   present only when gpuError is set; contains "[<code>] <message>"
 *   viewer-honesty   the one line saying the zoom invents detail and is less accurate than bicubic
 *   viewer-canvas    the canvas element
 *   viewer-readout   level, zoom and last frame ms as text
 *   control-<id>     one element per ControlSpec from controlsFor(), id = spec.id:
 *                    <input type="range"> with min, max, step from the spec and value =
 *                    default, except control-kaleidoscope, which is a <select> with the
 *                    options 0 ("none") to 7 (value = isometry code)
 *   viewer-shimmer-on    checkbox, unchecked by default
 *   viewer-shimmer-step  button; advances the effect clock by one fixed step; works under
 *                        reduced motion; shimmerTimeSec grows by more than 0
 *   viewer-zoom      <input type="range"> min 1, max ZOOM_MAX, step any or fine (fill works)
 *   viewer-sample    <select> of samples; viewer-file is the <input type="file">
 * Every interactive control shows a visible focus ring (outline style not "none").
 * Panning by arrow keys on the focused canvas is not covered here.
 */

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
  /** Colour spec R7.3: true when the loaded image went down the three-plane path. */
  colour?: boolean;
  /** Colour spec R7.3: which effects also apply to the Cb and Cr planes. */
  chromaSwitches?: Record<string, boolean>;
  checksum: () => Promise<string>;
}

const SAMPLE = "migrant-mother";

async function open(page: Page, query = ""): Promise<void> {
  await page.goto(`/viewer?sample=${SAMPLE}&size=128${query}`);
  await page.waitForFunction(() => {
    const v = (window as unknown as { __viewer?: { status: string } }).__viewer;
    return v?.status === "ready" || v?.status === "error";
  }, undefined, { timeout: 120_000 });
  await settle(page);
}

async function settle(page: Page): Promise<void> {
  await page.waitForFunction(
    () => (window as unknown as { __viewer?: { idle: boolean } }).__viewer?.idle === true,
    undefined,
    { timeout: 30_000 },
  );
}

const state = (page: Page): Promise<Omit<ViewerState, "checksum">> =>
  page.evaluate(() => {
    const { checksum: _c, ...rest } = (window as unknown as { __viewer: ViewerState }).__viewer;
    return rest;
  });

const checksum = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as { __viewer: ViewerState }).__viewer.checksum());

test("controls are built from controlsFor and the honesty line is shown", async ({ page }) => {
  await open(page);
  const s = await state(page);
  if (s.status !== "ready" || s.backend !== "gpu") {
    const reason = await page.getByTestId("viewer-status").innerText();
    throw new Error(`Viewer is not ready on the GPU. ${reason}`);
  }
  console.log(`Adapter: ${s.adapter}`);

  const specs = controlsFor();
  await expect(page.locator('[data-testid^="control-"]')).toHaveCount(specs.length);
  for (const c of specs) {
    const el = page.getByTestId(`control-${c.id}`);
    await expect(el, c.id).toBeVisible();
    if (c.id === "kaleidoscope") {
      const values = await el.locator("option").evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value));
      expect(values).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
    } else {
      await expect(el).toHaveAttribute("min", String(c.min));
      await expect(el).toHaveAttribute("max", String(c.max));
      await expect(el).toHaveAttribute("step", String(c.step));
      expect(Number(await el.inputValue())).toBeCloseTo(c.default, 6);
    }
  }
  await expect(page.getByTestId("viewer-honesty")).toContainText(/bicubic/i);
  await expect(page.getByTestId("viewer-shimmer-on")).not.toBeChecked();
});

test("dream slider and zoom change the displayed buffer; it is stable without input; no GPU error", async ({ page }) => {
  await open(page);
  expect((await state(page)).status).toBe("ready");

  const base = await checksum(page);
  // Stable with no input (R11.7): shimmer is off, so nothing may change by itself.
  await page.waitForTimeout(1000);
  await settle(page);
  expect(await checksum(page), "no input, no change").toBe(base);

  await page.getByTestId("control-dream").fill("0.8");
  await settle(page);
  const dreamed = await checksum(page);
  expect(dreamed, "dream slider must change the picture").not.toBe(base);
  await page.waitForTimeout(500);
  expect(await checksum(page), "stable after the dream change").toBe(dreamed);

  await page.getByTestId("viewer-zoom").fill("8");
  await settle(page);
  const s = await state(page);
  expect(s.zoom).toBeCloseTo(8, 3);
  expect(s.level, "zoom 8 is scale level 3").toBeGreaterThanOrEqual(3);
  const zoomed = await checksum(page);
  expect(zoomed, "zoom must change the picture").not.toBe(dreamed);
  await page.waitForTimeout(500);
  expect(await checksum(page), "stable after the zoom change").toBe(zoomed);

  const end = await state(page);
  expect(end.gpuError, JSON.stringify(end.gpuError)).toBeNull();
  expect(end.lastFrameMs).not.toBeNull();
  await expect(page.getByTestId("viewer-failure")).toHaveCount(0);
});

test("keyboard alone operates the sliders and every control is reachable with a visible focus ring", async ({ page }) => {
  await open(page);
  const before = await checksum(page);

  const dream = page.getByTestId("control-dream");
  await dream.focus();
  const start = Number(await dream.inputValue());
  for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowRight");
  await settle(page);
  expect(Number(await dream.inputValue()), "ArrowRight raises the dream value").toBeGreaterThan(start);
  const after = await checksum(page);
  expect(after, "keyboard-driven slider changes the picture").not.toBe(before);

  const zoom = page.getByTestId("viewer-zoom");
  await zoom.focus();
  const z0 = Number(await zoom.inputValue());
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await settle(page);
  expect(Number(await zoom.inputValue()), "ArrowRight raises the zoom").toBeGreaterThan(z0);

  // Tab walks through every control; each shows a focus outline.
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  const wanted = new Set<string>([
    ...controlsFor().map((c) => `control-${c.id}`),
    "viewer-zoom",
    "viewer-shimmer-on",
    "viewer-shimmer-step",
  ]);
  const seen = new Set<string>();
  for (let i = 0; i < 40 && seen.size < wanted.size; i++) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { id: el.dataset.testid ?? "", outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth };
    });
    if (info && wanted.has(info.id)) {
      seen.add(info.id);
      expect(info.outlineStyle, `${info.id} focus ring style`).not.toBe("none");
      expect(info.outlineWidth, `${info.id} focus ring width`).not.toBe("0px");
    }
  }
  expect([...wanted].filter((id) => !seen.has(id)), "controls not reachable with Tab").toEqual([]);
  expect((await state(page)).gpuError).toBeNull();
});

test("with reduced motion the shimmer clock does not advance on its own and the step button advances it", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page);
  expect((await state(page)).reducedMotion).toBe(true);

  await page.getByTestId("viewer-shimmer-on").check();
  await settle(page);
  const t0 = (await state(page)).shimmerTimeSec;
  const c0 = await checksum(page);
  await page.waitForTimeout(1500);
  const idle = await state(page);
  expect(idle.shimmerTimeSec, "clock frozen under reduced motion").toBe(t0);
  expect(await checksum(page), "picture frozen under reduced motion").toBe(c0);

  await page.getByTestId("viewer-shimmer-step").click();
  await settle(page);
  const stepped = await state(page);
  expect(stepped.shimmerTimeSec, "step advances the clock").toBeGreaterThan(t0);
  expect(await checksum(page), "step changes the picture").not.toBe(c0);
  expect(stepped.gpuError).toBeNull();
});

test("without reduced motion an enabled shimmer advances on its own", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await open(page);
  expect((await state(page)).reducedMotion).toBe(false);
  await page.getByTestId("viewer-shimmer-on").check();
  const t0 = (await state(page)).shimmerTimeSec;
  await page.waitForFunction((t) => (window as unknown as { __viewer: ViewerState }).__viewer.shimmerTimeSec > t, t0, { timeout: 10_000 });
});

// R11.6: a failure is shown with its code, and small images still render on the CPU.
test("?forceFallback=no-adapter shows the failure message and renders on the CPU", async ({ page }) => {
  await page.goto(`/viewer?sample=${SAMPLE}&size=64&forceFallback=no-adapter`);
  await page.waitForFunction(() => (window as unknown as { __viewer?: { status: string } }).__viewer?.status === "ready", undefined, { timeout: 120_000 });
  await settle(page);

  await expect(page.getByTestId("viewer-failure")).toContainText("no-adapter");
  await expect(page.getByTestId("viewer-status")).toContainText("cpu");
  const s = await state(page);
  expect(s.backend).toBe("cpu");
  expect(s.adapter).toBeNull();
  expect(s.gpuError?.code).toBe("no-adapter");

  const base = await checksum(page);
  await page.getByTestId("control-dream").fill("0.8");
  await settle(page);
  expect(await checksum(page), "the CPU path follows the slider").not.toBe(base);
});

// R14.3: the block inspector reads the block under the pointer, and under the view centre for keyboard users.
test("the inspector names the block under the pointer and under the centre after an arrow key", async ({ page }) => {
  await open(page);
  const canvas = page.getByTestId("viewer-canvas");
  const inspector = page.getByTestId("viewer-inspector");
  await canvas.hover({ position: { x: 20, y: 30 } });
  await expect(inspector).toContainText(/Block \d+: range \d+x\d+ at \(\d+, \d+\)/);
  const hovered = await inspector.innerText();

  await page.getByTestId("viewer-zoom").fill("4");
  await settle(page);
  await canvas.focus();
  await page.keyboard.press("ArrowRight");
  await expect(inspector).toContainText(/Block \d+: range \d+x\d+ at \(\d+, \d+\) on the level 2 canvas/);
  expect(hovered).toMatch(/level 0 canvas/);
});

// ---------------------------------------------------------------------------
// Colour (colour spec task 10.1; R7.1 to R7.7)
//
// PAGE CONTRACT ADDED FOR COLOUR
//   sample=colour/<name>   a file of test-images/colour/ (the colour original of <name>); the page
//                          reads RGBA, takes the colour path unless the image is greyscale (isGreyscale)
//   size                   a colour image needs a multiple of 32 (at least 32); anything else shows
//                          the message of checkColourSize and the page stays in status "error"
//   window.__viewer.colour          true on the colour path
//   window.__viewer.chromaSwitches  record effect id -> boolean (defaults: kaleidoscope true, rest false)
//   data-testid chroma-<effect id>  one checkbox per effect (dream, abstraction, negative, kaleidoscope,
//                          shimmer), inside the fieldset chroma-switches, shown only for colour images
//   viewer-checksum in colour mode hashes the three displayed windows (Y, Cb, Cr)
//   the block inspector says "luma block" in colour mode
// ---------------------------------------------------------------------------

import { PNG } from "pngjs";
import { EFFECT_IDS } from "../core/effects";

const COLOUR_SAMPLE = "colour/dresden-zwinger";

async function openColour(page: Page, size = 128, query = ""): Promise<void> {
  await page.goto(`/viewer?sample=${COLOUR_SAMPLE}&size=${size}${query}`);
  await page.waitForFunction(() => {
    const v = (window as unknown as { __viewer?: { status: string } }).__viewer;
    return v?.status === "ready" || v?.status === "error";
  }, undefined, { timeout: 120_000 });
  // An error page never goes idle; only a running viewer is settled.
  if ((await state(page)).status === "ready") await settle(page);
}

/** Largest |R-G| or |G-B| over the pixels of the shown canvas (read from a screenshot of the canvas). */
async function colourSpread(page: Page): Promise<number> {
  const png = PNG.sync.read(await page.getByTestId("viewer-canvas").screenshot());
  let spread = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    spread = Math.max(spread, Math.abs(png.data[i]! - png.data[i + 1]!), Math.abs(png.data[i + 1]! - png.data[i + 2]!));
  }
  return spread;
}

test("a colour sample is shown in colour on the GPU, and grey samples are not marked colour", async ({ page }) => {
  await openColour(page);
  const s = await state(page);
  expect(s.status, await page.getByTestId("viewer-status").innerText()).toBe("ready");
  expect(s.backend).toBe("gpu");
  expect(s.colour).toBe(true);
  expect(s.gpuError).toBeNull();
  expect(await colourSpread(page), "some pixel must have R, G and B differing by more than 8").toBeGreaterThan(8);

  await page.goto(`/viewer?sample=${SAMPLE}&size=128`);
  await page.waitForFunction(() => (window as unknown as { __viewer?: { status: string } }).__viewer?.status === "ready", undefined, { timeout: 120_000 });
  expect((await state(page)).colour, "a greyscale photo keeps the one-plane path").toBe(false);
});

test("chroma switches are built from the effect list, default to kaleidoscope only, and are keyboard-operable with a focus ring", async ({ page }) => {
  await openColour(page);
  await expect(page.getByTestId("chroma-switches")).toBeVisible();
  await expect(page.locator('[data-testid^="chroma-"]:not([data-testid="chroma-switches"])')).toHaveCount(EFFECT_IDS.length);
  const s0 = await state(page);
  expect(s0.chromaSwitches).toEqual({ dream: false, abstraction: false, negative: false, kaleidoscope: true, shimmer: false });
  for (const id of EFFECT_IDS) {
    const box = page.getByTestId(`chroma-${id}`);
    await expect(box, id).toBeVisible();
    await box.focus();
    const outline = await box.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline, `${id} focus ring`).not.toBe("none");
  }
  const dream = page.getByTestId("chroma-dream");
  await dream.focus();
  await page.keyboard.press("Space");
  expect((await state(page)).chromaSwitches?.dream).toBe(true);
  await page.keyboard.press("Space");
  expect((await state(page)).chromaSwitches?.dream).toBe(false);
});

test("the switches are hidden for a greyscale image", async ({ page }) => {
  await page.goto(`/viewer?sample=${SAMPLE}&size=128`);
  await page.waitForFunction(() => (window as unknown as { __viewer?: { status: string } }).__viewer?.status === "ready", undefined, { timeout: 120_000 });
  await expect(page.getByTestId("chroma-switches")).toBeHidden();
});

// The GPU path warm-starts: every input runs more decode iterations, so the picture moves slightly
// even when nothing visible changed. "Changes nothing" is therefore checked on the CPU path, which
// re-decodes from the photo on every change (equal inputs give equal pixels).
test("in colour the dream slider changes the picture on the GPU, and enabling its chroma switch changes it again", async ({ page }) => {
  await openColour(page);
  const base = await checksum(page);
  await page.getByTestId("control-dream").fill("0.8");
  await settle(page);
  const lumaOnly = await checksum(page);
  expect(lumaOnly, "dream slider changes the colour picture").not.toBe(base);

  await page.getByTestId("chroma-dream").check();
  await settle(page);
  const withChroma = await checksum(page);
  expect(withChroma, "active effect: the switch changes the picture").not.toBe(lumaOnly);
  await page.waitForTimeout(400);
  expect(await checksum(page), "stable after the change").toBe(withChroma);
  expect((await state(page)).gpuError).toBeNull();
});

test("forced CPU fallback shows colour; a chroma switch changes the picture only while its effect is active", async ({ page }) => {
  await openColour(page, 64, "&forceFallback=no-adapter");
  const s = await state(page);
  expect(s.status, await page.getByTestId("viewer-status").innerText()).toBe("ready");
  expect(s.backend).toBe("cpu");
  expect(s.colour).toBe(true);
  expect(await colourSpread(page)).toBeGreaterThan(8);
  const base = await checksum(page);

  // A chroma switch of an INACTIVE effect (dream is 0) changes nothing (R3.3).
  await page.getByTestId("chroma-dream").check();
  await settle(page);
  expect(await checksum(page), "inactive effect: the switch changes nothing").toBe(base);

  await page.getByTestId("control-dream").fill("0.8");
  await settle(page);
  const withChroma = await checksum(page);
  expect(withChroma, "the CPU path follows the slider").not.toBe(base);

  // With dream active, taking it off chroma changes the picture (luma-only dream).
  await page.getByTestId("chroma-dream").uncheck();
  await settle(page);
  expect(await checksum(page), "active effect: the switch changes the picture").not.toBe(withChroma);
});

test("a colour image of a size that is not a multiple of 32 shows the size message and does not start", async ({ page }) => {
  await openColour(page, 40);
  const s = await state(page);
  expect(s.status).toBe("error");
  await expect(page.getByTestId("viewer-status")).toContainText(/multiple of 32/);
});

test("the inspector says it reads a luma block when the image is in colour", async ({ page }) => {
  await openColour(page);
  await page.getByTestId("viewer-canvas").hover({ position: { x: 20, y: 30 } });
  await expect(page.getByTestId("viewer-inspector")).toContainText(/luma block/i);
});
