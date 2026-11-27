// Comment lint for search.wgsl (spec gpu-encoder, task 9; R12.1-R12.7).
//
// CONVENTION (keep this when editing the shader)
//   Each topic below must be explained in a `//` comment. A topic passes when
//   the comment text (all `//` comments joined, case-insensitive) matches EVERY
//   regex listed for it. The regexes are keywords, not sentences, so rewording
//   is fine; deleting a topic fails the test.
//   Every `workgroupBarrier();` call must have, as the nearest non-blank line
//   above it, a `//` comment, and the contiguous comment block it ends must
//   contain "without it" (what goes wrong without the barrier).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const lines = readFileSync(new URL("./search.wgsl", import.meta.url), "utf8").split(/\r?\n/);
const isComment = (l: string) => l.trim().startsWith("//");
const commentText = lines.filter(isComment).join("\n").toLowerCase();

const TOPICS: Record<string, RegExp[]> = {
  "R12.1 workgroup size and why 256": [/256 invocations/, /maxcomputeinvocationsperworkgroup/],
  "R12.1 memory contents, bytes, total vs 16 KB": [
    /bcopies/, /rederr/, /redkey/, /2 048 b/, /4 096 b/, /10 240 b/, /16 384 b/,
  ],
  "R12.3 tree reduction": [/tree reduction/, /halving/, /slot/],
  "R12.3 top-4 merge": [/merge/, /sorted 4-lists?/, /best 4/],
  "R12.3 tie-break": [/ties/, /lower key|lower domain index/],
  "R12.7 finalists re-ranked on host": [/finalists/, /f32/, /cancel/, /f64/, /epsilon/],
  "R12.4 only centred cross-sum in inner loop": [/inner loop/, /sab_c/, /centred/],
  "R12.5 range block stored 8 times": [/stored 8 times/, /isometr/],
  "R12.5 broadcast reads": [/broadcast/],
  "R8 RANGE and WG constants substituted by the host": [/range and wg/, /searchshadersource/, /const range: u32 = 8u/, /const wg: u32 = 256u/],
  "R8 why WG is 128 at size 16": [/range 16/, /128/, /12 288 b/, /exactly 16 384 b/, /no\s+margin/],
  "R8 range list replaces raster index": [/range list/, /vec2<u32>/, /rangelist/],
};

describe("search.wgsl template declarations", () => {
  const src = lines.join("\n");
  it("declares RANGE and WG in the exact line forms the host substitutes", () => {
    expect(src).toMatch(/^const RANGE: u32 = \d+u;$/m);
    expect(src).toMatch(/^const WG: u32 = \d+u;$/m);
  });
  it("sizes workgroup arrays and the reduction from the constants", () => {
    expect(src).toMatch(/@workgroup_size\(WG, 1, 1\)/);
    expect(src).toMatch(/bCopies: array<f32, 8 \* N_PIX>/);
    expect(src).toMatch(/redErr: array<f32, 4 \* WG>/);
    expect(src).toMatch(/for \(var s = WG \/ 2u;/);
  });
});

describe("search.wgsl explanatory comments", () => {
  for (const [topic, patterns] of Object.entries(TOPICS)) {
    it(`explains: ${topic}`, () => {
      for (const p of patterns) expect(commentText, `missing ${p}`).toMatch(p);
    });
  }

  it("has at least one workgroupBarrier() and each is preceded by an explaining comment", () => {
    const idxs = lines.map((l, i) => (/\bworkgroupBarrier\s*\(\s*\)/.test(l) && !isComment(l) ? i : -1)).filter((i) => i >= 0);
    expect(idxs.length).toBeGreaterThanOrEqual(3);
    for (const i of idxs) {
      let j = i - 1;
      while (j >= 0 && lines[j]!.trim() === "") j--;
      expect(j >= 0 && isComment(lines[j]!), `barrier at line ${i + 1} lacks a preceding comment`).toBe(true);
      const block: string[] = [];
      while (j >= 0 && isComment(lines[j]!)) block.unshift(lines[j]!), j--;
      expect(block.join(" ").toLowerCase(), `barrier at line ${i + 1}`).toMatch(/without it/);
    }
  });
});
