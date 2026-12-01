import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";

const repoRoot = fileURLToPath(new URL(".", import.meta.url));
const appRoot = fileURLToPath(new URL("./src/app", import.meta.url));

// Serve /selftest and /explainer as their .html pages in dev and preview (design D10).
function selftestRewrite(): Plugin {
  const rewrite = (req: { url?: string | undefined }) => {
    if (req.url !== undefined && /^\/(selftest|explainer|viewer)(\?|$)/.test(req.url)) {
      req.url = req.url.replace(/^\/(selftest|explainer|viewer)/, "/$1.html");
    } else if (req.url !== undefined && /^\/photo(\?|$)/.test(req.url)) {
      // The product's viewer route (/photo) is a route of index.html (product-ui, 2026-11-27).
      req.url = req.url.replace(/^\/photo/, "/index.html");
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
        explainer: `${appRoot}/explainer.html`,
        viewer: `${appRoot}/viewer.html`,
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
    // Several property tests take 3 to 7 s alone (gpu/layout Property 2, studies/filters
    // tone-curve fit) and exceeded the 5 s default when the 50+ files run in parallel. That is
    // a likely cause of the intermittent full-suite failure logged since adaptive-blocks.
    testTimeout: 30_000,
  },
});
