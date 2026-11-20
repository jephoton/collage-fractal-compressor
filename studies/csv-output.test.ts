import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CSV_COLUMNS,
  studyRowsToCsv,
  writeStudyCsv,
  type StudyRow,
} from "./confidence";

/** A fully-populated StudyRow with known values for round-trip assertions. */
function sampleRow(overrides: Partial<StudyRow> = {}): StudyRow {
  return {
    image: "div2k-0001.png",
    k: 2,
    blockIndex: 0,
    x: 0,
    y: 0,
    collageRms: 3.5,
    localVariance: 12.25,
    trueRms: 7.125,
    bicubicRms: 5,
    startValue: 128,
    iterations: 12,
    ...overrides,
  };
}

describe("CSV column order (R2.4)", () => {
  it("is the fixed, stable StudyRow order and includes every R2.1 column", () => {
    expect([...CSV_COLUMNS]).toEqual([
      "image",
      "k",
      "blockIndex",
      "x",
      "y",
      "collageRms",
      "localVariance",
      "trueRms",
      "bicubicRms",
      "startValue",
      "iterations",
    ]);
    // R2.1's required columns must all be present.
    for (const required of [
      "image",
      "k",
      "blockIndex",
      "x",
      "y",
      "collageRms",
      "localVariance",
      "trueRms",
      "bicubicRms",
    ]) {
      expect(CSV_COLUMNS).toContain(required);
    }
  });

  it("writes the header line matching the column order (R2.4)", () => {
    const csv = studyRowsToCsv([]);
    expect(csv).toBe(CSV_COLUMNS.join(",") + "\n");
    expect(csv.split("\n")[0]).toBe(
      "image,k,blockIndex,x,y,collageRms,localVariance,trueRms,bicubicRms,startValue,iterations",
    );
  });
});

describe("studyRowsToCsv (R2.1)", () => {
  it("round-trips a known set of rows to the expected CSV shape", () => {
    const rows: StudyRow[] = [
      sampleRow(),
      sampleRow({ k: 4, blockIndex: 1, x: 8, y: 0, collageRms: 1, trueRms: 2, bicubicRms: 3 }),
    ];
    const csv = studyRowsToCsv(rows);
    expect(csv).toBe(
      "image,k,blockIndex,x,y,collageRms,localVariance,trueRms,bicubicRms,startValue,iterations\n" +
        "div2k-0001.png,2,0,0,0,3.5,12.25,7.125,5,128,12\n" +
        "div2k-0001.png,4,1,8,0,1,12.25,2,3,128,12\n",
    );
  });

  it("is deterministic: same rows produce identical bytes (R1.4)", () => {
    const rows = [sampleRow(), sampleRow({ blockIndex: 1 })];
    expect(studyRowsToCsv(rows)).toBe(studyRowsToCsv(rows));
  });

  it("preserves full numeric precision (no truncation, R2.2 context)", () => {
    const row = sampleRow({ trueRms: 1 / 3, collageRms: 0.1 + 0.2 });
    const csv = studyRowsToCsv([row]);
    // Full Number stringification, not a rounded form.
    expect(csv).toContain(String(1 / 3));
    expect(csv).toContain(String(0.1 + 0.2));
  });
});

describe("writeStudyCsv", () => {
  let dir: string | null = null;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it("creates missing parent directories and writes bytes that read back identically", () => {
    dir = mkdtempSync(join(tmpdir(), "collage-csv-"));
    const path = join(dir, "nested", "results", "confidence.csv");
    const rows = [sampleRow(), sampleRow({ blockIndex: 1, trueRms: 9 })];

    const written = writeStudyCsv(rows, path);
    const readBack = readFileSync(path, "utf8");

    expect(readBack).toBe(written);
    expect(readBack).toBe(studyRowsToCsv(rows));
  });

  it("writes a header-only file when there are no rows", () => {
    dir = mkdtempSync(join(tmpdir(), "collage-csv-"));
    const path = join(dir, "confidence.csv");
    writeStudyCsv([], path);
    expect(readFileSync(path, "utf8")).toBe(CSV_COLUMNS.join(",") + "\n");
  });
});
