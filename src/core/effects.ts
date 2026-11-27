import type { Plane } from "./image";
import { compose, type Isometry } from "./isometry";
import type { RealTransform } from "./realdecode";
import { shimmerScale } from "./shimmer";

// Spec: .kiro/specs/effects (R1 to R3, design D3 and D4).
// Pure, deterministic contrast maps and the mean-preserving offset helper.

/**
 * Dream (lambda >= 0) and abstraction (lambda < 0) contrast map.
 * s is clamped to [-sMax, sMax] first. Dream pushes |s| towards sMax,
 * keeping the sign (sign(0) = 0, so flat blocks stay flat); abstraction
 * scales s by (1 + lambda).
 */
export function contrastScale(s: number, lambda: number, sMax: number): number {
  if (!Number.isFinite(lambda) || lambda < -1 || lambda > 1) {
    throw new RangeError(`lambda must be finite and in [-1, 1], got ${lambda}`);
  }
  if (!Number.isFinite(sMax) || sMax <= 0 || sMax >= 1) {
    throw new RangeError(`sMax must be finite and in (0, 1), got ${sMax}`);
  }
  const c = Math.min(sMax, Math.max(-sMax, s));
  if (lambda < 0) return c * (1 + lambda);
  const sign = c > 0 ? 1 : c < 0 ? -1 : 0;
  const a = Math.abs(c);
  return sign * (a + lambda * (sMax - a));
}

/** Detail negative: s * (1 - 2t), t in [0, 1]. t = 0.5 flattens, t = 1 inverts. */
export function negativeScale(s: number, t: number): number {
  if (!Number.isFinite(t) || t < 0 || t > 1) {
    throw new RangeError(`t must be finite and in [0, 1], got ${t}`);
  }
  if (t === 0) return s;
  if (t === 1) return -s;
  return s * (1 - 2 * t);
}

/** Offset that keeps the block mean when contrast changes from s to s2 (mu = domain mean). */
export function retargetOffset(o: number, s: number, s2: number, mu: number): number {
  return o + (s - s2) * mu;
}

/**
 * Mean of the source plane over each transform's domain (dx, dy, 2*size, 2*size),
 * in transform order. Accumulates in f64, returns f32.
 */
export function domainMeans(ts: readonly RealTransform[], source: Plane): Float32Array {
  const out = new Float32Array(ts.length);
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]!;
    const side = 2 * t.size;
    if (
      t.dx < 0 ||
      t.dy < 0 ||
      t.dx + side > source.width ||
      t.dy + side > source.height
    ) {
      throw new RangeError(
        `transform ${i}: domain (${t.dx}, ${t.dy}, ${side}x${side}) leaves the ${source.width}x${source.height} source`,
      );
    }
    let sum = 0;
    for (let y = t.dy; y < t.dy + side; y++) {
      const row = y * source.width;
      for (let x = t.dx; x < t.dx + side; x++) sum += source.data[row + x]!;
    }
    out[i] = sum / (side * side);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Composition, flags, defaults and controls (design D2, D4, D9).
// ---------------------------------------------------------------------------

export type EffectId = "dream" | "abstraction" | "negative" | "kaleidoscope" | "shimmer";
export const EFFECT_IDS: readonly EffectId[] = ["dream", "abstraction", "negative", "kaleidoscope", "shimmer"];
export type EffectFlags = Readonly<Record<EffectId, boolean>>;
/** One switch per effect; set one to false to disable it everywhere (D9). */
export const EFFECTS_ENABLED: EffectFlags = {
  dream: true,
  abstraction: true,
  negative: true,
  kaleidoscope: true,
  shimmer: true,
};

export interface ShimmerSettings {
  readonly on: boolean;
  readonly amplitude: number;
  readonly hz: number;
  readonly seed: number;
}

export interface EffectSettings {
  /** [-1, 1]: > 0 dream, < 0 abstraction. */
  readonly lambda: number;
  /** Detail negative t in [0, 1]. */
  readonly negative: number;
  /** Extra isometry composed onto every block; 0 = off. */
  readonly kaleidoscope: Isometry;
  /**
   * Fraction of blocks that use the kaleidoscope isometry, in [0, 1] (product-ui D11). Blocks
   * switch in a fixed seeded order, so the effect spreads as the amount grows. Default 1 (all).
   */
  readonly kaleidoscopeAmount?: number;
  readonly shimmer: ShimmerSettings;
}

export const DEFAULT_SETTINGS: EffectSettings = {
  lambda: 0,
  negative: 0,
  kaleidoscope: 0,
  shimmer: { on: false, amplitude: 0.5, hz: 0.5, seed: 1 },
};

function validateSettings(s: EffectSettings): void {
  if (!Number.isFinite(s.lambda) || s.lambda < -1 || s.lambda > 1) {
    throw new RangeError(`lambda must be finite and in [-1, 1], got ${s.lambda}`);
  }
  if (!Number.isFinite(s.negative) || s.negative < 0 || s.negative > 1) {
    throw new RangeError(`negative must be finite and in [0, 1], got ${s.negative}`);
  }
  if (!Number.isInteger(s.kaleidoscope) || s.kaleidoscope < 0 || s.kaleidoscope > 7) {
    throw new RangeError(`kaleidoscope must be an integer in [0, 7], got ${s.kaleidoscope}`);
  }
  const amount = s.kaleidoscopeAmount ?? 1;
  if (!Number.isFinite(amount) || amount < 0 || amount > 1) {
    throw new RangeError(`kaleidoscopeAmount must be finite and in [0, 1], got ${s.kaleidoscopeAmount}`);
  }
  const m = s.shimmer;
  if (!Number.isFinite(m.amplitude) || m.amplitude < 0 || m.amplitude > 1) {
    throw new RangeError(`shimmer amplitude must be finite and in [0, 1], got ${m.amplitude}`);
  }
  if (!Number.isFinite(m.hz) || m.hz < 0) {
    throw new RangeError(`shimmer hz must be finite and >= 0, got ${m.hz}`);
  }
}

/**
 * Per-block s and o after dream/abstraction, negative and shimmer, interleaved
 * [s0, o0, s1, o1, ...] in f32. One retarget from the original (o, s) to the final s
 * (the chained retargets telescope to the same value). Disabled effects are neutral.
 */
export function composeSO(
  ts: readonly RealTransform[],
  means: Float32Array,
  settings: EffectSettings,
  timeSec: number,
  sMax: number,
  enabled: EffectFlags = EFFECTS_ENABLED,
): Float32Array {
  if (means.length !== ts.length) {
    throw new RangeError(`means length ${means.length} differs from transform count ${ts.length}`);
  }
  validateSettings(settings);
  let lambda = settings.lambda;
  if (!enabled.dream) lambda = Math.min(lambda, 0);
  if (!enabled.abstraction) lambda = Math.max(lambda, 0);
  const neg = enabled.negative ? settings.negative : 0;
  const sh = settings.shimmer;
  const shimmerOn = enabled.shimmer && sh.on;
  const out = new Float32Array(2 * ts.length);
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]!;
    const s0 = Math.min(sMax, Math.max(-sMax, t.s));
    const s1 = contrastScale(s0, lambda, sMax);
    const s2 = negativeScale(s1, neg);
    const s3 = shimmerOn
      ? Math.min(sMax, Math.max(-sMax, s2 * shimmerScale(i, timeSec, sh.amplitude, sh.hz, sh.seed)))
      : s2;
    out[2 * i] = s3;
    out[2 * i + 1] = retargetOffset(t.o, s0, s3, means[i]!);
  }
  return out;
}

/** Isometry words iso' = compose(e, iso) with e the kaleidoscope isometry (0 when disabled). */
export function composeIsos(
  ts: readonly RealTransform[],
  settings: EffectSettings,
  enabled: EffectFlags = EFFECTS_ENABLED,
): Uint8Array {
  validateSettings(settings);
  const e = enabled.kaleidoscope ? settings.kaleidoscope : 0;
  const n = ts.length;
  const out = new Uint8Array(n);
  // Amount alpha (product-ui D11): block i switches when its seeded rank is below floor(alpha * N),
  // so raising alpha only adds blocks. The 1e-9 guard keeps (N - 1) / N * N from rounding down.
  const amount = settings.kaleidoscopeAmount ?? 1;
  const count = Math.floor(amount * n + 1e-9);
  const rank = count >= n ? null : blockRank(n);
  for (let i = 0; i < n; i++) {
    const iso = ts[i]!.iso;
    out[i] = rank === null || rank[i]! < count ? compose(e, iso) : iso;
  }
  return out;
}

/** Seed of the kaleidoscope spreading order; fixed so every device spreads the same way. */
const KALEIDOSCOPE_SEED = 0x6b616c65;
const rankCache = new Map<number, Uint32Array>();

/** rank[i] = position of block i in a seeded random order of 0..n-1 (Fisher-Yates, mulberry32). */
function blockRank(n: number): Uint32Array {
  let r = rankCache.get(n);
  if (r) return r;
  const order = Uint32Array.from({ length: n }, (_, i) => i);
  let a = KALEIDOSCOPE_SEED >>> 0;
  const rnd = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  r = new Uint32Array(n);
  for (let k = 0; k < n; k++) r[order[k]!] = k;
  if (rankCache.size > 16) rankCache.clear();
  rankCache.set(n, r);
  return r;
}

/** Range of the dream control's lambda: abstraction off removes the negative half, dream off the positive. */
export function dreamRange(enabled: EffectFlags = EFFECTS_ENABLED): readonly [number, number] {
  return [enabled.abstraction ? -1 : 0, enabled.dream ? 1 : 0];
}

export interface ControlSpec {
  readonly id: EffectId;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly default: number;
}

/** The controls the viewer builds, one per enabled effect, in EFFECT_IDS order. */
export function controlsFor(enabled: EffectFlags = EFFECTS_ENABLED): readonly ControlSpec[] {
  const [dMin, dMax] = dreamRange(enabled);
  const all: Record<EffectId, ControlSpec> = {
    dream: { id: "dream", label: "Dream", min: dMin, max: dMax, step: 0.01, default: 0 },
    abstraction: { id: "abstraction", label: "Abstraction", min: -1, max: 0, step: 0.01, default: 0 },
    negative: { id: "negative", label: "Detail negative", min: 0, max: 1, step: 0.01, default: 0 },
    kaleidoscope: { id: "kaleidoscope", label: "Kaleidoscope", min: 0, max: 7, step: 1, default: 4 },
    shimmer: { id: "shimmer", label: "Shimmer", min: 0, max: 1, step: 0.01, default: 0.5 },
  };
  return EFFECT_IDS.filter((id) => enabled[id]).map((id) => all[id]);
}