/**
 * Animated effects (product-ui R4b; design D11; decision 0012). Pure.
 *
 * Dream (lambda), detail negative (t), the kaleidoscope amount (alpha) and the shimmer strength
 * (its amplitude; the per-block pattern stays fixed) can each move by
 * themselves between 0 and the value the user set:
 *   v(t) = v_set * (1 - cos(2*pi*hz*t + phi)) / 2
 * with one shared speed hz (clamped to [0.02, 0.5] Hz) and a fixed phase per effect, so the
 * effects do not all peak together. Every animated value stays in [0, v_set], so the settings stay
 * inside the ranges the effects spec proves contractive: the decode converges whatever the
 * animation does. Time comes from the effects clock (`advanceClock`), so reduced motion and the
 * Step button apply unchanged.
 */
import type { EffectSettings } from "./effects";

export const ANIMATION_HZ_MIN = 0.02;
export const ANIMATION_HZ_MAX = 0.5;
export const ANIMATION_HZ_DEFAULT = 0.1;

/**
 * Default phase offsets (radians): a third of a cycle apart, so the effects do not all peak
 * together. Shimmer's phase offsets its strength wave like the others.
 */
export const ANIMATION_PHASES = {
  dream: 0,
  negative: (2 * Math.PI) / 3,
  kaleidoscope: (4 * Math.PI) / 3,
  shimmer: 0,
} as const;

export type AnimatedEffect = keyof typeof ANIMATION_PHASES;
export type AnimationPhases = Readonly<Partial<Record<AnimatedEffect, number>>>;

export interface AnimationSpec {
  readonly dream: boolean;
  readonly negative: boolean;
  readonly kaleidoscope: boolean;
  /**
   * Shimmer's Animate switch (author, 2026-11-28). `true`: the shimmer strength follows the same
   * wave as the other effects, between 0 and the value set, over a fixed per-block pattern.
   * `false`: the strength stays at the value set (each block keeps a fixed contrast). Unset:
   * each block's own sine moves whenever shimmer is on, at its own rate (the dev viewer).
   */
  readonly shimmer?: boolean;
  /** Cycles per second for all animated effects. */
  readonly hz: number;
  /** Phase per effect in radians (design (b), 2026-11-27); missing ones use ANIMATION_PHASES. */
  readonly phases?: AnimationPhases;
}

export const NO_ANIMATION: AnimationSpec = { dream: false, negative: false, kaleidoscope: false, hz: ANIMATION_HZ_DEFAULT };

const clampHz = (hz: number): number => Math.min(ANIMATION_HZ_MAX, Math.max(ANIMATION_HZ_MIN, hz));
const phaseOf = (anim: AnimationSpec, e: AnimatedEffect): number => anim.phases?.[e] ?? ANIMATION_PHASES[e];

/** The same phase for every effect: what the Sync button sets (design (c), 2026-11-27). */
export function syncPhases(phase: number): Required<{ [K in AnimatedEffect]: number }> {
  return { dream: phase, negative: phase, kaleidoscope: phase, shimmer: phase };
}

/** The settings to compose at time t: animated values follow the wave, the rest are the user's. */
export function animateSettings(user: EffectSettings, anim: AnimationSpec, timeSec: number): EffectSettings {
  if (!Number.isFinite(anim.hz)) throw new RangeError(`hz must be finite, got ${anim.hz}`);
  if (!Number.isFinite(timeSec)) throw new RangeError(`time must be finite, got ${timeSec}`);
  if (!anim.dream && !anim.negative && !anim.kaleidoscope && anim.shimmer !== true) return user;
  const hz = clampHz(anim.hz);
  const wave = (v: number, e: AnimatedEffect): number => (v * (1 - Math.cos(2 * Math.PI * hz * timeSec + phaseOf(anim, e)))) / 2;
  return {
    ...user,
    lambda: anim.dream ? wave(user.lambda, "dream") : user.lambda,
    negative: anim.negative ? wave(user.negative, "negative") : user.negative,
    ...(anim.kaleidoscope ? { kaleidoscopeAmount: wave(user.kaleidoscopeAmount ?? 1, "kaleidoscope") } : {}),
    // An animated shimmer moves its strength on the same wave as the other effects (author,
    // 2026-11-28). Each block keeps its own fixed contrast offset, a·sin(φ_block), so the pattern
    // stays put and breathes: hz 0 removes the per-block sine's own motion.
    shimmer: anim.shimmer === true ? { ...user.shimmer, amplitude: wave(user.shimmer.amplitude, "shimmer"), hz: 0 } : user.shimmer,
  };
}

/**
 * The time to give shimmer (the `timeSec` of composeSO): 0 when its Animate is off (the pattern
 * is frozen) or on (the strength moves, the pattern does not, so time does not matter), and the
 * effects clock when unset (the dev viewer's own-rate shimmer).
 */
export function shimmerTime(anim: AnimationSpec, timeSec: number): number {
  return anim.shimmer === undefined ? timeSec : 0;
}

/** True when the viewer must request animation frames: something moves and reduced motion is off. */
export function needsFrames(settings: { readonly shimmer: { readonly on: boolean } }, anim: AnimationSpec, reducedMotion: boolean): boolean {
  if (reducedMotion) return false;
  return (settings.shimmer.on && anim.shimmer !== false) || anim.dream || anim.negative || anim.kaleidoscope;
}
