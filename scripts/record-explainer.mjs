// Render the /explainer animation without a separately running dev server.
//
//   node scripts/record-explainer.mjs --stills <dir>   one PNG per scene (final frame)
//   node scripts/record-explainer.mjs --video <file>   a .webm of the whole animation
//
// Starts Vite in-process on a free local port, drives installed Chrome with
// Playwright, then shuts both down. Fails if the page logs an error.
import { mkdirSync, renameSync, rmSync, mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "vite";
import { chromium } from "@playwright/test";

const args = process.argv.slice(2);
const mode = args[0];
const target = args[1];
if (!target || (mode !== "--stills" && mode !== "--video")) {
  console.error("usage: node scripts/record-explainer.mjs --stills <dir> | --video <file.webm>");
  process.exit(2);
}

const server = await createServer({ configFile: "vite.config.ts", server: { port: 0, host: "127.0.0.1" }, logLevel: "error" });
await server.listen();
const base = server.resolvedUrls.local[0].replace(/\/$/, "");
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
const watch = (page) => {
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
};

try {
  if (mode === "--stills") {
    mkdirSync(target, { recursive: true });
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 900 }, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    watch(page);
    await page.goto(`${base}/explainer`);
    await page.waitForSelector("#loading", { state: "detached", timeout: 120_000 });
    const count = await page.locator("ol.scenes button").count();
    for (let i = 0; i < count; i++) {
      await page.locator("ol.scenes button").nth(i).click();
      await page.waitForTimeout(150);
      await page.locator(".stage").screenshot({ path: join(target, `scene-${String(i + 1).padStart(2, "0")}.png`) });
      const caption = await page.locator("#caption").innerText();
      console.log(`scene ${i + 1}: ${caption.slice(0, 160)}${caption.length > 160 ? "…" : ""}`);
    }
    await ctx.close();
  } else {
    const dir = mkdtempSync(join(tmpdir(), "explainer-video-"));
    const size = { width: 960, height: 640 };
    const ctx = await browser.newContext({ viewport: size, recordVideo: { dir, size } });
    const page = await ctx.newPage();
    watch(page);
    await page.goto(`${base}/explainer?record=1`);
    await page.waitForFunction(() => window.__explainerDone === true, undefined, { timeout: 600_000, polling: 500 });
    await page.waitForTimeout(800);
    const video = page.video();
    await ctx.close();
    mkdirSync(dirname(target), { recursive: true });
    renameSync(await video.path(), target);
    rmSync(dir, { recursive: true, force: true });
    console.log(`video written to ${target}`);
  }
} finally {
  await browser.close();
  await server.close();
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
