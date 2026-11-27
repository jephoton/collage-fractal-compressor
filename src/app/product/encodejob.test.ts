import { describe, expect, it } from "vitest";
import { rgbaToPlanes } from "../../core/colour";
import { makePlane, type Plane } from "../../core/image";
import { DEFAULT_QUADTREE_PARAMS, encodeQuadtree } from "../../core/quadtree";
import { syntheticColour } from "../../core/synthetic";
import type { GpuFailure, GpuResult, GpuSuccess } from "../../gpu/device";
import { handleEncodeRequest, runCpuJob, runGpuJob, type EncodeRequest, type JobDeps, type WorkerLike } from "./encodejob";

// product-ui task 5.1 (R2.2 to R2.4; design D4).

const grey: Plane = makePlane(64, 64, Float32Array.from({ length: 64 * 64 }, (_, i) => (i * 37) % 256));
const colour = rgbaToPlanes(syntheticColour(64, 64, 3), 64, 64);

function fakeGpu(): GpuSuccess {
  return {
    ok: true,
    device: {} as GPUDevice,
    adapter: { vendor: "acme", architecture: "x", device: "", description: "", label: "acme / x" },
    limits: {},
    health: { lost: null },
  };
}

function deps(over: Partial<JobDeps> = {}): JobDeps & { calls: Array<[number, number, number | undefined]> } {
  const calls: Array<[number, number, number | undefined]> = [];
  let t = 0;
  return {
    calls,
    acquire: async (): Promise<GpuResult> => fakeGpu(),
    gpuEncode: async (_g, plane, params, opts) => {
      calls.push([plane.width, plane.height, opts.yieldEvery]);
      return { ok: true, encoding: encodeQuadtree(plane, params), levels: [], gpuMs: 10 };
    },
    makeWorker: () => {
      throw new Error("no worker in this test");
    },
    clock: () => (t += 5),
    ...over,
  };
}

describe("runGpuJob", () => {
  it("grey: one GPU encode with yielding, reports the time and the adapter", async () => {
    const d = deps();
    const r = await runGpuJob({ kind: "grey", plane: grey }, d);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(d.calls).toEqual([[64, 64, 12]]);
    expect(r.result.kind).toBe("grey");
    expect(r.adapter).toBe("acme / x");
    expect(r.ms).toBe(5);
  });

  it("colour: three GPU encodes, Y then Cb then Cr, at their plane sizes", async () => {
    const d = deps();
    const r = await runGpuJob({ kind: "colour", planes: colour }, d);
    expect(d.calls.map(([w, h]) => [w, h])).toEqual([[64, 64], [32, 32], [32, 32]]);
    expect(r.ok && r.result.kind).toBe("colour");
    if (r.ok && r.result.kind === "colour") {
      expect([r.result.encoding.cb.width, r.result.encoding.cb.height]).toEqual([32, 32]);
    }
  });

  it("a GPU failure on any plane returns that failure and never encodes on the CPU here", async () => {
    let n = 0;
    const d = deps({
      gpuEncode: async (): Promise<GpuFailure> => {
        n++;
        return { ok: false, code: "validation-error", message: "bad" };
      },
    });
    const r = await runGpuJob({ kind: "colour", planes: colour }, d);
    expect(r).toEqual({ ok: false, code: "validation-error", message: "bad" });
    expect(n).toBe(1); // stops at the first failing plane
  });

  it("a failed device acquisition returns its code", async () => {
    const r = await runGpuJob({ kind: "grey", plane: grey }, deps({ acquire: async () => ({ ok: false, code: "no-webgpu", message: "No WebGPU." }) }));
    expect(r).toEqual({ ok: false, code: "no-webgpu", message: "No WebGPU." });
  });

  it("an unexpected throw becomes a validation-error failure, a RangeError propagates", async () => {
    const boom = await runGpuJob({ kind: "grey", plane: grey }, deps({ gpuEncode: async () => { throw new Error("x"); } }));
    expect(boom).toMatchObject({ ok: false, code: "validation-error" });
    await expect(runGpuJob({ kind: "grey", plane: grey }, deps({ gpuEncode: async () => { throw new RangeError("size"); } }))).rejects.toBeInstanceOf(RangeError);
  });

  // Device-loss probe (2026-11-27): a loss mid-encode surfaced as a raw mapAsync "validation-error",
  // so the notice showed the browser's text and later photos still tried the dead device.
  it("a failure while the device is lost is reported as device-lost, whatever error the encoder saw", async () => {
    const r = await runGpuJob(
      { kind: "grey", plane: grey },
      deps({
        gpuEncode: async (g): Promise<GpuFailure> => {
          g.health.lost = { reason: "destroyed", message: "Device was destroyed." };
          return { ok: false, code: "validation-error", message: "Failed to execute 'mapAsync'" };
        },
      }),
    );
    expect(r).toMatchObject({ ok: false, code: "device-lost" });
    if (!r.ok) expect(r.message).toMatch(/lost/);
  });

  it("a loss that is observed shortly after the thrown error still counts as device-lost", async () => {
    const r = await runGpuJob(
      { kind: "colour", planes: colour },
      deps({
        gpuEncode: async (g) => {
          setTimeout(() => {
            g.health.lost = { reason: "unknown", message: "" };
          }, 10);
          throw new Error("Failed to execute 'mapAsync' on 'GPUBuffer': The Device was lost before mapping was resolved.");
        },
      }),
    );
    expect(r).toMatchObject({ ok: false, code: "device-lost" });
  });

  // Review finding (task 12): Cancel must stop a GPU encode, not only discard its result (R2.3).
  it("passes the signal to every plane's encode; an abort during a plane resolves as cancelled and stops", async () => {
    const ctl = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const d = deps({
      gpuEncode: async (_g, plane, params, opts) => {
        seen.push(opts.signal);
        if (seen.length === 2) {
          ctl.abort();
          opts.signal!.throwIfAborted(); // what the encoder does at its next turn
        }
        return { ok: true, encoding: encodeQuadtree(plane, params), levels: [], gpuMs: 1 };
      },
    });
    const r = await runGpuJob({ kind: "colour", planes: colour }, d, ctl.signal);
    expect(r).toMatchObject({ ok: false, cancelled: true, code: "cancelled" });
    expect(seen).toEqual([ctl.signal, ctl.signal]); // Cr never started
  });

  it("an already aborted signal never acquires work; an abort after the last plane still cancels", async () => {
    const pre = new AbortController();
    pre.abort();
    const d = deps();
    expect(await runGpuJob({ kind: "grey", plane: grey }, d, pre.signal)).toMatchObject({ ok: false, cancelled: true });
    expect(d.calls).toHaveLength(0);
    const late = new AbortController();
    const d2 = deps({
      gpuEncode: async (_g, plane, params) => {
        late.abort();
        return { ok: true, encoding: encodeQuadtree(plane, params), levels: [], gpuMs: 1 };
      },
    });
    expect(await runGpuJob({ kind: "grey", plane: grey }, d2, late.signal)).toMatchObject({ ok: false, cancelled: true });
  });
});

/** A worker that runs `handleEncodeRequest` asynchronously, like the real one. */
function inlineWorker(): WorkerLike & { terminated: boolean } {
  const w = {
    terminated: false,
    onmessage: null as ((e: MessageEvent) => void) | null,
    onerror: null as ((e: ErrorEvent) => void) | null,
    postMessage(msg: EncodeRequest) {
      setTimeout(() => {
        if (w.terminated) return;
        w.onmessage?.({ data: handleEncodeRequest(msg) } as MessageEvent);
      }, 0);
    },
    terminate() {
      w.terminated = true;
    },
  };
  return w;
}

describe("runCpuJob and the worker protocol", () => {
  it("handleEncodeRequest encodes every plane with the CPU quadtree", () => {
    const g = handleEncodeRequest({ kind: "grey", plane: grey });
    expect(g).toMatchObject({ ok: true, kind: "grey" });
    if (g.ok && g.kind === "grey") expect(g.encoding).toEqual(encodeQuadtree(grey, DEFAULT_QUADTREE_PARAMS));
    const c = handleEncodeRequest({ kind: "colour", planes: colour });
    expect(c).toMatchObject({ ok: true, kind: "colour" });
  });

  it("handleEncodeRequest reports an error message instead of throwing", () => {
    const bad = handleEncodeRequest({ kind: "grey", plane: makePlane(20, 20) });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.message.length).toBeGreaterThan(0);
  });

  it("runCpuJob posts the planes, resolves with the encodings and the time, and terminates the worker", async () => {
    const w = inlineWorker();
    const job = runCpuJob({ kind: "grey", plane: grey }, deps({ makeWorker: () => w }));
    const r = await job.promise;
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result.kind).toBe("grey");
    expect(w.terminated).toBe(true);
  });

  it("cancel terminates the worker and the promise resolves as cancelled", async () => {
    const w = inlineWorker();
    const job = runCpuJob({ kind: "colour", planes: colour }, deps({ makeWorker: () => w }));
    job.cancel();
    expect(w.terminated).toBe(true);
    expect(await job.promise).toEqual({ ok: false, cancelled: true, code: "cancelled", message: "Cancelled." });
  });

  it("a worker error resolves as a failure with the message", async () => {
    const w = inlineWorker();
    w.postMessage = () => setTimeout(() => w.onerror?.({ message: "worker died" } as ErrorEvent), 0);
    const r = await runCpuJob({ kind: "grey", plane: grey }, deps({ makeWorker: () => w })).promise;
    expect(r).toMatchObject({ ok: false, code: "worker-error", message: "worker died" });
  });
});
