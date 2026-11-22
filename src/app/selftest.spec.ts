import { expect, test } from "@playwright/test";

// Drives /selftest in headed Chrome. If WebGPU is missing the test FAILS with
// the page's reason; a skip would hide a dead oracle.
test("GPU self-test passes every case", async ({ page }) => {
  await page.goto("/selftest");
  await page.waitForFunction(() => window.__selftest?.status === "done", undefined, {
    timeout: 280_000,
  });

  const state = await page.evaluate(() => window.__selftest);
  expect(state).toBeDefined();
  const { env, cases } = state!;

  if (!env.webgpu) {
    const reason = await page.getByTestId("selftest-status").innerText();
    throw new Error(`WebGPU unavailable in the test browser. ${reason}`);
  }

  console.log(`Adapter: ${env.adapter}\nBrowser: ${env.userAgent}`);
  console.table(
    cases.map((c) => ({
      name: c.name,
      ok: c.ok,
      backend: c.backend,
      worst: c.maxRatio,
      blocks: c.blocks,
      absAllowance: c.absAllowanceBlocks,
      unresolved: c.unresolvedBlocks,
      gpuMs: c.gpuMs,
      cpuMs: c.cpuMs,
    })),
  );

  const failed = cases.filter((c) => !c.ok);
  expect(failed, failed.map((c) => `${c.name}: ${c.detail}`).join("\n")).toEqual([]);
});

// R2.5: forcing a fallback exercises the CPU path on a machine with WebGPU.
test("?forceFallback=no-adapter shows the reason and runs on the CPU", async ({ page }) => {
  await page.goto("/selftest?forceFallback=no-adapter");
  await page.waitForFunction(() => window.__selftest?.status === "done", undefined, { timeout: 60_000 });

  await expect(page.getByTestId("selftest-status")).toContainText("no-adapter");
  await expect(page.getByTestId("selftest-backend")).toContainText("Backend: cpu");
  await expect(page.getByTestId("selftest-backend")).toContainText("no-adapter");

  const state = await page.evaluate(() => window.__selftest);
  expect(state!.env.forcedFallback).toBe("no-adapter");
  expect(state!.cases.length).toBeGreaterThan(0);
  for (const c of state!.cases) {
    expect(c.backend).toBe("cpu");
    expect(c.gpuMs).toBeNull();
    expect(c.cpuMs).not.toBeNull();
    expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
  }
});
