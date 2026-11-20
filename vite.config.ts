import { defineConfig } from "vitest/config";

// Vite serves the app in src/app; src/core stays framework-free and is only
// imported by it. Vitest config lives here too so one tool runs the core tests.
export default defineConfig({
  root: "src/app",
  publicDir: "../../public",
  build: {
    outDir: "../../dist",
    emptyOutDir: true,
  },
  test: {
    globals: true,
    environment: "node",
    // src/core tests plus the studies/ Node helpers (confidence-study spec).
    include: ["src/**/*.test.ts", "studies/**/*.test.ts"],
    // src/core is pure and deterministic; run it in Node, no browser needed.
    root: ".",
  },
});
