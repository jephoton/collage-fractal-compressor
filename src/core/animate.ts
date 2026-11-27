/**
 * Animated effects (product-ui R4b; design D11; decision 0012). Pure.
 *
 * Dream (lambda), detail negative (t) and the kaleidoscope amount (alpha) can each move by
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

/** Phase offsets: a third of a cycle apart. */
export const ANIMATION_PHASES = {
  dream: 0,
  negative: (2 * Math.PI) / 3,
  kaleidoscope: (4 * Math.PI) / 3,
} as const;

export interface AnimationSpec {
  readonly dream: boolean;
  readonly negative: boolean;
  readonly kaleidoscope: boolean;
  /** Cycles per second for all animated effects. */
  readonly hz: number;
}

export const NO_ANIMATION: AnimationSpec = { dream: false, negative: false, kaleidoscope: false, hz: ANIMATION_HZ_DEFAULT };

/** The settings to compose at time t: animated values follow the wave, the rest are the user's. */
export function animateSettings(user: EffectSettings, anim: AnimationSpec, timeSec: number): EffectSettings {
  if (!Number.isFinite(anim.hz)) throw new RangeError(`hz must be finite, got ${anim.hz}`);
  if (!Number.isFinite(timeSec)) throw new RangeError(`time must be finite, got ${timeSec}`);
  if (!anim.dream && !anim.negative && !anim.kaleidoscope) return user;
  const hz = Math.min(ANIMATION_HZ_MAX, Math.max(ANIMATION_HZ_MIN, anim.hz));
  const wave = (v: number, phi: number): number => (v * (1 - Math.cos(2 * Math.PI * hz * timeSec + phi))) / 2;
  return {
    ...user,
    lambda: anim.dream ? wave(user.lambda, ANIMATION_PHASES.dream) : user.lambda,
    negative: anim.negative ? wave(user.negative, ANIMATION_PHASES.negative) : user.negative,
    ...(anim.kaleidoscope
      ? { kaleidoscopeAmount: wave(user.kaleidoscopeAmount ?? 1, ANIMATION_PHASES.kaleidoscope) }
      : {}),
  };
}

/** True when the viewer must request animation frames: something moves and reduced motion is off. */
export function needsFrames(settings: { readonly shimmer: { readonly on: boolean } }, anim: AnimationSpec, reducedMotion: boolean): boolean {
  if (reducedMotion) return false;
  return settings.shimmer.on || anim.dream || anim.negative || anim.kaleidoscope;
}
