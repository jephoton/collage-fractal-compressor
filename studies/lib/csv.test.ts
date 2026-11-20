import { describe, it, expect } from "vitest";
import { toCsv } from "./csv";

describe("toCsv", () => {
  it("emits the header first and rows in stable column order (R2.4)", () => {
    const header = ["image", "k", "collageRms"];
    const rows = [
      { k: 2, image: "a.png", collageRms: 3.5 },
      { collageRms: 1, image: "b.png", k: 4 },
    ];
    expect(toCsv(header, rows)).toBe("image,k,collageRms\na.png,2,3.5\nb.png,4,1\n");
  });

  it("fills missing keys with empty fields so every line has the same width", () => {
    const header = ["x", "y", "z"];
    expect(toCsv(header, [{ x: 1, z: 3 }])).toBe("x,y,z\n1,,3\n");
  });

  it("escapes commas, quotes and newlines per RFC 4180", () => {
    const header = ["note"];
    const rows = [
      { note: "a,b" },
      { note: 'he said "hi"' },
      { note: "line1\nline2" },
      { note: "plain" },
    ];
    expect(toCsv(header, rows)).toBe('note\n"a,b"\n"he said ""hi"""\n"line1\nline2"\nplain\n');
  });

  it("writes a header-only file when there are no rows", () => {
    expect(toCsv(["a", "b"], [])).toBe("a,b\n");
  });

  it("throws when the header is empty", () => {
    expect(() => toCsv([], [{ a: 1 }])).toThrow(RangeError);
  });
});
