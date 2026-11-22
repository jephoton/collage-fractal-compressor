import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";

const repoRoot = fileURLToPath(new URL(".", import.meta.url));
const appRoot = fileURLToPath(new URL("./src/app", import.meta.url));

// Serve /selftest as selftest.html in dev and preview (design D10).
function selftestRewrite(): Plugin {
  const rewrite = (req: { url?: string | undefined }) => {
    if (req.url !== undefined && /^\/selftest(\?|$)/.test(req.url)) {
      req.url = req.url.replace(/^\/selftest/, "/selftest.html");
    }
  };
  return {
    name: "selftest-rewrite",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        rewrite(req);
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, _res, next) => {
        rewrite(req);
        next();
      });
    },
  };
}

// Vite serves the app in src/app; src/core stays framework-free and is only
// imported by it. Vitest config lives here too so one tool runs the core tests.
export default defineConfig({
  root: "src/app",
  publicDir: "../../public",
  plugins: [selftestRewrite()],
  server: {
    // Root is src/app, but pages import ../gpu/** and ?raw shaders.
    fs: { allow: [repoRoot] },
  },
  build: {
    outDir: "../../dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: `${appRoot}/index.html`,
        selftest: `${appRoot}/selftest.html`,
      },
    },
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
