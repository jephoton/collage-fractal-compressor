// Contract lint for decode.wgsl (spec gpu-decoder, task 3; R7.1, R7.2, R7.4).
//
// decode.wgsl is author-owned. This test checks the host/shader contract of
// design D3 (it never edits the shader):
//   - entry point `decode_step`, `@compute @workgroup_size(8, 8, 1)`,
//     `@builtin(global_invocation_id)`;
//   - bindings 0..5 in group 0 with the D3 address spaces, access modes, types;
//   - the DecodeParams and Transform struct fields.
//
// COMMENT MARKERS (R7.2). Checked ONLY while the entry-point body is empty (the
// stub). Each marker is a case-insensitive keyword that must appear in the
// `//` comments; rewording is fine. Once the author writes a body the marker
// check is skipped, so the author may trim the comment block.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./decode.wgsl", import.meta.url), "utf8");
const lines = source.split(/\r?\n/);
const comments = lines
  .filter((l) => l.trim().startsWith("//"))
  .join("\n")
  .toLowerCase();
const code = lines.filter((l) => !l.trim().startsWith("//")).join("\n");

/** Text between the braces of `decode_step`, without comments. */
function entryBody(): string {
  const start = code.indexOf("fn decode_step");
  const open = code.indexOf("{", code.indexOf(")", start));
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return code.slice(open + 1, i);
  }
  throw new Error("decode_step body not found");
}
const bodyIsEmpty = entryBody().trim() === "";

const ws = (s: string) => s.replace(/\s+/g, " ");

describe("decode.wgsl contract (design D3)", () => {
  it("has the compute entry point with workgroup size 8x8x1 and global_invocation_id", () => {
    expect(ws(code)).toMatch(
      /@compute @workgroup_size\(8, 8, 1\) fn decode_step\(@builtin\(global_invocation_id\) \w+: vec3<u32>\)/,
    );
  });

  const BINDINGS: [number, string][] = [
    [0, "var<uniform> params: DecodeParams"],
    [1, "var<storage, read> rangeMap: array<u32>"],
    [2, "var<storage, read> transforms: array<Transform>"],
    [3, "var<storage, read> so: array<vec2<f32>>"],
    [4, "var<storage, read> prev: array<f32>"],
    [5, "var<storage, read_write> next: array<f32>"],
  ];
  it.each(BINDINGS)("binding %i is declared as `%s` in group 0", (index, decl) => {
    expect(ws(code)).toContain(`@group(0) @binding(${index}) ${decl};`);
  });

  it("declares exactly bindings 0 to 5", () => {
    const found = [...code.matchAll(/@binding\((\d+)\)/g)].map((m) => Number(m[1]));
    expect(found).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("DecodeParams has four u32 words in the D3 order", () => {
    const m = /struct DecodeParams \{([^}]*)\}/.exec(code);
    expect(m).not.toBeNull();
    const fields = [...m![1]!.matchAll(/(\w+)\s*:\s*(\w+)/g)].map((f) => `${f[1]}:${f[2]}`);
    expect(fields).toEqual(["canvasW:u32", "canvasH:u32", "zoom:u32", "transformCount:u32"]);
  });

  it("Transform has six u32 words in the D3 order", () => {
    const m = /struct Transform \{([^}]*)\}/.exec(code);
    expect(m).not.toBeNull();
    const fields = [...m![1]!.matchAll(/(\w+)\s*:\s*(\w+)/g)].map((f) => `${f[1]}:${f[2]}`);
    expect(fields).toEqual(["rx:u32", "ry:u32", "size:u32", "dx:u32", "dy:u32", "iso:u32"]);
  });
});

// R7.2 markers: keyword -> why it must be there.
const MARKERS: [string, RegExp][] = [
  ["every binding named", /rangemap[\s\S]*transforms[\s\S]*prev[\s\S]*next/],
  ["so buffer: s and o", /x = s[\s\S]*y = o/],
  ["byte layouts", /16 bytes[\s\S]*24 bytes[\s\S]*8 bytes/],
  ["one invocation = one output pixel", /one invocation[\s\S]*output pixel/],
  ["units rule and zoom scaling", /original-image units[\s\S]*zoom/],
  ["step: range map lookup", /rangemap/],
  ["step: isometry", /isometry/],
  ["step: 2x2 average", /2x2/],
  ["step: s * v + o", /s \* v \+ o/],
  ["step: clamp to [0, 255]", /clamp to \[0, 255\]/],
  ["step: store in next", /store in next/],
  ["coordinate maths pointers", /sourcecoord[\s\S]*isosourcecoord/],
  ["sentinel -1", /-1/],
  ["L4 concepts", /global_invocation_id/],
  ["L4 concepts: bounds check", /bounds check/],
  ["L4 concepts: storage buffers", /storage buffers/],
  ["L4 concepts: ping-pong", /ping-pong/],
  ["no barriers needed", /no workgroupbarrier\(\) is needed|no barriers/],
  ["how to check progress", /pnpm shaders:check[\s\S]*pnpm test:gpu/],
];

describe.skipIf(!bodyIsEmpty)("decode.wgsl stub comment block (R7.2, only while the body is empty)", () => {
  it.each(MARKERS)("mentions: %s", (_name, re) => {
    expect(comments).toMatch(re);
  });

  it("does not contain a solution (no switch on iso in the comments or code)", () => {
    expect(code).not.toMatch(/switch|select\(/);
  });
});
