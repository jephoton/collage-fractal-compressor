import { describe, it, expect } from "vitest";
import fc from "fast-check";

// Scaffold smoke test: confirms Vitest and fast-check both run under `pnpm test`
// before any real core code exists. Remove once isometry.test.ts lands (task 3).
describe("scaffold", () => {
  it("runs vitest", () => {
    expect(1 + 1).toBe(2);
  });

  it("runs fast-check properties", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer(), (a, b) => a + b === b + a),
    );
  });
});
