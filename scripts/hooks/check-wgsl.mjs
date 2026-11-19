#!/usr/bin/env node
// Validates every WGSL shader with naga (install: `cargo install naga-cli`).
// Used by the Kiro `wgsl-validate` hook and by `pnpm shaders:check`.
// Exit 0 = all valid (or naga not installed: warns), non-zero = errors on stderr.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SHADER_DIR = "src/gpu/shaders";

if (!existsSync(SHADER_DIR)) {
  console.log(`check-wgsl: ${SHADER_DIR} does not exist yet; nothing to check.`);
  process.exit(0);
}

const probe = spawnSync("naga", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
if (probe.status !== 0) {
  console.log("check-wgsl: naga not found on PATH; skipping. Install with `cargo install naga-cli`.");
  process.exit(0);
}

const files = readdirSync(SHADER_DIR).filter((f) => f.endsWith(".wgsl"));
let failed = 0;
for (const file of files) {
  const path = join(SHADER_DIR, file);
  const result = spawnSync("naga", [path], { encoding: "utf8", shell: process.platform === "win32" });
  if (result.status !== 0) {
    failed++;
    process.stderr.write(`\n✗ ${path}\n${result.stderr || result.stdout}\n`);
  } else {
    console.log(`✓ ${path}`);
  }
}

if (failed > 0) {
  process.stderr.write(`\ncheck-wgsl: ${failed} of ${files.length} shader(s) failed validation.\n`);
  process.exit(1);
}
console.log(`check-wgsl: ${files.length} shader(s) valid.`);
