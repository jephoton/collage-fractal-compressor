/**
 * Centred-moment fit, in f64 and as an f32 mirror of the shader (gpu-encoder
 * spec, design D3, R8). Pure; no WebGPU.
 *
 * With ā = Sa/n, b̄ = Sb/n, a′ = a − ā, b′ = b − b̄:
 *   Saa_c = Σa′², Sbb_c = Σb′², Sab_c = Σa′b′ (= Σa′b since Σa′ = 0)
 *   s*  = Sab_c / Saa_c               (flat domain, Saa_c = 0: s* = 0)
 *   sQ  = quantiseS(s*)               (clamp ±sMax, round, as fit.ts)
 *   o_g = b̄ − s·ā  (s dequantised)    oQ = quantiseO(o_g)
 *   δ   = s·ā + o − b̄                (o dequantised; the o-rounding residual)
 *   E   = Sbb_c − 2·s·Sab_c + s²·Saa_c + n·δ²
 * This equals fit.ts's errorAt at the quantised (s, o) mathematically; only the
 * evaluation order differs, which avoids f32 cancellation of ~4e6-sized terms.
 *
 * f32 mirror: every arithmetic operation is wrapped in Math.fround, with no
 * fused multiply-add (WGSL permits fma contraction; the oracle tolerance in
 * design D6 absorbs that). Rounding is floor(x + 0.5), never round().
 *
 * ORDER OF OPERATIONS for the shader (task 8) to follow:
 *   Pre-passes (stats.wgsl), pixel j = 0..63 in raster order of the 8x8 block:
 *     mean  = (Σ x_j, accumulated in j order) / n
 *     x'_j  = x_j - mean
 *     Saa_c / Sbb_c = Σ (x'_j * x'_j), accumulated in j order
 *   Search kernel, per (domain, iso k):
 *     Sab_c = Σ_{j=0..63} (a'_j * bCopies[k*64 + j]), accumulated in j order,
 *             starting from 0, each product rounded then added.
 *   Then fitFromCentredStatsF32 below, step by step.
 */

import { DEFAULT_QUANT, dequantiseO, dequantiseS, quantiseO, quantiseS, type QuantParams } from "../core/fit";

const f = Math.fround;

/** Centred statistics of one (a, b) pairing. */
export interface CentredStats {
  readonly n: number;
  readonly meanA: number;
  readonly meanB: number;
  readonly saaC: number;
  readonly sbbC: number;
  readonly sabC: number;
}

export interface CentredFit {
  /** Unquantised s* (0 for a flat domain). */
  readonly sStar: number;
  readonly sQ: number;
  readonly s: number;
  /** o solved for the quantised s, before quantising. */
  readonly oGiven: number;
  readonly oQ: number;
  readonly o: number;
  /** δ = s·ā + o − b̄. */
  readonly delta: number;
  /** Error E at the quantised (s, o), centred form. */
  readonly error: number;
}

/** f64 centred statistics from two equal-length pixel arrays. */
export function centredStats(a: ArrayLike<number>, b: ArrayLike<number>): CentredStats {
  if (a.length !== b.length) throw new RangeError(`length mismatch ${a.length} != ${b.length}`);
  const n = a.length;
  let sa = 0, sb = 0;
  for (let i = 0; i < n; i++) {
    sa += a[i]!;
    sb += b[i]!;
  }
  const meanA = sa / n;
  const meanB = sb / n;
  let saaC = 0, sbbC = 0, sabC = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i]! - meanA;
    const db = b[i]! - meanB;
    saaC += da * da;
    sbbC += db * db;
    sabC += da * db;
  }
  return { n, meanA, meanB, saaC, sbbC, sabC };
}

/** Centred error at any real (s, o). */
export function centredErrorAt(st: CentredStats, s: number, o: number): number {
  const delta = s * st.meanA + o - st.meanB;
  return st.sbbC - 2 * s * st.sabC + s * s * st.saaC + st.n * delta * delta;
}

/** f64 centred fit from precomputed statistics. */
export function fitFromCentredStats(st: CentredStats, q: QuantParams = DEFAULT_QUANT): CentredFit {
  const sStar = st.saaC === 0 ? 0 : st.sabC / st.saaC;
  const sq = quantiseS(sStar, q);
  const oGiven = st.meanB - sq.value * st.meanA;
  const oq = quantiseO(oGiven, q);
  const delta = sq.value * st.meanA + oq.value - st.meanB;
  const error = centredErrorAt(st, sq.value, oq.value);
  return { sStar, sQ: sq.code, s: sq.value, oGiven, oQ: oq.code, o: oq.value, delta, error };
}

/** f64 centred fit from pixel arrays. */
export function fitCentred(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  q: QuantParams = DEFAULT_QUANT,
): CentredFit {
  return fitFromCentredStats(centredStats(a, b), q);
}

// ---------------------------------------------------------------------------
// f32 mirror
// ---------------------------------------------------------------------------

/** f32 centred statistics, accumulated in pixel order j = 0..n-1. */
export function centredStatsF32(a: ArrayLike<number>, b: ArrayLike<number>): CentredStats {
  if (a.length !== b.length) throw new RangeError(`length mismatch ${a.length} != ${b.length}`);
  const n = a.length;
  let sa = 0, sb = 0;
  for (let i = 0; i < n; i++) {
    sa = f(sa + f(a[i]!));
    sb = f(sb + f(b[i]!));
  }
  const meanA = f(sa / n);
  const meanB = f(sb / n);
  let saaC = 0, sbbC = 0, sabC = 0;
  for (let i = 0; i < n; i++) {
    const da = f(f(a[i]!) - meanA);
    const db = f(f(b[i]!) - meanB);
    saaC = f(saaC + f(da * da));
    sbbC = f(sbbC + f(db * db));
    sabC = f(sabC + f(da * db));
  }
  return { n, meanA, meanB, saaC, sbbC, sabC };
}

function quantCodeF32(x: number, absMax: number, levels: number): number {
  const am = f(absMax);
  const lo = f(-am);
  const clamped = x < lo ? lo : x > am ? am : x;
  const t = f(f(clamped + am) / f(2 * am));
  return Math.floor(f(f(t * levels) + 0.5));
}

function dequantF32(code: number, absMax: number, levels: number): number {
  const am = f(absMax);
  return f(f(f(code / levels) * f(2 * am)) - am);
}

/** f32 mirror of fitFromCentredStats; stats must already be f32 values. */
export function fitFromCentredStatsF32(st: CentredStats, q: QuantParams = DEFAULT_QUANT): CentredFit {
  const sLevels = (1 << q.sBits) - 1;
  const oLevels = (1 << q.oBits) - 1;
  const n = st.n;
  const sStar = st.saaC === 0 ? 0 : f(st.sabC / st.saaC);
  const sQ = quantCodeF32(sStar, q.sMax, sLevels);
  const s = dequantF32(sQ, q.sMax, sLevels);
  const oGiven = f(st.meanB - f(s * st.meanA));
  const oQ = quantCodeF32(oGiven, q.oAbsMax, oLevels);
  const o = dequantF32(oQ, q.oAbsMax, oLevels);
  const delta = f(f(f(s * st.meanA) + o) - st.meanB);
  // E = Sbb_c - 2 s Sab_c + s^2 Saa_c + n delta^2, left to right.
  const t1 = f(st.sbbC - f(f(2 * s) * st.sabC));
  const t2 = f(t1 + f(f(s * s) * st.saaC));
  const error = f(t2 + f(n * f(delta * delta)));
  return { sStar, sQ, s, oGiven, oQ, o, delta, error };
}

/** f32 centred fit from pixel arrays. */
export function fitCentredF32(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  q: QuantParams = DEFAULT_QUANT,
): CentredFit {
  return fitFromCentredStatsF32(centredStatsF32(a, b), q);
}

// ---------------------------------------------------------------------------
// Raw-moment f32 (documents why D3 exists; not used by the encoder)
// ---------------------------------------------------------------------------

/**
 * fit.ts's arithmetic with every operation rounded to f32: raw moments,
 * closed form, and E = s²Σa² + n·o² + Σb² + 2·s·o·Σa − 2·s·Σab − 2·o·Σb.
 * Returns the codes it chose and its f32 estimate of E.
 */
export function fitRawF32(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  q: QuantParams = DEFAULT_QUANT,
): { sQ: number; oQ: number; error: number } {
  const n = a.length;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < n; i++) {
    const ai = f(a[i]!), bi = f(b[i]!);
    sa = f(sa + ai);
    sb = f(sb + bi);
    saa = f(saa + f(ai * ai));
    sbb = f(sbb + f(bi * bi));
    sab = f(sab + f(ai * bi));
  }
  const denom = f(f(n * saa) - f(sa * sa));
  const sStar = denom === 0 ? 0 : f(f(f(n * sab) - f(sa * sb)) / denom);
  const sLevels = (1 << q.sBits) - 1;
  const oLevels = (1 << q.oBits) - 1;
  const sQ = quantCodeF32(sStar, q.sMax, sLevels);
  const s = dequantF32(sQ, q.sMax, sLevels);
  const oGiven = f(f(sb - f(s * sa)) / n);
  const oQ = quantCodeF32(oGiven, q.oAbsMax, oLevels);
  const o = dequantF32(oQ, q.oAbsMax, oLevels);
  let e = f(f(f(s * s) * saa) + f(f(n * o) * o));
  e = f(e + sbb);
  e = f(e + f(f(f(2 * s) * o) * sa));
  e = f(e - f(f(2 * s) * sab));
  e = f(e - f(f(2 * o) * sb));
  return { sQ, oQ, error: e };
}

/** Exact f64 error Σ(s·a + o − b)² at given codes, direct from pixels. */
export function directErrorAtCodes(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  sQ: number,
  oQ: number,
  q: QuantParams = DEFAULT_QUANT,
): number {
  const s = dequantiseS(sQ, q);
  const o = dequantiseO(oQ, q);
  let e = 0;
  for (let i = 0; i < a.length; i++) {
    const r = s * a[i]! + o - b[i]!;
    e += r * r;
  }
  return e;
}

// ---------------------------------------------------------------------------
// Error bound ε for the f32 estimate (design D11)
// ---------------------------------------------------------------------------
//
// History (task 4, first attempt): the claim "|E_f32 − E_f64| ≤ 1e-6·E + 1e-3"
// was false. On 20 000 random pairs, 8 454 had an f32 error more than 1e-3
// absolute from the f64 value, up to about 0.63 grey². That measurement is why
// the GPU returns four finalists and the host re-ranks them in f64 (D11).

/** Unit roundoff of f32: 2^-24. */
export const U = 2 ** -24;
/** Pixels per 8x8 block; other sizes pass `size` to `epsilonTerms` / `epsilonBound`. */
export const N_PIX = 64;
/** Safety factor on the first-order bound (design D11). Do not raise silently. */
export const SAFETY = 2;

/** γₖ = k·u / (1 − k·u): standard bound on k accumulated roundings. */
export function gamma(k: number): number {
  return (k * U) / (1 - k * U);
}

export interface EpsilonInput {
  /** Largest Saa_c over all domains of the image (f64, host). */
  readonly saaMax: number;
  /** This range block's Sbb_c (f64, host). */
  readonly sbbC: number;
  /** f32 estimate the relative term is applied to (the 4th finalist's). */
  readonly est: number;
}

export interface EpsilonBound {
  /** Absolute part ε₀(A, B). */
  readonly eps0: number;
  /** Relative part ρ. */
  readonly rho: number;
  /** ε = ε₀ + ρ·est. */
  readonly eps: number;
}

/** Intermediate error terms of D11, exported so tests and the docs can name them. */
export function epsilonTerms(saaMax: number, sbbC: number, q: QuantParams = DEFAULT_QUANT, size = 8) {
  const n = size * size;
  const oLevels = (1 << q.oBits) - 1;
  const deltaHat = q.oAbsMax / oLevels; // δ̂: half the o step, ≈ 2.008
  const mu = gamma(n + 1) * 255; // μ: error of an f32 mean of 64 pixels
  const root = Math.sqrt(saaMax * sbbC); // Cauchy-Schwarz bound on |Sab_c|
  const dS = gamma(n + 2) * root + n * mu * mu; // ΔS
  const dA = gamma(n + 2) * saaMax + n * mu * mu; // ΔA
  const dB = gamma(n + 2) * sbbC + n * mu * mu; // ΔB
  const dDelta = (1 + q.sMax) * mu + 4 * U * 510; // Δδ
  return { n, deltaHat, mu, root, dS, dA, dB, dDelta };
}

/**
 * ε bound of design D11: ε = ε₀(A, B) + ρ·est, A = Saa_max, B = Sbb_c.
 * Monotone in saaMax, sbbC and est (est ≥ 0).
 */
export function epsilonBound(inp: EpsilonInput, q: QuantParams = DEFAULT_QUANT, size = 8): EpsilonBound {
  const { saaMax: A, sbbC: B, est } = inp;
  const { n, deltaHat, root, dS, dA, dB, dDelta } = epsilonTerms(A, B, q, size);
  const sMax = q.sMax;
  const eps0 =
    SAFETY *
    (dB +
      2 * sMax * dS +
      sMax * sMax * dA + // propagated statistics error
      gamma(6) * (B + 2 * sMax * root + sMax * sMax * A + n * deltaHat * deltaHat) + // 4-term sum rounding
      2 * n * deltaHat * dDelta); // rounding of δ inside n·δ²
  const rho = SAFETY * gamma(6);
  return { eps0, rho, eps: eps0 + rho * est };
}

export interface FlipStats {
  readonly total: number;
  /** Pairs where the f32 and f64 paths chose different s or o codes. */
  readonly flips: number;
  readonly sFlips: number;
  readonly oFlips: number;
  /** Largest |E_exact(f32 codes) − E_exact(f64 codes)| over flipped pairs (grey²). */
  readonly maxErrDiff: number;
}

/**
 * Test helper for assumption A1 (D11): how often the f32 centred fit picks
 * different codes from the f64 fit, and how much exact error that costs.
 */
export function flipStats(
  pairs: Iterable<{ a: ArrayLike<number>; b: ArrayLike<number> }>,
  q: QuantParams = DEFAULT_QUANT,
): FlipStats {
  let total = 0, flips = 0, sFlips = 0, oFlips = 0, maxErrDiff = 0;
  for (const { a, b } of pairs) {
    total++;
    const g = fitCentredF32(a, b, q);
    const r = fitCentred(a, b, q);
    if (g.sQ !== r.sQ) sFlips++;
    if (g.oQ !== r.oQ) oFlips++;
    if (g.sQ !== r.sQ || g.oQ !== r.oQ) {
      flips++;
      const d = Math.abs(directErrorAtCodes(a, b, g.sQ, g.oQ, q) - directErrorAtCodes(a, b, r.sQ, r.oQ, q));
      if (d > maxErrDiff) maxErrDiff = d;
    }
  }
  return { total, flips, sFlips, oFlips, maxErrDiff };
}
