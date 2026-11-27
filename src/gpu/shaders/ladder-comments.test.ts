// Comment lint for ladder.wgsl and present.wgsl (effects spec task 10.1; R10.8).
//
// CONVENTION (same as search-comments.test.ts; keep it when editing the shaders)
//   Each topic must be explained in a `//` comment. A topic passes when the comment text
//   (all `//` comments joined, lower-cased) matches EVERY regex listed for it. The regexes
//   are keywords, not sentences, so rewording is fine; deleting a topic fails the test.
//   The ladder pass uses no workgroup memory and no barrier; the test also pins that fact
//   in code, so adding either forces an update of both the shader comments and this file.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function load(name: string): { code: string; comments: string } {
  const lines = readFileSync(new URL(`./${name}`, import.meta.url), "utf8").split(/\r?\n/);
  const isComment = (l: string): boolean => l.trim().startsWith("//");
  return {
    code: lines.filter((l) => !isComment(l)).join("\n"),
    comments: lines.filter(isComment).join("\n").toLowerCase(),
  };
}

const LADDER_TOPICS: Record<string, RegExp[]> = {
  "R10.8 workgroup size 8 x 8 and why": [/workgroup/, /8 x 8|8x8/, /64 invocations/, /return before touching memory|bounds check|fall outside the\s+\/\/?\s*window/],
  "R10.8 no workgroup memory": [/no workgroup memory/, /one invocation per output pixel/],
  "R10.8 no barrier": [/no (workgroup)?\s*barrier|without a barrier|no barrier/, /independent|nothing is shared|does not share/],
  "R10.8 level loop: walk down, fold up": [/level/, /walk(s|ing)? down/, /fold(s|ing)? (back )?up/, /private array/],
  "R10.8 why the clamp is applied per level": [/clamp/, /non-linear|not linear|cannot be (pre-)?composed/],
  "R10.8 coordinate maths: cell map": [/cell map|cellmap/, /4 x 4|4x4/],
  "R10.8 coordinate maths: integer view sampling": [/z64/, /floor/, /integer/],
  "R10.8 coordinate maths: isometry answer key": [/isosourcecoord/, /answer key/],
  "R10.8 coordinate maths: one fine pixel reads one coarse pixel": [/coarse pixel/, /2 x 2|2x2|pixel-repeated/],
  "colour R5.1 chroma shift": [/shift/, /chroma/, /half[- ]size|half as wide|half the/, /luma/, /power of two|one instruction|cheap/],
};

const PRESENT_TOPICS: Record<string, RegExp[]> = {
  "R10.8 no workgroup memory or barrier (render pipeline)": [/no workgroup memory|no compute|render pipeline/, /barrier/],
  "R10.8 fullscreen triangle": [/fullscreen triangle|full-screen triangle/, /vertices|vertex_index/],
  "R10.8 reads the buffer 1:1, no rescale": [/1:1|one to one/, /read-only storage/],
  "R10.8 grey to all channels, clamp": [/grey|gray/, /all three channels/],
  "colour R5.2 BT.601 inverse and clamp": [/bt\.?601/, /inverse/, /clamp/, /full range|full-range/],
  "colour R5.2 why a second entry point": [/fs_colour/, /second (fragment )?entry point|grey pipeline layout/],
  "colour R5.3 no workgroup memory or barrier in the colour entry point": [/fs_colour/, /barrier/],
};

describe("ladder.wgsl", () => {
  const { code, comments } = load("ladder.wgsl");
  for (const [topic, patterns] of Object.entries(LADDER_TOPICS)) {
    it(`explains: ${topic}`, () => {
      for (const p of patterns) expect(comments, `missing ${p}`).toMatch(p);
    });
  }
  it("declares an 8 x 8 compute entry point", () => {
    expect(code).toMatch(/@workgroup_size\(\s*8\s*,\s*8(\s*,\s*1)?\s*\)/);
    expect(code).toMatch(/@compute/);
  });
  it("uses no workgroup memory and no barrier (so the comments above stay true)", () => {
    expect(code).not.toMatch(/var<workgroup>/);
    expect(code).not.toMatch(/workgroupBarrier|storageBarrier|textureBarrier/);
  });
  it("bounds the level loop with a LEVEL_MAX constant of 10", () => {
    expect(code).toMatch(/const\s+LEVEL_MAX\s*:\s*u32\s*=\s*10u/);
  });
});

describe("present.wgsl", () => {
  const { code, comments } = load("present.wgsl");
  for (const [topic, patterns] of Object.entries(PRESENT_TOPICS)) {
    it(`explains: ${topic}`, () => {
      for (const p of patterns) expect(comments, `missing ${p}`).toMatch(p);
    });
  }
  it("has a vertex and a fragment entry point and no compute stage", () => {
    expect(code).toMatch(/@vertex/);
    expect(code).toMatch(/@fragment/);
    expect(code).not.toMatch(/@compute/);
    expect(code).not.toMatch(/var<workgroup>|workgroupBarrier/);
  });
});
