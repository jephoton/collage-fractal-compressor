#!/usr/bin/env node
// Validates every WGSL shader with naga (install: `cargo install naga-cli`).
// Used by the Kiro `wgsl-validate` hook and by `pnpm shaders:check`.
// Exit 0 = all valid (or naga not installed: warns), non-zero = errors on stderr.
//
// search.wgsl and stats.wgsl are templates: the host substitutes the two lines
// `const RANGE: u32 = Nu;` and `const WG: u32 = Nu;` (searchShaderSource in
// src/gpu/qtlayout.ts). They are validated at each block size the encoder uses
// (4, 8, 16) with the matching workgroup size, through a temporary file.
// Every other shader is validated as is.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SHADER_DIR = "src/gpu/shaders";
const TEMPLATES = new Set(["search.wgsl", "stats.wgsl"]);
// Block size -> workgroup size (workgroupSizeFor in qtlayout.ts): 128 at 16 keeps
// workgroup memory under the 16 KB default limit with margin.
const SIZES = [
  { size: 4, wg: 256 },
  { size: 8, wg: 256 },
  { size: 16, wg: 128 },
];

if (!existsSync(SHADER_DIR)) {
  console.log(`check-wgsl: ${SHADER_DIR} does not exist yet; nothing to check.`);
  process.exit(0);
}

const shell = process.platform === "win32";
const probe = spawnSync("naga", ["--version"], { encoding: "utf8", shell });
if (probe.status !== 0) {
  console.log("check-wgsl: naga not found on PATH; skipping. Install with `cargo install naga-cli`.");
  process.exit(0);
}

const files = readdirSync(SHADER_DIR).filter((f) => f.endsWith(".wgsl"));
let total = 0;
let failed = 0;

function report(label, result) {
  total++;
  if (result.status !== 0) {
    failed++;
    process.stderr.write(`\n✗ ${label}\n${result.stderr || result.stdout}\n`);
  } else {
    console.log(`✓ ${label}`);
  }
}

let tmp;
try {
  for (const file of files) {
    const path = join(SHADER_DIR, file);
    if (!TEMPLATES.has(file)) {
      report(path, spawnSync("naga", [path], { encoding: "utf8", shell }));
      continue;
    }
    const source = readFileSync(path, "utf8");
    const rangeDecl = /^const RANGE\s*:\s*u32\s*=\s*\d+u\s*;/m;
    const wgDecl = /^const WG\s*:\s*u32\s*=\s*\d+u\s*;/m;
    if (!rangeDecl.test(source) || !wgDecl.test(source)) {
      report(`${path} (template declarations)`, {
        status: 1,
        stderr: "missing `const RANGE: u32 = Nu;` or `const WG: u32 = Nu;` at the start of a line",
      });
      continue;
    }
    tmp ??= mkdtempSync(join(tmpdir(), "check-wgsl-"));
    for (const { size, wg } of SIZES) {
      const text = source
        .replace(rangeDecl, `const RANGE: u32 = ${size}u;`)
        .replace(wgDecl, `const WG: u32 = ${wg}u;`);
      const tmpPath = join(tmp, `${file.replace(".wgsl", "")}-${size}.wgsl`);
      writeFileSync(tmpPath, text);
      report(`${path} [RANGE ${size}, WG ${wg}]`, spawnSync("naga", [tmpPath], { encoding: "utf8", shell }));
      rmSync(tmpPath, { force: true });
    }
  }
} finally {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}

if (failed > 0) {
  process.stderr.write(`\ncheck-wgsl: ${failed} of ${total} check(s) failed validation.\n`);
  process.exit(1);
}
console.log(`check-wgsl: ${total} check(s) valid (${files.length} shader files).`);
