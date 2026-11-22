// /selftest skeleton: detects WebGPU and publishes window.__selftest.
// Oracle cases are added by later tasks of the gpu-encoder spec.

import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { requiredLimits } from "../gpu/buffers";
import { requestGpuDevice, type LimitSummary } from "../gpu/device";

export interface CaseResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SelftestEnv {
  userAgent: string;
  webgpu: boolean;
  adapter?: string;
  failure?: { code: string; message: string };
}

export interface SelftestState {
  status: "running" | "done";
  env: SelftestEnv;
  cases: CaseResult[];
}

declare global {
  interface Window {
    __selftest?: SelftestState;
  }
}

async function detectEnv(): Promise<{ env: SelftestEnv; limits?: LimitSummary }> {
  const userAgent = navigator.userAgent;
  // Largest image the page will encode (the 512x512 timing case).
  const result = await requestGpuDevice(navigator.gpu, {
    required: requiredLimits(512, 512, DEFAULT_ENCODE_PARAMS),
  });
  if (!result.ok) {
    return {
      env: { userAgent, webgpu: false, failure: { code: result.code, message: result.message } },
    };
  }
  return { env: { userAgent, webgpu: true, adapter: result.adapter.label }, limits: result.limits };
}
async function main(): Promise<void> {
  const { env, limits } = await detectEnv();
  const cases: CaseResult[] = [];

  const status = document.getElementById("status");
  const envEl = document.getElementById("env");
  if (envEl) {
    envEl.textContent = `Browser: ${env.userAgent}\nAdapter: ${env.adapter ?? "none"}`;
    if (limits) {
      const shown = Object.entries(limits).map(([k, v]) => `${k}: ${v}`).join("\n");
      envEl.textContent += `\nLimits:\n${shown}`;
    }
  }
  if (status) {
    status.textContent = env.failure
      ? `WebGPU unavailable [${env.failure.code}]: ${env.failure.message}`
      : "Done.";
  }

  window.__selftest = { status: "done", env, cases };
}

void main();
