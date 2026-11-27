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
      ok: c.waiting ? "WAITING" : c.ok,
      backend: c.backend,
      worst: c.maxRatio,
      blocks: c.blocks,
      absAllowance: c.absAllowanceBlocks,
      differing: c.differingBlocks,
      unresolved: c.unresolvedBlocks,
      unresolvedPct: c.unresolvedBlocks !== null && c.blocks ? +((100 * c.unresolvedBlocks) / c.blocks).toFixed(1) : null,
      gpuMs: c.gpuMs === null ? null : +c.gpuMs.toFixed(1),
      hostMs: c.hostMs === null ? null : +c.hostMs.toFixed(1),
      cpuMs: c.cpuMs === null ? null : +c.cpuMs.toFixed(1),
    })),
  );

  // Finding for A1 (design D11): differing blocks while nothing is unresolved and nothing failed.
  const a1 = cases.filter((c) => c.ok && (c.differingBlocks ?? 0) > 0 && c.unresolvedBlocks === 0);
  if (a1.length > 0) console.log(`A1 finding: differing blocks with zero unresolved in ${a1.map((c) => `${c.name}=${c.differingBlocks}`).join(", ")}`);

  const failed = cases.filter((c) => !c.ok);
  expect(failed, failed.map((c) => `${c.name}: ${c.detail}`).join("\n")).toEqual([]);

  // Quadtree oracle (adaptive-blocks R10): every case ran on the GPU and passed; the
  // existing 42 encoder cases are still present (the `ok` check above covers them).
  const qt = cases.filter((c) => c.name.startsWith("qt-"));
  console.log(`Quadtree cases:\n${qt.map((c) => `${c.name}: ${c.detail}`).join("\n")}`);
  expect(qt.length, "quadtree cases must be present").toBeGreaterThanOrEqual(26);
  for (const c of qt) {
    expect(c.backend, `${c.name} must run on the GPU`).toBe("gpu");
    expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
  }
  expect(cases.filter((c) => !c.name.startsWith("qt-") && c.backend === "gpu" && c.maxRatio !== null).length).toBeGreaterThanOrEqual(42);

  // Overlapped decode oracle (adaptive-blocks R12.9): all four present and passing;
  // cases skipped by device limits are listed (ok, detail starts with SKIPPED).
  const overlap = cases.filter((c) => c.name.startsWith("overlap-"));
  console.log(`Overlap cases:\n${overlap.map((c) => `${c.name}: ${c.detail}`).join("\n")}`);
  expect(overlap.map((c) => c.name).sort()).toEqual(["overlap-so", "overlap-z1", "overlap-z2", "overlap-z4"]);
  const skipped = overlap.filter((c) => c.detail.startsWith("SKIPPED"));
  if (skipped.length > 0) console.log(`Overlap skipped by limits: ${skipped.map((c) => c.name).join(", ")}`);
  for (const c of overlap) expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
  if (env.decodeShader === "implemented") {
    for (const c of overlap.filter((c) => !c.detail.startsWith("SKIPPED"))) {
      expect(c.waiting, `${c.name} must really run`).toBe(false);
      expect(c.maxRatio, `${c.name} must report a difference`).not.toBeNull();
    }
    expect(skipped.every((c) => c.name === "overlap-z4"), "only overlap-z4 may be skipped").toBe(true);
  }

  // Decode cases (gpu-decoder R9): waiting for the author's decode.wgsl body passes,
  // but only while the shader really is unimplemented.
  console.log(`Decode shader: ${env.decodeShader}`);
  expect(env.decodeShader, "env.decodeShader must be published").toBeDefined();
  // Ladder cases wait for ladder.wgsl, not for the author, so they are checked separately below.
  const isLadderCase = (n: string): boolean => n.startsWith("ladder-") || n.startsWith("decode-iso-");
  const waiting = cases.filter((c) => c.waiting && !isLadderCase(c.name));
  if (waiting.length > 0) {
    console.log(`Waiting for author (decode.wgsl): ${waiting.map((c) => c.name).join(", ")}`);
  }
  if (env.decodeShader === "implemented") {
    expect(waiting.map((c) => c.name), "no case may be waiting once the shader is implemented").toEqual([]);
  }

  // Ladder oracle (effects R10.6, R5.7): all cases present and ok. Waiting is allowed only while
  // ladder.wgsl writes nothing (decode-iso cases also while decode.wgsl is waiting); cases skipped by
  // device limits are listed with the limit.
  const ladderNames = [
    "ladder-L0", "ladder-L1", "ladder-L2", "ladder-L3", "ladder-L4",
    "ladder-so-dream", "ladder-iso-e4", "ladder-iso-rot1", "decode-iso-e4", "decode-iso-rot1",
  ];
  const ladder = cases.filter(((c) => isLadderCase(c.name)));
  console.log(`Ladder shader: ${env.ladderShader}\nLadder cases:\n${ladder.map((c) => `${c.name}: ${c.detail}`).join("\n")}`);
  expect(ladder.map((c) => c.name).sort()).toEqual([...ladderNames].sort());
  expect(env.ladderShader, "env.ladderShader must be published").toBeDefined();
  for (const c of ladder) expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
  const ladderSkipped = ladder.filter((c) => c.detail.startsWith("SKIPPED"));
  if (ladderSkipped.length > 0) {
    console.log(`Ladder skipped by limits:\n${ladderSkipped.map((c) => `${c.name}: ${c.detail}`).join("\n")}`);
    for (const c of ladderSkipped) expect(c.detail, `${c.name} must name the limit`).toMatch(/required \d+, actual \d+/);
  }
  const ladderCasesOnly = ladder.filter((c) => c.name.startsWith("ladder-"));
  if (env.ladderShader === "implemented") {
    for (const c of ladderCasesOnly.filter((c) => !c.detail.startsWith("SKIPPED"))) {
      expect(c.waiting, `${c.name} must really run`).toBe(false);
      expect(c.backend, `${c.name} must run on the GPU`).toBe("gpu");
      expect(c.maxRatio, `${c.name} must report a difference`).not.toBeNull();
    }
    if (env.decodeShader === "implemented") {
      for (const c of ladder.filter((c) => c.name.startsWith("decode-iso-") && !c.detail.startsWith("SKIPPED"))) {
        expect(c.waiting, `${c.name} must really run`).toBe(false);
        expect(c.maxRatio).not.toBeNull();
      }
    }
  } else {
    expect(ladderCasesOnly.every((c) => c.waiting), "ladder cases wait while ladder.wgsl writes nothing").toBe(true);
  }

  // Drawer oracle (product-ui R5.2, R5.6): GPU iterates from a pumpkin vs the CPU reference,
  // square and non-square, grey and colour.
  const drawer = cases.filter((c) => c.name.startsWith("drawer-"));
  console.log(`Drawer cases:\n${drawer.map((c) => `${c.name}: ${c.detail}`).join("\n")}`);
  expect(drawer.map((c) => c.name).sort()).toEqual(["drawer-colour-64x64", "drawer-colour-96x64", "drawer-grey-64x64", "drawer-grey-96x64"]);
  for (const c of drawer) expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
  if (env.decodeShader === "implemented") for (const c of drawer) expect(c.waiting, `${c.name} must really run`).toBe(false);

  // Colour oracle (colour spec R5.4, R5.5): all cases present and ok; the live cases wait only while
  // decode.wgsl does; cases skipped by device limits are listed with the limit.
  const colourNames = [
    "colour-ladder-L0", "colour-ladder-L1", "colour-ladder-L2", "colour-ladder-L3", "colour-ladder-L4",
    "colour-present", "colour-live", "colour-live-dream",
  ];
  const colour = cases.filter((c) => c.name.startsWith("colour-"));
  console.log(`Colour cases:\n${colour.map((c) => `${c.name}: ${c.detail}`).join("\n")}`);
  expect(colour.map((c) => c.name).sort()).toEqual([...colourNames].sort());
  for (const c of colour) expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
  const colourSkipped = colour.filter((c) => c.detail.startsWith("SKIPPED"));
  if (colourSkipped.length > 0) {
    console.log(`Colour skipped by limits:\n${colourSkipped.map((c) => `${c.name}: ${c.detail}`).join("\n")}`);
    for (const c of colourSkipped) expect(c.detail, `${c.name} must name the limit`).toMatch(/required \d+, actual \d+|limit/i);
  }
  for (const c of colour.filter((c) => !c.detail.startsWith("SKIPPED"))) {
    const needsDecode = c.name === "colour-live" || c.name === "colour-live-dream";
    if (!needsDecode || env.decodeShader === "implemented") {
      expect(c.waiting, `${c.name} must really run`).toBe(false);
      expect(c.maxRatio, `${c.name} must report a difference`).not.toBeNull();
      expect(c.backend, `${c.name} must run on the GPU`).toBe("gpu");
    }
  }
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
  // R13.4: the adaptive option takes the CPU quadtree path too.
  expect(state!.cases.some((c) => c.name.startsWith("qt-"))).toBe(true);
  for (const c of state!.cases) {
    expect(c.backend).toBe("cpu");
    expect(c.gpuMs).toBeNull();
    expect(c.cpuMs).not.toBeNull();
    expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
  }
});
