/**
 * Frame pacing for the live viewer (spec effects, R12). Pure functions: no
 * timers, no DOM. The viewer owns the requestAnimationFrame loop and the state.
 */

/** One frame at 60 Hz, in milliseconds. */
export const FRAME_BUDGET_MS = 1000 / 60;
/** Extra work ticks after the last input so the warm start converges. */
export const SETTLE_FRAMES = 8;
/** Most decode iterations per frame. */
export const M_MAX = 8;
/** Fewest decode iterations per frame. */
export const M_MIN = 1;

/**
 * Pick how many decode iterations to run next frame. Half the budget goes to
 * decode (the rest is the ladder pass, present and the browser):
 * m = clamp(floor((budgetMs / 2) / (lastStepMs / lastIterations)), mMin, mMax).
 * Throws RangeError unless lastStepMs, lastIterations and budgetMs are positive.
 */
export function chooseIterations(o: {
  lastStepMs: number;
  lastIterations: number;
  budgetMs: number;
  mMin: number;
  mMax: number;
}): number {
  const { lastStepMs, lastIterations, budgetMs, mMin, mMax } = o;
  if (!(lastStepMs > 0)) throw new RangeError(`lastStepMs must be > 0, got ${lastStepMs}`);
  if (!(lastIterations > 0)) throw new RangeError(`lastIterations must be > 0, got ${lastIterations}`);
  if (!(budgetMs > 0)) throw new RangeError(`budgetMs must be > 0, got ${budgetMs}`);
  const perIteration = lastStepMs / lastIterations;
  const fit = Math.floor(budgetMs / 2 / perIteration);
  return Math.min(mMax, Math.max(mMin, fit));
}

export interface SchedulerState {
  /** An input arrived since the last work tick. */
  readonly dirty: boolean;
  /** Settle ticks still to run after the last input. */
  readonly settleLeft: number;
}

/**
 * Pure transition. Input only marks the state dirty (many inputs coalesce).
 * A tick does work if dirty (then arms SETTLE_FRAMES settle ticks) or while
 * settle ticks remain. At most one work tick per tick event.
 */
export function schedulerNext(
  state: SchedulerState,
  event: "input" | "tick",
): { state: SchedulerState; doWork: boolean } {
  if (event === "input") {
    return { state: { dirty: true, settleLeft: state.settleLeft }, doWork: false };
  }
  if (state.dirty) {
    return { state: { dirty: false, settleLeft: SETTLE_FRAMES }, doWork: true };
  }
  if (state.settleLeft > 0) {
    return { state: { dirty: false, settleLeft: state.settleLeft - 1 }, doWork: true };
  }
  return { state, doWork: false };
}
