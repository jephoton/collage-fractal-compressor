import { defineConfig } from "@playwright/test";

// Runs the /selftest GPU oracle in the installed Chrome, headed (brief §12:
// headless WebGPU on Windows is flaky).
export default defineConfig({
  testDir: "src/app",
  testMatch: "**/*.spec.ts",
  timeout: 300_000,
  reporter: "list",
  use: {
    baseURL: "http://localhost:5173",
    channel: "chrome",
    headless: false,
    launchOptions: {
      args: ["--enable-unsafe-webgpu", "--enable-features=WebGPU"],
    },
  },
  webServer: {
    command: "pnpm dev --port 5173 --strictPort",
    url: "http://localhost:5173/selftest",
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
