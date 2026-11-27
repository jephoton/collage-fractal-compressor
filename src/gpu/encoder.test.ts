import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENCODE_PARAMS } from "../core/encoder";
import { makePlane } from "../core/image";
import { domainCount, domainGrid } from "./layout";
import { searchLevel, uploadAndShrink, type LevelInput } from "./encoder";
import { SENTINEL_KEY } from "./candidate";

/** Fake device that records which command buffers are submitted, one entry per `queue.submit`. */
function fakeDevice() {
  const submits: string[][] = [];
  const dispatches: [number, number][] = [];
  const device = {
    limits: { maxComputeWorkgroupsPerDimension: 65535 },
    createBuffer(d: GPUBufferDescriptor) {
      return {
        label: d.label,
        destroy() {},
        unmap() {},
        mapAsync: async () => {},
        // Every finalist slot empty (sentinel key), enough for a pure host-side count test.
        getMappedRange: () => new Uint32Array(d.size / 4).fill(SENTINEL_KEY).buffer,
      };
    },
    createShaderModule: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: () => ({}),
    createCommandEncoder: (d?: GPUObjectDescriptorBase) => {
      const label = d?.label ?? "";
      return {
        beginComputePass: () => ({
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups(x: number, y: number) {
            if (label.startsWith("search-")) dispatches.push([x, y ?? 1]);
          },
          end() {},
        }),
        copyBufferToBuffer() {},
        finish: () => ({ label }),
      };
    },
    queue: {
      writeBuffer() {},
      submit(bufs: { label: string }[]) {
        submits.push(bufs.map((b) => b.label));
      },
    },
  };
  return { device: device as unknown as GPUDevice, submits, dispatches };
}

function setup(size: number) {
  const plane = makePlane(size, size);
  const params = DEFAULT_ENCODE_PARAMS;
  const ranges = [];
  for (let ry = 0; ry < size; ry += 8) for (let rx = 0; rx < size; rx += 8) ranges.push({ rx, ry });
  const grid = domainGrid(size, size, params.domainStride);
  const level: LevelInput = { size: 8, ranges, grid };
  return { plane, params, level, nDomains: domainCount(grid) };
}

describe("searchLevel submits", () => {
  beforeEach(() => {
    vi.stubGlobal("GPUBufferUsage", { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 });
    vi.stubGlobal("GPUMapMode", { READ: 1 });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function run(options: Parameters<typeof searchLevel>[4]) {
    const { plane, params, level } = setup(64);
    const f = fakeDevice();
    const res = uploadAndShrink(f.device, plane);
    const r = await searchLevel(f.device, res, level, params.quant, options);
    if (!r.ok) throw new Error(r.message);
    const searchSubmits = f.submits.filter((s) => s[0]!.startsWith("search-"));
    return { r, f, searchSubmits };
  }

  it("submits each dispatch separately and counts them", async () => {
    const { r, f, searchSubmits } = await run({ maxRangesPerDispatch: 5 });
    expect(r.dispatches).toBe(Math.ceil(64 / 5));
    expect(searchSubmits.length).toBe(r.dispatches);
    expect(searchSubmits.every((s) => s.length === 1)).toBe(true);
    expect(f.dispatches.length).toBe(r.dispatches);
    expect(r.words.length).toBe(64 * 8);
  });

  it("uses one dispatch with an infinite work budget", async () => {
    const { r, searchSubmits } = await run({ workBudget: Infinity });
    expect(r.dispatches).toBe(1);
    expect(searchSubmits.length).toBe(1);
  });

  it("a small workBudget gives more dispatches; the smaller of the two caps wins", async () => {
    const { nDomains } = setup(64);
    const perRange = nDomains * 8 * 64;
    const budget = await run({ workBudget: perRange * 16 });
    expect(budget.r.dispatches).toBe(4);
    const both = await run({ workBudget: perRange * 16, maxRangesPerDispatch: 8 });
    expect(both.r.dispatches).toBe(8);
    const looser = await run({ workBudget: perRange * 16, maxRangesPerDispatch: 40 });
    expect(looser.r.dispatches).toBe(4);
  });

  it("the default budget keeps a small image in one dispatch", async () => {
    const { r } = await run({});
    expect(r.dispatches).toBe(1);
  });
});
