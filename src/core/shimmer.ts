// Shimmer: per-block phase, contrast scale and an explicit clock.
// Pure and deterministic: no Date, no performance, no globals.
// Spec: .kiro/specs/effects (design D5, D6; requirements 6.1-6.3, 7.1-7.5).

/** Highest shimmer frequency, in Hz. Requested values above it are capped. */
export const SHIMMER_MAX_HZ = 1;

/** Shimmer's strength gain (author, 2026-11-28: doubled because the effect was hard to see). */
export const SHIMMER_GAIN = 2;

const TWO_PI = 2 * Math.PI;
/** Largest time step one tick may add, so a hidden tab cannot cause a jump. */
const MAX_DT_MS = 100;

/**
 * Integer hash (32-bit, Murmur3-style finaliser) of the block index and seed,
 * mapped to a phase in [0, 2π). Identical on every device and every run.
 */
export function blockPhase(index: number, seed: number): number {
  let h = (Math.imul(index | 0, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca6b)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  h >>>= 0;
  // h / 2^32 is in [0, 1), so the phase is in [0, 2π).
  return (h / 4294967296) * TWO_PI;
}

/**
 * Multiplier for a block's contrast s at time t: max(0, 1 + G·a·sin(φ + 2π·hz'·t)),
 * with G = SHIMMER_GAIN, a clamped to [0, 1] and hz' clamped to [0, SHIMMER_MAX_HZ].
 * Lies in [max(0, 1 − G·a), 1 + G·a]; equals 1 when a = 0. The floor at 0 means shimmer only
 * weakens a block to flat; flipping a block's sign stays the job of Detail negative.
 */
export function shimmerScale(
  index: number,
  timeSec: number,
  amplitude: number,
  hz: number,
  seed: number,
): number {
  const a = Math.min(1, Math.max(0, amplitude));
  if (a === 0) return 1;
  const f = Math.min(SHIMMER_MAX_HZ, Math.max(0, hz));
  return Math.max(0, 1 + SHIMMER_GAIN * a * Math.sin(blockPhase(index, seed) + TWO_PI * f * timeSec));
}

export interface ClockState {
  readonly timeSec: number;
}

export interface ClockInput {
  readonly reducedMotion: boolean;
  /** Explicit user step in seconds; the only way time moves under reduced motion. */
  readonly userStepSec?: number;
}

/**
 * Advance the shimmer clock. Under reduced motion time moves only by the
 * user's step. Otherwise it moves by min(dtMs, 100) / 1000. Returns a new state.
 */
export function advanceClock(state: ClockState, dtMs: number, input: ClockInput): ClockState {
  if (input.reducedMotion) {
    const step = input.userStepSec ?? 0;
    return step === 0 ? { timeSec: state.timeSec } : { timeSec: state.timeSec + step };
  }
  const dt = Math.min(MAX_DT_MS, Math.max(0, dtMs));
  return { timeSec: state.timeSec + dt / 1000 };
}

/**
 * True when the viewer must request animation frames for shimmer.
 * The parameter type is structural so this module does not import ./effects.
 */
export function needsAnimation(
  settings: { readonly shimmer: { readonly on: boolean } },
  reducedMotion: boolean,
): boolean {
  return settings.shimmer.on && !reducedMotion;
}
