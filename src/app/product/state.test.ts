import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { NO_ANIMATION } from "../../core/animate";
import { controlsFor, DEFAULT_SETTINGS, EFFECT_IDS, type EffectFlags } from "../../core/effects";
import { PRODUCT_EFFECTS, PRODUCT_SAMPLES } from "./config";
import { INITIAL_STATE, reduce, type AppEvent, type AppState, type Command, type PreparedPhoto } from "./state";

// product-ui task 3.1 (R2.3, R2.5, R4.5, R4.7, R6.3, R6.5; design D2 and the state diagram).

const photo = (name: string): PreparedPhoto => ({ name, kind: "colour", width: 256, height: 192, data: null });

function run(events: AppEvent[], from: AppState = INITIAL_STATE): { state: AppState; commands: Command[] } {
  let state = from;
  const commands: Command[] = [];
  for (const e of events) {
    const r = reduce(state, e);
    state = r.state;
    commands.push(...r.commands);
  }
  return { state, commands };
}

/** Events with job ids drawn from a small range, so both current and stale ids occur. */
const eventArb: fc.Arbitrary<AppEvent> = fc.oneof(
  fc.string({ minLength: 1, maxLength: 6 }).map((n): AppEvent => ({ type: "PhotoChosen", photo: photo(n) })),
  fc.constant<AppEvent>({ type: "PrepRejected", message: "too small", next: "pick a bigger photo" }),
  fc.constant<AppEvent>({ type: "PrepRejected", message: "no canvas", next: "reload", fatal: true }),
  fc.constant<AppEvent>({ type: "GpuUnavailable" }),
  fc.constant<AppEvent>({ type: "GoHome" }),
  fc.integer({ min: 0, max: 6 }).map((id): AppEvent => ({ type: "JobFellBack", id, code: "no-adapter", message: "no GPU" })),
  fc.integer({ min: 0, max: 6 }).map((id): AppEvent => ({ type: "JobDone", id, encodeMs: 12, backend: "gpu", adapter: "fake" })),
  fc.integer({ min: 0, max: 6 }).map((id): AppEvent => ({ type: "JobFailed", id, message: "worker crashed", details: "x" })),
  fc.constant<AppEvent>({ type: "Cancel" }),
  fc.constant<AppEvent>({ type: "GpuLost", code: "device-lost", message: "gone" }),
  fc.double({ min: 0, max: 1, noNaN: true }).map((l): AppEvent => ({ type: "Control", settings: { ...DEFAULT_SETTINGS, lambda: l } })),
  fc.constant<AppEvent>({ type: "Reset" }),
  fc.constant<AppEvent>({ type: "DrawerOpen" }),
  fc.constant<AppEvent>({ type: "DrawerClose" }),
  fc.constant<AppEvent>({ type: "Dismiss" }),
);

describe("App_State reducer properties", () => {
  // Feature: product-ui, Property 2: late results never win
  // **Validates: Requirements 2.3, 2.5**
  it("[P] Property 2: a JobDone, JobFailed or JobFellBack for a job that is not current changes nothing", () => {
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 30 }), fc.integer({ min: 0, max: 6 }), fc.integer({ min: 0, max: 2 }), (events, id, which) => {
        const { state } = run(events);
        fc.pre(state.jobId !== id);
        const stale: AppEvent =
          which === 0
            ? { type: "JobDone", id, encodeMs: 1, backend: "gpu", adapter: "x" }
            : which === 1
              ? { type: "JobFailed", id, message: "m" }
              : { type: "JobFellBack", id, code: "no-adapter", message: "m" };
        const r = reduce(state, stale);
        expect(r.state).toBe(state);
        expect(r.commands).toEqual([]);
      }),
      { numRuns: 500 },
    );
  });

  // Feature: product-ui, Property 3: the page is never in an undefined state
  // **Validates: Requirements 6.5**
  it("[P] Property 3: every reduction gives one of four states; error has a message and a next step; live has a photo and a backend", () => {
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 40 }), (events) => {
        let state = INITIAL_STATE;
        for (const e of events) {
          state = reduce(state, e).state;
          expect(["empty", "loading", "live", "error"]).toContain(state.kind);
          if (state.kind === "error") {
            expect(state.message.length).toBeGreaterThan(0);
            expect(state.next.length).toBeGreaterThan(0);
          }
          if (state.kind === "live" || state.kind === "loading") {
            expect(state.photo).toBeDefined();
            expect(["gpu", "cpu"]).toContain(state.backend);
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  // Feature: product-ui, Property 4: product controls follow the flags
  // **Validates: Requirements 4.5, 4.7**
  it("[P] Property 4: controlsFor lists exactly the enabled effects, and Reset gives the defaults", () => {
    fc.assert(
      fc.property(fc.record(Object.fromEntries(EFFECT_IDS.map((id) => [id, fc.boolean()])) as Record<keyof EffectFlags, fc.Arbitrary<boolean>>), (flags) => {
        const ids = controlsFor(flags as EffectFlags).map((c) => c.id);
        expect(ids).toEqual(EFFECT_IDS.filter((id) => flags[id]));
      }),
      { numRuns: 64 },
    );
    const live = run([
      { type: "PhotoChosen", photo: photo("a") },
      { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu", adapter: "x" },
      { type: "Control", settings: { ...DEFAULT_SETTINGS, lambda: 0.7, negative: 0.4 }, animation: { ...NO_ANIMATION, dream: true } },
      { type: "Reset" },
    ]).state;
    expect(live.kind).toBe("live");
    if (live.kind === "live") {
      expect(live.settings).toEqual(DEFAULT_SETTINGS);
      expect(live.animation).toEqual(NO_ANIMATION);
      expect(live.resetCount).toBe(1);
    }
  });
});

describe("App_State transitions (one example per arrow of the state diagram)", () => {
  it("empty -> loading on PhotoChosen: new job id, startJob on the GPU, announce", () => {
    const r = reduce(INITIAL_STATE, { type: "PhotoChosen", photo: photo("a") });
    expect(r.state).toMatchObject({ kind: "loading", jobId: 1, backend: "gpu" });
    expect(r.commands).toEqual([
      { type: "startJob", id: 1, photo: photo("a"), backend: "gpu" },
      { type: "announce", text: "Encoding a on your GPU…" },
    ]);
  });

  it("PhotoChosen with forceCpu starts the job on the CPU", () => {
    const r = reduce({ ...INITIAL_STATE, forceCpu: true }, { type: "PhotoChosen", photo: photo("a") });
    expect(r.state).toMatchObject({ kind: "loading", backend: "cpu" });
  });

  it("empty -> error on PrepRejected", () => {
    const r = reduce(INITIAL_STATE, { type: "PrepRejected", message: "too small", next: "use a bigger photo" });
    expect(r.state).toMatchObject({ kind: "error", message: "too small", next: "use a bigger photo" });
  });

  it("loading -> live on JobDone of the current job: createView, announce the time and backend", () => {
    const { state, commands } = run([
      { type: "PhotoChosen", photo: photo("a") },
      { type: "JobDone", id: 1, encodeMs: 310, backend: "gpu", adapter: "AMD RDNA 2" },
    ]);
    expect(state).toMatchObject({ kind: "live", backend: "gpu", encodeMs: 310, adapter: "AMD RDNA 2", drawerOpen: false });
    expect(commands).toContainEqual({ type: "createView", id: 1 });
    expect(commands).toContainEqual({ type: "announce", text: "Encoded in 0.31 s on your GPU (AMD RDNA 2)." });
  });

  it("loading -> loading on PhotoChosen: the old job is cancelled and a new one started", () => {
    const { state, commands } = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "PhotoChosen", photo: photo("b") }]);
    expect(state).toMatchObject({ kind: "loading", jobId: 2 });
    expect(commands).toContainEqual({ type: "cancelJob", id: 1 });
    expect(commands).toContainEqual({ type: "startJob", id: 2, photo: photo("b"), backend: "gpu" });
  });

  it("loading -> empty on Cancel", () => {
    const { state, commands } = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "Cancel" }]);
    expect(state.kind).toBe("empty");
    expect(commands).toContainEqual({ type: "cancelJob", id: 1 });
  });

  it("loading stays loading on JobFellBack of the current job, with the backend now cpu and a notice", () => {
    const { state } = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "JobFellBack", id: 1, code: "no-adapter", message: "No GPU adapter." }]);
    expect(state).toMatchObject({ kind: "loading", backend: "cpu" });
    if (state.kind === "loading") {
      expect(state.notice?.code).toBe("no-adapter");
      expect(state.forceCpu, "no adapter holds for the session").toBe(true);
    }
    // A per-photo failure (validation) does not force later photos to the CPU.
    const v = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "JobFellBack", id: 1, code: "validation-error", message: "x" }]).state;
    expect(v.forceCpu).toBe(false);
  });

  it("loading -> error on JobFailed of the current job", () => {
    const { state } = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "JobFailed", id: 1, message: "The CPU encoder failed.", details: "boom" }]);
    expect(state).toMatchObject({ kind: "error", message: "The CPU encoder failed.", details: "boom" });
    if (state.kind === "error") expect(state.next).toMatch(/smaller|another/i);
  });

  it("live -> loading on PhotoChosen: destroy the view, start a new job", () => {
    const { state, commands } = run([
      { type: "PhotoChosen", photo: photo("a") },
      { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu", adapter: "x" },
      { type: "PhotoChosen", photo: photo("b") },
    ]);
    expect(state).toMatchObject({ kind: "loading", jobId: 2 });
    expect(commands).toContainEqual({ type: "destroyView" });
  });

  it("live -> loading on GpuLost: keep the last frame, restart the same photo on the CPU, show the notice", () => {
    const { state, commands } = run([
      { type: "PhotoChosen", photo: photo("a") },
      { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu", adapter: "x" },
      { type: "GpuLost", code: "device-lost", message: "The GPU stopped." },
    ]);
    expect(state).toMatchObject({ kind: "loading", jobId: 2, backend: "cpu" });
    if (state.kind === "loading") {
      expect(state.photo.name).toBe("a");
      expect(state.notice?.code).toBe("device-lost");
      expect(state.keepLastFrame).toBe(true);
    }
    expect(commands).toContainEqual({ type: "destroyView" });
    expect(commands).toContainEqual({ type: "startJob", id: 2, photo: photo("a"), backend: "cpu" });
  });

  it("live -> live on Control and the drawer opens and closes", () => {
    const { state } = run([
      { type: "PhotoChosen", photo: photo("a") },
      { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu", adapter: "x" },
      { type: "Control", settings: { ...DEFAULT_SETTINGS, lambda: 0.5 } },
      { type: "DrawerOpen" },
    ]);
    expect(state).toMatchObject({ kind: "live", drawerOpen: true });
    if (state.kind === "live") expect(state.settings.lambda).toBe(0.5);
    expect(reduce(state, { type: "DrawerClose" }).state).toMatchObject({ kind: "live", drawerOpen: false });
  });

  // Low review item (task 12): a rejected new photo used to destroy the live view.
  it("a rejected new input keeps the live photo and the running encode; it shows as an alert until dismissed", () => {
    const live = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu", adapter: "x" }]).state;
    const r = reduce(live, { type: "PrepRejected", message: "notes.txt is not an image", next: "Use JPEG, PNG or WebP." });
    expect(r.state).toMatchObject({ kind: "live", jobId: 1, rejected: { message: "notes.txt is not an image", next: "Use JPEG, PNG or WebP." } });
    expect(r.commands).toEqual([{ type: "announce", text: "notes.txt is not an image Use JPEG, PNG or WebP." }]);
    const dismissed = reduce(r.state, { type: "Dismiss" }).state;
    expect(dismissed).toMatchObject({ kind: "live", jobId: 1 });
    expect("rejected" in dismissed).toBe(false);

    const loading = reduce(INITIAL_STATE, { type: "PhotoChosen", photo: photo("a") }).state;
    const l = reduce(loading, { type: "PrepRejected", message: "too small", next: "bigger" });
    expect(l.state).toMatchObject({ kind: "loading", jobId: 1, rejected: { message: "too small" } });
    expect(l.commands.some((c) => c.type === "cancelJob")).toBe(false);
    // The alert does not survive into the next state.
    expect(reduce(l.state, { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu" }).state).not.toHaveProperty("rejected");
  });

  it("a fatal PrepRejected (a failure inside the page) still goes to the error state from loading and live", () => {
    const loading = reduce(INITIAL_STATE, { type: "PhotoChosen", photo: photo("a") }).state;
    const l = reduce(loading, { type: "PrepRejected", message: "m", next: "n", fatal: true });
    expect(l.state.kind).toBe("error");
    expect(l.commands).toContainEqual({ type: "cancelJob", id: 1 });
    const live = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu" }]).state;
    const v = reduce(live, { type: "PrepRejected", message: "m", next: "n", fatal: true });
    expect(v.state.kind).toBe("error");
    expect(v.commands).toContainEqual({ type: "destroyView" });
  });

  // Low review item (task 12): the startup result used to overwrite any state reached meanwhile.
  it("GpuUnavailable sets forceCpu and keeps everything else, in every state", () => {
    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 20 }), (events) => {
        const { state } = run(events);
        const r = reduce(state, { type: "GpuUnavailable" });
        expect(r.state).toEqual({ ...state, forceCpu: true });
        expect(r.commands).toEqual([]);
      }),
      { numRuns: 200 },
    );
    expect(reduce(INITIAL_STATE, { type: "GpuUnavailable" }).state).toEqual({ ...INITIAL_STATE, forceCpu: true });
  });

  // Author, 2026-11-27: the homepage and the viewer are separate pages; the title and
  // "Another photograph" go home.
  it("GoHome leaves any state for empty: cancels a running job, destroys a live view, clears an error", () => {
    const loading = reduce(INITIAL_STATE, { type: "PhotoChosen", photo: photo("a") }).state;
    const l = reduce(loading, { type: "GoHome" });
    expect(l.state).toEqual({ kind: "empty", jobId: 1, forceCpu: false });
    expect(l.commands).toContainEqual({ type: "cancelJob", id: 1 });
    const live = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu" }]).state;
    const v = reduce({ ...live, forceCpu: true }, { type: "GoHome" });
    expect(v.state).toEqual({ kind: "empty", jobId: 1, forceCpu: true });
    expect(v.commands).toContainEqual({ type: "destroyView" });
    const err = reduce(INITIAL_STATE, { type: "PrepRejected", message: "m", next: "n" }).state;
    expect(reduce(err, { type: "GoHome" }).state.kind).toBe("empty");
    expect(reduce(INITIAL_STATE, { type: "GoHome" }).state).toBe(INITIAL_STATE);
  });

  it("error -> loading on PhotoChosen and error -> empty on Dismiss", () => {
    const err = reduce(INITIAL_STATE, { type: "PrepRejected", message: "m", next: "n" }).state;
    expect(reduce(err, { type: "PhotoChosen", photo: photo("a") }).state.kind).toBe("loading");
    expect(reduce(err, { type: "Dismiss" }).state.kind).toBe("empty");
  });

  it("forbidden transitions are ignored: live never goes to empty, Control outside live does nothing, Cancel outside loading does nothing", () => {
    const live = run([{ type: "PhotoChosen", photo: photo("a") }, { type: "JobDone", id: 1, encodeMs: 5, backend: "gpu", adapter: "x" }]).state;
    for (const e of [{ type: "Cancel" }, { type: "Dismiss" }] as AppEvent[]) {
      const r = reduce(live, e);
      expect(r.state).toBe(live);
      expect(r.commands).toEqual([]);
    }
    for (const e of [{ type: "Control", settings: DEFAULT_SETTINGS }, { type: "Reset" }, { type: "DrawerOpen" }, { type: "GpuLost", code: "device-lost", message: "x" }] as AppEvent[]) {
      const r = reduce(INITIAL_STATE, e);
      expect(r.state).toBe(INITIAL_STATE);
    }
  });
});

describe("product config", () => {
  it("ships dream, detail negative, kaleidoscope and shimmer; abstraction is cut (decision 0012)", () => {
    expect(PRODUCT_EFFECTS).toEqual({ dream: true, abstraction: false, negative: true, kaleidoscope: true, shimmer: true });
    const dream = controlsFor(PRODUCT_EFFECTS).find((c) => c.id === "dream")!;
    expect([dream.min, dream.max]).toEqual([0, 1]);
  });

  it("lists the default samples (design Q4)", () => {
    expect(PRODUCT_SAMPLES.map((s) => s.path)).toEqual([
      "colour/dresden-zwinger",
      "colour/documerica-rowan",
      "colour/apollo8-earthrise",
      "migrant-mother",
    ]);
    for (const s of PRODUCT_SAMPLES) expect(s.label.length).toBeGreaterThan(0);
  });
});
