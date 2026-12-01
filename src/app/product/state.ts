/**
 * App_State: the pure state machine of the product page (product-ui design D2 and the UML state
 * diagram). `reduce(state, event)` returns the next state and the commands main.ts must run (start
 * or cancel an encode job, create or destroy the live view, announce a status). No DOM, no GPU.
 *
 * Invariants (properties 2 and 3): a result for a job that is not current changes nothing; every
 * state is one of four; an error always says what happened and what to do next.
 */
import { NO_ANIMATION, type AnimationSpec } from "../../core/animate";
import { DEFAULT_SETTINGS, type EffectSettings } from "../../core/effects";

export type Backend = "gpu" | "cpu";

/** A photo after Photo_Prep. `data` is opaque to the reducer (pixels, planes). */
export interface PreparedPhoto {
  readonly name: string;
  readonly kind: "grey" | "colour";
  readonly width: number;
  readonly height: number;
  readonly data: unknown;
}

export interface Notice {
  readonly code: string;
  readonly message: string;
}

interface Common {
  /** Id of the current encode job (0 before the first). */
  readonly jobId: number;
  /** True once the GPU path is known not to work in this session (or forced). */
  readonly forceCpu: boolean;
}

export interface EmptyState extends Common { readonly kind: "empty" }
export interface LoadingState extends Common {
  readonly kind: "loading";
  readonly photo: PreparedPhoto;
  readonly backend: Backend;
  readonly notice?: Notice;
  /** After a GPU loss the last frame stays on screen while the CPU job runs. */
  readonly keepLastFrame?: boolean;
  readonly rejected?: Rejection;
}

/** A new input that could not be used while another photo was loading or live (shown as an alert). */
export interface Rejection {
  readonly message: string;
  readonly next: string;
  readonly details?: string;
}
export interface LiveState extends Common {
  readonly kind: "live";
  readonly photo: PreparedPhoto;
  readonly backend: Backend;
  readonly encodeMs: number;
  readonly adapter?: string;
  readonly notice?: Notice;
  readonly settings: EffectSettings;
  readonly animation: AnimationSpec;
  readonly drawerOpen: boolean;
  /** Incremented by Reset, so the page knows to reset the view as well. */
  readonly resetCount: number;
  readonly rejected?: Rejection;
}
export interface ErrorState extends Common {
  readonly kind: "error";
  readonly message: string;
  readonly next: string;
  readonly details?: string;
}
export type AppState = EmptyState | LoadingState | LiveState | ErrorState;

export type AppEvent =
  | { readonly type: "PhotoChosen"; readonly photo: PreparedPhoto }
  /**
   * A photo could not be used. From a new input (`fatal` unset) it leaves a loading or live page
   * alone and shows as an alert; `fatal` marks a failure inside the page, which ends in error.
   */
  | { readonly type: "PrepRejected"; readonly message: string; readonly next: string; readonly details?: string; readonly fatal?: true }
  /** The startup device request found no usable GPU: later photos go to the CPU. */
  | { readonly type: "GpuUnavailable" }
  /** Back to the homepage (the title, "Another photograph", the browser's Back). */
  | { readonly type: "GoHome" }
  | { readonly type: "JobFellBack"; readonly id: number; readonly code: string; readonly message: string }
  | { readonly type: "JobDone"; readonly id: number; readonly encodeMs: number; readonly backend: Backend; readonly adapter?: string }
  | { readonly type: "JobFailed"; readonly id: number; readonly message: string; readonly details?: string }
  | { readonly type: "Cancel" }
  | { readonly type: "GpuLost"; readonly code: string; readonly message: string }
  | { readonly type: "Control"; readonly settings?: EffectSettings; readonly animation?: AnimationSpec }
  | { readonly type: "Reset" }
  | { readonly type: "DrawerOpen" }
  | { readonly type: "DrawerClose" }
  | { readonly type: "Dismiss" };

export type Command =
  | { readonly type: "startJob"; readonly id: number; readonly photo: PreparedPhoto; readonly backend: Backend }
  | { readonly type: "cancelJob"; readonly id: number }
  | { readonly type: "createView"; readonly id: number }
  | { readonly type: "destroyView" }
  | { readonly type: "announce"; readonly text: string };

export const INITIAL_STATE: AppState = { kind: "empty", jobId: 0, forceCpu: false };

export interface Reduction {
  readonly state: AppState;
  readonly commands: readonly Command[];
}

const same = (state: AppState): Reduction => ({ state, commands: [] });

/** Fallback codes that mean the GPU path will not work for any photo in this session. */
const SESSION_WIDE = new Set(["no-webgpu", "no-adapter", "device-request-failed", "device-lost"]);

function encodingText(name: string, backend: Backend): string {
  return backend === "gpu" ? `Encoding ${name} on your GPU…` : `Encoding ${name} on the CPU…`;
}

function encodedText(ms: number, backend: Backend, adapter?: string): string {
  const s = (ms / 1000).toFixed(2);
  return backend === "gpu" ? `Encoded in ${s} s on your GPU${adapter ? ` (${adapter})` : ""}.` : `Encoded in ${s} s on the CPU.`;
}

/** Leave the current state for a new encode of `photo`. */
function startPhoto(state: AppState, photo: PreparedPhoto, extra: { notice?: Notice; keepLastFrame?: boolean; forceCpu?: boolean } = {}): Reduction {
  const id = state.jobId + 1;
  const forceCpu = extra.forceCpu ?? state.forceCpu;
  const backend: Backend = forceCpu ? "cpu" : "gpu";
  const before: Command[] = [];
  if (state.kind === "loading") before.push({ type: "cancelJob", id: state.jobId });
  if (state.kind === "live") before.push({ type: "destroyView" });
  const next: LoadingState = {
    kind: "loading",
    jobId: id,
    forceCpu,
    photo,
    backend,
    ...(extra.notice ? { notice: extra.notice } : {}),
    ...(extra.keepLastFrame ? { keepLastFrame: true } : {}),
  };
  return { state: next, commands: [...before, { type: "startJob", id, photo, backend }, { type: "announce", text: encodingText(photo.name, backend) }] };
}

export function reduce(state: AppState, event: AppEvent): Reduction {
  switch (event.type) {
    case "PhotoChosen":
      return startPhoto(state, event.photo);

    case "PrepRejected": {
      if (!event.fatal && (state.kind === "loading" || state.kind === "live")) {
        const rejected: Rejection = { message: event.message, next: event.next, ...(event.details ? { details: event.details } : {}) };
        return { state: { ...state, rejected }, commands: [{ type: "announce", text: `${event.message} ${event.next}` }] };
      }
      const before: Command[] = state.kind === "loading" ? [{ type: "cancelJob", id: state.jobId }] : state.kind === "live" ? [{ type: "destroyView" }] : [];
      const next: ErrorState = {
        kind: "error",
        jobId: state.jobId,
        forceCpu: state.forceCpu,
        message: event.message,
        next: event.next,
        ...(event.details ? { details: event.details } : {}),
      };
      return { state: next, commands: [...before, { type: "announce", text: event.message }] };
    }

    case "JobFellBack": {
      if (state.kind !== "loading" || event.id !== state.jobId) return same(state);
      // Failures that hold for the whole session send later photos straight to the CPU path.
      const forceCpu = state.forceCpu || SESSION_WIDE.has(event.code);
      const next: LoadingState = { ...state, forceCpu, backend: "cpu", notice: { code: event.code, message: event.message } };
      return { state: next, commands: [{ type: "announce", text: `${event.message} Continuing on the CPU.` }] };
    }

    case "JobDone": {
      if (state.kind !== "loading" || event.id !== state.jobId) return same(state);
      const next: LiveState = {
        kind: "live",
        jobId: state.jobId,
        forceCpu: state.forceCpu,
        photo: state.photo,
        backend: event.backend,
        encodeMs: event.encodeMs,
        ...(event.adapter ? { adapter: event.adapter } : {}),
        ...(state.notice ? { notice: state.notice } : {}),
        settings: DEFAULT_SETTINGS,
        animation: NO_ANIMATION,
        drawerOpen: false,
        resetCount: 0,
      };
      return {
        state: next,
        commands: [{ type: "createView", id: state.jobId }, { type: "announce", text: encodedText(event.encodeMs, event.backend, event.adapter) }],
      };
    }

    case "JobFailed": {
      if (state.kind !== "loading" || event.id !== state.jobId) return same(state);
      const next: ErrorState = {
        kind: "error",
        jobId: state.jobId,
        forceCpu: state.forceCpu,
        message: event.message,
        // Every photo is resized before encoding, so "a smaller photo" would not help (review, task 12).
        next: "Try another photo, or reload the page.",
        ...(event.details ? { details: event.details } : {}),
      };
      return { state: next, commands: [{ type: "announce", text: event.message }] };
    }

    case "Cancel": {
      if (state.kind !== "loading") return same(state);
      return {
        state: { kind: "empty", jobId: state.jobId, forceCpu: state.forceCpu },
        commands: [{ type: "cancelJob", id: state.jobId }, { type: "announce", text: "Encoding cancelled." }],
      };
    }

    case "GpuLost": {
      if (state.kind !== "live") return same(state);
      return startPhoto(state, state.photo, { notice: { code: event.code, message: event.message }, keepLastFrame: true, forceCpu: true });
    }

    case "Control": {
      if (state.kind !== "live") return same(state);
      return same({ ...state, settings: event.settings ?? state.settings, animation: event.animation ?? state.animation });
    }

    case "Reset": {
      if (state.kind !== "live") return same(state);
      return same({ ...state, settings: DEFAULT_SETTINGS, animation: NO_ANIMATION, resetCount: state.resetCount + 1 });
    }

    case "DrawerOpen":
    case "DrawerClose": {
      if (state.kind !== "live") return same(state);
      return same({ ...state, drawerOpen: event.type === "DrawerOpen" });
    }

    case "Dismiss": {
      if ((state.kind === "loading" || state.kind === "live") && state.rejected) {
        const { rejected: _r, ...rest } = state;
        return same(rest);
      }
      if (state.kind !== "error") return same(state);
      return same({ kind: "empty", jobId: state.jobId, forceCpu: state.forceCpu });
    }

    case "GpuUnavailable":
      return same({ ...state, forceCpu: true });

    case "GoHome": {
      if (state.kind === "empty") return same(state);
      const commands: Command[] =
        state.kind === "loading" ? [{ type: "cancelJob", id: state.jobId }] : state.kind === "live" ? [{ type: "destroyView" }] : [];
      return { state: { kind: "empty", jobId: state.jobId, forceCpu: state.forceCpu }, commands };
    }
  }
}
