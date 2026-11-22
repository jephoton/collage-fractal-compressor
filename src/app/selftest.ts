// /selftest skeleton: detects WebGPU and publishes window.__selftest.
// Oracle cases are added by later tasks of the gpu-encoder spec.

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

async function detectEnv(): Promise<SelftestEnv> {
  const userAgent = navigator.userAgent;
  if (!navigator.gpu) {
    return {
      userAgent,
      webgpu: false,
      failure: { code: "no-webgpu", message: "WebGPU is not available. Use a WebGPU-capable browser." },
    };
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) {
      return {
        userAgent,
        webgpu: false,
        failure: { code: "no-adapter", message: "No WebGPU adapter was found." },
      };
    }
    const info = adapter.info;
    const label = [info.vendor, info.architecture, info.device, info.description]
      .filter((x) => x)
      .join(" / ");
    return { userAgent, webgpu: true, adapter: label || "unknown adapter" };
  } catch (e) {
    return {
      userAgent,
      webgpu: false,
      failure: { code: "device-request-failed", message: e instanceof Error ? e.message : String(e) },
    };
  }
}

async function main(): Promise<void> {
  const env = await detectEnv();
  const cases: CaseResult[] = [];

  const status = document.getElementById("status");
  const envEl = document.getElementById("env");
  if (envEl) {
    envEl.textContent = `Browser: ${env.userAgent}\nAdapter: ${env.adapter ?? "none"}`;
  }
  if (status) {
    status.textContent = env.failure
      ? `WebGPU unavailable [${env.failure.code}]: ${env.failure.message}`
      : "Done.";
  }

  window.__selftest = { status: "done", env, cases };
}

void main();
