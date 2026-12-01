import { expect, test, type Page } from "@playwright/test";
import { PNG } from "pngjs";
import path from "node:path";

/*
 * The product page at / (product-ui tasks 7.1, 8.1; R1 to R6, R9.1, R9.2).
 *
 * PAGE CONTRACT
 *   Query: ?forceFallback=<FallbackCode> forces the CPU path; ?forceLoss=1 destroys the GPU device
 *   after the first live frame (dev hook for R6.3).
 *   window.__product: { state: "empty" | "loading" | "live" | "error"; backend: "gpu" | "cpu" | null;
 *     jobId: number; idle: boolean; width: number; height: number; checksum(): Promise<string>;
 *     frameTimes(): number[]; encodeMs: number | null; gpuEncoding(): number (GPU encodes still running) }
 *   Test ids:
 *     status (aria-live), notice (fallback notice, when shown)
 *     empty state: drop-zone (focusable, opens the picker), file-input, sample-0..sample-3
 *     loading: loading-stage, loading-elapsed, cancel
 *     live: live-canvas, dream, zoom, zoom-text, negative, kaleido, kaleido-amount,
 *       shimmer-amount, animate-dream, animate-negative, animate-kaleidoscope, animate-shimmer,
 *       anim-speed, reset, download, honesty, encode-info
 *     error: error-message, error-next, error-details, dismiss
 *     How it works plates (empty-state homepage): m-cells (256 .mcell buttons), m-block-label,
 *       m-rule, m-steps, iter, iter-canvas, iter-text, play, m-bent, m-dream, m-negative,
 *       m-kaleido, m-open
 */

interface ProductState {
  state: "empty" | "loading" | "live" | "error";
  backend: "gpu" | "cpu" | null;
  jobId: number;
  idle: boolean;
  width: number;
  height: number;
}

const read = (page: Page): Promise<ProductState> =>
  page.evaluate(() => {
    const { checksum: _c, ...rest } = (window as unknown as { __product: ProductState & { checksum: unknown } }).__product;
    return rest as ProductState;
  });

const checksum = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as { __product: { checksum(): Promise<string> } }).__product.checksum());

async function waitFor(page: Page, state: ProductState["state"], timeout = 120_000): Promise<void> {
  await page.waitForFunction((s) => (window as unknown as { __product?: ProductState }).__product?.state === s, state, { timeout });
}

async function settle(page: Page): Promise<void> {
  await page.waitForFunction(() => (window as unknown as { __product?: ProductState }).__product?.idle === true, undefined, { timeout: 30_000 });
}

async function startSample(page: Page, query = ""): Promise<void> {
  await page.goto(`/${query}`);
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("sample-0").click();
  await waitFor(page, "live");
  await settle(page);
}

/** Drop a file built in the page (PNG of a canvas w x h, or text) onto the drop zone. */
async function dropFile(page: Page, kind: "png" | "text", w = 384, h = 256): Promise<void> {
  await page.evaluate(
    async ([kind, w, h]) => {
      let file: File;
      if (kind === "png") {
        const c = document.createElement("canvas");
        c.width = w as number;
        c.height = h as number;
        const g = c.getContext("2d")!;
        const grad = g.createLinearGradient(0, 0, w as number, h as number);
        grad.addColorStop(0, "#c03");
        grad.addColorStop(1, "#06c");
        g.fillStyle = grad;
        g.fillRect(0, 0, w as number, h as number);
        for (let i = 0; i < 40; i++) {
          g.fillStyle = `hsl(${i * 37}, 70%, 50%)`;
          g.fillRect((i * 53) % (w as number), (i * 31) % (h as number), 24, 18);
        }
        const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/png"));
        file = new File([blob], "dropped.png", { type: "image/png" });
      } else {
        file = new File(["hello"], "notes.txt", { type: "text/plain" });
      }
      const dt = new DataTransfer();
      dt.items.add(file);
      const zone = document.querySelector('[data-testid="drop-zone"]')!;
      zone.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
      zone.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    },
    [kind, w, h] as const,
  );
}

test("the full flow on a sample: empty -> loading -> live, dream and zoom change the picture, no GPU error", async ({ page }) => {
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await expect(page.getByTestId("drop-zone")).toBeVisible();
  await expect(page.locator('[data-testid^="sample-"]')).toHaveCount(4);
  await page.getByTestId("sample-0").click();
  await waitFor(page, "live");
  await settle(page);
  const s = await read(page);
  expect(s.backend, await page.getByTestId("status").innerText()).toBe("gpu");
  await expect(page.getByTestId("encode-info")).toContainText(/Encoded in \d+\.\d\d s on your GPU/);
  await expect(page.getByTestId("honesty")).toContainText(/less accurate than plain bicubic/);

  const base = await checksum(page);
  await page.getByTestId("dream").fill("0.8");
  await settle(page);
  const dreamed = await checksum(page);
  expect(dreamed).not.toBe(base);

  // The zoom slider is logarithmic: its value is log2(zoom), 0 to 5 (1x to 32x, PRODUCT_ZOOM_MAX).
  await page.getByTestId("zoom").fill("3");
  await settle(page);
  await expect(page.getByTestId("zoom-text")).toContainText("8×");
  expect(await checksum(page)).not.toBe(dreamed);
  await expect(page.getByTestId("notice")).toBeHidden();
});

test("abstraction is not offered: the dream slider runs from 0 to 1", async ({ page }) => {
  await startSample(page);
  await expect(page.getByTestId("dream")).toHaveAttribute("min", "0");
  await expect(page.getByTestId("dream")).toHaveAttribute("max", "1");
  await expect(page.getByText(/abstract/i)).toHaveCount(0);
});

test("dropping a non-square PNG encodes and shows it at a size of multiples of 32", async ({ page }) => {
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await dropFile(page, "png", 384, 256);
  await waitFor(page, "live");
  const s = await read(page);
  expect([s.width, s.height]).toEqual([384, 256]);
  await settle(page);
  expect((await checksum(page)).length).toBeGreaterThan(0);
});

test("pasting an image starts it", async ({ page }) => {
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const g = c.getContext("2d")!;
    g.fillStyle = "#3a7";
    g.fillRect(0, 0, 128, 128);
    g.fillStyle = "#a37";
    g.fillRect(20, 30, 60, 50);
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/png"));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], "pasted.png", { type: "image/png" }));
    document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
  });
  await waitFor(page, "live");
});

test("a file that is not an image shows an error that names the type and says what works", async ({ page }) => {
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await dropFile(page, "text");
  await waitFor(page, "error", 10_000);
  await expect(page.getByTestId("error-message")).toContainText(/text\/plain|notes\.txt/);
  await expect(page.getByTestId("error-next")).toContainText(/JPEG|PNG|WebP/);
  await page.getByTestId("dismiss").click();
  await waitFor(page, "empty", 10_000);
});

test("Cancel during loading returns to the empty state, and a late result does not replace it", async ({ page }) => {
  await page.goto("/?forceFallback=no-adapter"); // the CPU worker is slow enough to cancel
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("sample-1").click();
  await waitFor(page, "loading", 10_000);
  await expect(page.getByTestId("loading-stage")).toContainText(/CPU/);
  await expect(page.getByTestId("loading-elapsed")).toBeVisible();
  await page.getByTestId("cancel").click();
  await waitFor(page, "empty", 10_000);
  await page.waitForTimeout(1500);
  expect((await read(page)).state).toBe("empty");
});

test("Cancel during a GPU encode stops the encode, and the next photo encodes on its own", async ({ page }) => {
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("sample-1").click(); // the slowest sample (6 to 8 s at 512)
  await waitFor(page, "loading", 10_000);
  type Busy = { __product?: { gpuEncoding(): number } };
  await page.waitForFunction(() => (window as unknown as Busy).__product?.gpuEncoding() === 1, undefined, { timeout: 15_000 });
  await page.waitForTimeout(1500); // into the encode
  await page.getByTestId("cancel").click();
  await waitFor(page, "empty", 10_000);
  // The abandoned encode stops at its next host turn or GPU pass, well before it would have finished.
  await page.waitForFunction(() => (window as unknown as Busy).__product?.gpuEncoding() === 0, undefined, { timeout: 3_000 });
  await page.getByTestId("sample-3").click();
  await waitFor(page, "live", 60_000);
  const s = await read(page);
  expect(s.backend).toBe("gpu");
  expect(await page.evaluate(() => (window as unknown as Busy).__product!.gpuEncoding())).toBe(0);
});

test("the forced CPU path shows the notice and still runs the live view", async ({ page }) => {
  await startSample(page, "?forceFallback=no-adapter");
  const s = await read(page);
  expect(s.backend).toBe("cpu");
  expect(Math.max(s.width, s.height)).toBeLessThanOrEqual(128);
  await expect(page.getByTestId("notice")).toContainText(/CPU/);
  await expect(page.getByTestId("notice")).toContainText(/smaller/);
  const base = await checksum(page);
  await page.getByTestId("dream").fill("0.8");
  await settle(page);
  expect(await checksum(page)).not.toBe(base);
});

test("a GPU loss during the live view restarts the photo on the CPU with a notice", async ({ page }) => {
  await page.goto("/?forceLoss=1");
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("sample-0").click();
  await page.waitForFunction(() => (window as unknown as { __product?: ProductState }).__product?.backend === "cpu", undefined, { timeout: 120_000 });
  await waitFor(page, "live");
  await expect(page.getByTestId("notice")).toContainText(/GPU/);
});

// Device loss at other moments (probe of 2026-11-27). The test keeps every GPUDevice the page asks
// for, so it can destroy it at a chosen moment, as a driver reset would.
async function captureDevices(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __devices: GPUDevice[] };
    w.__devices = [];
    const orig = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, ...a: Parameters<GPUAdapter["requestDevice"]>) {
      const d = await orig.apply(this, a);
      w.__devices.push(d);
      return d;
    };
  });
}
const loseGpu = (page: Page): Promise<void> =>
  page.evaluate(() => {
    for (const d of (window as unknown as { __devices: GPUDevice[] }).__devices) d.destroy();
  });
const backendIs = (page: Page, b: "gpu" | "cpu"): Promise<unknown> =>
  page.waitForFunction((b) => {
    const p = (window as unknown as { __product?: ProductState }).__product;
    return p?.state === "live" && p.backend === b;
  }, b, { timeout: 120_000 });

test("a GPU loss during the encode falls back with the device-lost notice, and the next photo goes straight to the CPU", async ({ page }) => {
  await captureDevices(page);
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("sample-1").click();
  await waitFor(page, "loading", 10_000);
  await page.waitForTimeout(1500);
  await loseGpu(page);
  await backendIs(page, "cpu");
  await expect(page.getByTestId("notice")).toContainText(/stopped responding/);
  await expect(page.getByTestId("notice")).not.toContainText(/mapAsync/);
  const announced: string[] = [];
  await page.exposeFunction("__announced", (s: string) => announced.push(s));
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="status"]')!;
    new MutationObserver(() => (window as unknown as { __announced(s: string): void }).__announced(el.textContent ?? "")).observe(el, { childList: true, characterData: true, subtree: true });
  });
  const jobBefore = (await read(page)).jobId;
  await page.getByTestId("file-input").setInputFiles(path.resolve("test-images/migrant-mother.png"));
  await page.waitForFunction((j) => {
    const p = (window as unknown as { __product?: ProductState }).__product;
    return p?.state === "live" && p.jobId > j;
  }, jobBefore, { timeout: 120_000 });
  expect((await read(page)).backend).toBe("cpu");
  expect(announced.some((s) => /on your GPU/.test(s))).toBe(false);
});

test("a GPU loss while the live view is idle switches to the CPU without any input", async ({ page }) => {
  await captureDevices(page);
  await startSample(page);
  await settle(page);
  await loseGpu(page);
  await backendIs(page, "cpu");
  await expect(page.getByTestId("notice")).toContainText(/stopped responding/);
});

// Low review items (task 12), fixed 2026-11-27.

test("a file that is not an image dropped on a live photo keeps the photo and shows a dismissible alert", async ({ page }) => {
  await startSample(page);
  const before = await read(page);
  const sum = await checksum(page);
  await dropFile(page, "text");
  await expect(page.getByTestId("rejected")).toBeVisible();
  await expect(page.getByTestId("rejected-message")).toContainText(/notes\.txt|text\/plain/);
  await expect(page.getByTestId("rejected-next")).toContainText(/JPEG|PNG|WebP/);
  const after = await read(page);
  expect(after).toMatchObject({ state: "live", jobId: before.jobId, backend: before.backend });
  expect(await checksum(page)).toBe(sum);
  await page.getByTestId("rejected-dismiss").click();
  await expect(page.getByTestId("rejected")).toBeHidden();
  expect((await read(page)).state).toBe("live");
});

test("a file that is not an image dropped during an encode does not cancel it", async ({ page }) => {
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("sample-1").click();
  await waitFor(page, "loading", 10_000);
  const job = (await read(page)).jobId;
  await dropFile(page, "text");
  await expect(page.getByTestId("rejected")).toBeVisible();
  await waitFor(page, "live");
  expect((await read(page)).jobId).toBe(job);
  await expect(page.getByTestId("rejected")).toBeHidden(); // the alert belongs to the loading state
});

test("the empty state shows at once while the GPU is still being requested, and a photo chosen then still encodes", async ({ page }) => {
  await page.addInitScript(() => {
    const orig = GPU.prototype.requestAdapter;
    GPU.prototype.requestAdapter = async function (this: GPU, ...a: Parameters<GPU["requestAdapter"]>) {
      await new Promise((r) => setTimeout(r, 3000)); // a slow adapter request
      return orig.apply(this, a);
    };
  });
  const t0 = Date.now();
  await page.goto("/");
  await waitFor(page, "empty", 2_500);
  await expect(page.getByTestId("sample-0")).toBeVisible();
  expect(Date.now() - t0).toBeLessThan(2_500);
  await page.getByTestId("sample-3").click();
  await waitFor(page, "loading", 2_000);
  await backendIs(page, "gpu");
});

test("the loading counter keeps counting when a GPU encode falls back to the CPU", async ({ page }) => {
  await captureDevices(page);
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("sample-1").click();
  await waitFor(page, "loading", 10_000);
  await page.waitForTimeout(1600);
  const atLoss = Number(await page.getByTestId("loading-elapsed").textContent());
  expect(atLoss).toBeGreaterThanOrEqual(1);
  await loseGpu(page);
  await page.waitForFunction(() => (window as unknown as { __product?: ProductState }).__product?.backend === "cpu", undefined, { timeout: 30_000 });
  const afterFallback = Number(await page.getByTestId("loading-elapsed").textContent());
  expect(afterFallback).toBeGreaterThanOrEqual(atLoss);
});

// Option A (2026-11-27): an animated effect shows its live value next to the peak the user set.
test("an animated slider shows its live value and a marker; an Animate switch with nothing to move shows none", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await startSample(page);
  const dream = page.locator('.control[data-anim="dream"]');
  await page.getByTestId("dream").fill("0.8");
  await page.getByTestId("anim-speed").fill("0.5");
  await page.getByTestId("animate-dream").check();
  await expect(dream).toHaveAttribute("data-animating", "");
  await expect(page.locator("#dream-out")).toContainText(/now 0\.\d\d of 0\.80/);
  const a = await page.locator("#dream-out .now").textContent();
  await page.waitForTimeout(700);
  const b = await page.locator("#dream-out .now").textContent();
  expect(a).not.toBe(b); // the value moves while the thumb stays at the peak
  await expect(page.getByTestId("dream")).toHaveValue("0.8");
  // Negative at 0 cannot move, so its switch shows no marker.
  await page.getByTestId("animate-negative").check();
  await expect(page.locator('.control[data-anim="negative"]')).not.toHaveAttribute("data-animating", "");
  await expect(page.locator("#negative-out")).toHaveText("0.00");
  await page.getByTestId("animate-dream").uncheck();
  await expect(dream).not.toHaveAttribute("data-animating", "");
  await expect(page.locator("#dream-out")).toHaveText("0.80");
});

// Zoom option B (author, 2026-11-27): the product stops at 32×, where the invented detail has faded.
test("the zoom stops at 32× from the slider and from the keyboard", async ({ page }) => {
  await startSample(page);
  await expect(page.getByTestId("zoom")).toHaveAttribute("max", "5");
  await page.getByTestId("live-canvas").focus();
  for (let i = 0; i < 8; i++) await page.keyboard.press("+");
  await expect(page.getByTestId("zoom-text")).toContainText("32×");
  await expect(page.getByTestId("zoom")).toHaveValue("5");
});

test("Download saves a PNG of the canvas size", async ({ page }) => {
  await startSample(page);
  const s = await read(page);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("download").click()]);
  expect(download.suggestedFilename()).toMatch(/\.png$/);
  const path = await download.path();
  const { readFileSync } = await import("node:fs");
  const png = PNG.sync.read(readFileSync(path));
  expect([png.width, png.height]).toEqual([s.width, s.height]);
});

test("an animated effect changes the picture with no input, and Reset stops it", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await startSample(page);
  await page.getByTestId("dream").fill("0.9");
  await page.getByTestId("anim-speed").fill("0.5");
  await page.getByTestId("animate-dream").check();
  await page.waitForTimeout(400);
  const a = await checksum(page);
  await page.waitForTimeout(700);
  const b = await checksum(page);
  expect(b, "the picture moves by itself").not.toBe(a);
  await page.getByTestId("reset").click();
  await settle(page);
  await expect(page.getByTestId("animate-dream")).not.toBeChecked();
  await expect(page.getByTestId("dream")).toHaveValue("0");
});

test("under reduced motion an animated effect does not move by itself", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await startSample(page);
  await page.getByTestId("dream").fill("0.9");
  await page.getByTestId("animate-dream").check();
  await settle(page);
  const a = await checksum(page);
  await page.waitForTimeout(800);
  expect(await checksum(page)).toBe(a);
});

test("kaleidoscope: choosing a symmetry and raising its amount change the picture", async ({ page }) => {
  await startSample(page);
  const base = await checksum(page);
  await page.getByTestId("kaleido").selectOption({ index: 1 });
  await page.getByTestId("kaleido-amount").fill("0.3");
  await settle(page);
  const some = await checksum(page);
  expect(some).not.toBe(base);
  await page.getByTestId("kaleido-amount").fill("1");
  await settle(page);
  expect(await checksum(page)).not.toBe(some);
});

// ---------------------------------------------------------------------------
// How it works: the four plates on the homepage (author, 2026-11-27; they replace the drawer).
// Worked on the CPU by the real codec, so they run the same with or without WebGPU.
// ---------------------------------------------------------------------------

const canvasPixels = (page: Page, testId: string): Promise<string> =>
  page.getByTestId(testId).evaluate((c: HTMLCanvasElement) => c.toDataURL());

async function openPlates(page: Page, query = ""): Promise<void> {
  await page.goto(`/${query}`);
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("m-cells").scrollIntoViewIfNeeded();
  await expect(page.locator("#method-plates")).toBeVisible({ timeout: 60_000 });
}

test("How it works plate I: a click or an arrow key chooses a block, and hovering does not", async ({ page }) => {
  await openPlates(page);
  const label = page.getByTestId("m-block-label");
  const cells = page.locator("#m-cells .mcell");
  await expect(cells).toHaveCount(256); // 16 x 16 blocks of 4 x 4 pixels
  await cells.nth(0).click();
  await expect(label).toContainText("column 1, row 1");
  const rule = await page.getByTestId("m-rule").innerText();
  await cells.nth(16 * 8 + 8).hover(); // the middle of the grid
  await page.waitForTimeout(300);
  await expect(label).toContainText("column 1, row 1");
  await cells.nth(0).focus();
  await page.keyboard.press("ArrowRight");
  await expect(label).toContainText("column 2, row 1");
  await page.keyboard.press("ArrowDown");
  await expect(label).toContainText("column 2, row 2");
  await cells.nth(16 * 8 + 8).click();
  await expect(label).toContainText("column 9, row 9");
  expect(await page.getByTestId("m-rule").innerText()).not.toBe(rule);
});

test("How it works plate III: scrubbing the rounds rebuilds the piece from the pumpkin", async ({ page }) => {
  await openPlates(page);
  await expect(page.getByTestId("iter-text")).toContainText(/pumpkin/i);
  const start = await canvasPixels(page, "iter-canvas");
  await page.getByTestId("iter").fill("12");
  await expect(page.getByTestId("iter-text")).toContainText("12");
  expect(await canvasPixels(page, "iter-canvas")).not.toBe(start);
});

test("How it works plate IV: the dream slider changes the rebuilt piece", async ({ page }) => {
  await openPlates(page);
  const start = await canvasPixels(page, "m-bent");
  await page.getByTestId("m-dream").fill("1");
  await expect(page.getByTestId("m-bent")).toHaveAttribute("aria-label", /bent rules/);
  expect(await canvasPixels(page, "m-bent")).not.toBe(start);
});

test("How it works also prepares on the CPU path, and under reduced motion nothing plays by itself", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openPlates(page, "?forceFallback=no-adapter");
  await page.waitForTimeout(800);
  await expect(page.getByTestId("iter")).toHaveValue("0");
});

// ---------------------------------------------------------------------------
// Accessibility (task 9.1; R7.1 to R7.7)
// ---------------------------------------------------------------------------

import AxeBuilder from "@axe-core/playwright";

async function axeSerious(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).slice(0, 3).join("; ")})`);
}

test("axe finds no serious or critical violations in the empty state with the plates, and in the live state", async ({ page }) => {
  await openPlates(page);
  // Plate II reveals its five steps one after another with a fade; axe must see the finished state.
  await expect(page.locator("#m-steps li.on")).toHaveCount(5);
  await page.waitForTimeout(700);
  expect(await axeSerious(page), "empty state with the How it works plates").toEqual([]);
  await page.getByTestId("sample-0").click();
  await waitFor(page, "live");
  await settle(page);
  expect(await axeSerious(page), "live state").toEqual([]);
});

test("keyboard alone: a sample starts with Enter, every live control is reachable with a visible focus ring, sliders have value text", async ({ page }) => {
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  // Tab to the first sample and press Enter.
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid === "sample-0")) break;
  }
  expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid)).toBe("sample-0");
  await page.keyboard.press("Enter");
  await waitFor(page, "live");
  await settle(page);

  const wanted = new Set(["live-canvas", "dream", "animate-dream", "zoom", "negative", "animate-negative", "kaleido", "kaleido-amount", "animate-kaleidoscope", "shimmer-amount", "animate-shimmer", "anim-speed", "reset", "download"]);
  const seen = new Set<string>();
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  for (let i = 0; i < 60 && seen.size < wanted.size; i++) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { id: el.dataset.testid ?? "", style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
    });
    if (info && wanted.has(info.id)) {
      seen.add(info.id);
      expect(info.style, `${info.id} focus ring`).not.toBe("none");
      expect(info.width, `${info.id} focus ring width`).toBeGreaterThanOrEqual(2);
    }
  }
  expect([...wanted].filter((id) => !seen.has(id))).toEqual([]);

  // Arrow keys move the dream slider and update its value text.
  await page.getByTestId("dream").focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("dream")).toHaveAttribute("aria-valuetext", /Dream 0\.\d\d/);
  // + on the focused canvas zooms in.
  await page.getByTestId("live-canvas").focus();
  await page.keyboard.press("+");
  await expect(page.getByTestId("zoom-text")).toContainText("2×");
});

test("at 360 px wide the page has no horizontal scroll in the empty and live states", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await page.getByTestId("sample-0").click();
  await waitFor(page, "live");
  expect(await overflow()).toBeLessThanOrEqual(0);
});

test("status changes are announced in the live region", async ({ page }) => {
  await page.goto("/");
  await waitFor(page, "empty", 30_000);
  await page.getByTestId("sample-0").click();
  await waitFor(page, "live");
  await expect(page.getByTestId("status")).toHaveAttribute("aria-live", "polite");
  await expect(page.getByTestId("status")).toContainText(/Encoded in/);
});
