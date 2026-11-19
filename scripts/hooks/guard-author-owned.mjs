#!/usr/bin/env node
// Kiro PreToolUse hook: blocks agent writes to author-owned files once they exist.
//
// Kiro passes session context as JSON on stdin. The exact field names for the
// tool input aren't documented, so this script searches every string in the
// payload for an author-owned path. A non-zero exit blocks the tool call and
// sends stderr to the agent.
//
// Escape hatch: create the file `.kiro/allow-author-edits` (empty) to let the
// agent edit these files temporarily, e.g. when the author asks for help.
// Delete it afterwards.

import { existsSync, readFileSync } from "node:fs";

const AUTHOR_OWNED = ["src/core/decoder.ts", "src/gpu/shaders/decode.wgsl"];
const OVERRIDE_FILE = ".kiro/allow-author-edits";

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function collectStrings(value, out) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => collectStrings(v, out));
  return out;
}

const raw = readStdin();
let strings;
try {
  strings = collectStrings(JSON.parse(raw), []);
} catch {
  // Not valid JSON: fall back to path-like tokens.
  strings = raw.split(/["'\s,{}[\]]+/);
}
const haystack = strings.map((s) => s.replaceAll("\\", "/"));

// Match only strings that ARE a path to the file (relative or absolute), not
// file contents that merely mention it (e.g. docs edits).
const hits = AUTHOR_OWNED.filter((path) => haystack.some((s) => s.trim() === path || s.trim().endsWith("/" + path)));

// Allow the one-time creation of the stub; block edits to an existing file.
const blocked = hits.filter((path) => existsSync(path));

if (blocked.length > 0 && !existsSync(OVERRIDE_FILE)) {
  process.stderr.write(
    `BLOCKED: ${blocked.join(", ")} is author-owned (see .kiro/steering/collaboration.md). ` +
      "Do not edit it or work around this block. Report the task as 'waiting for author' and continue with other tasks.\n",
  );
  process.exit(2);
}
process.exit(0);
