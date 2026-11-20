/**
 * Least-squares brightness fit, quantisation, and error (core-codec spec, R4;
 * brief §5.2).
 *
 * For range pixels b_i and shrunk-and-transformed domain pixels a_i (n each),
 * minimise E = Sum (s*a_i + o - b_i)^2. The closed form uses only the moments
 *   n, Sa = Sum a, Sb = Sum b, Saa = Sum a^2, Sbb = Sum b^2, Sab = Sum a*b.
 * Sa, Saa depend only on the domain; Sb, Sbb only on the range; only Sab
 * depends on the pairing, so the encoder keeps it in the inner loop (brief §5.2).
 *
 * The reported error uses the QUANTISED, CLAMPED s and o (R4.3), because that is
 * what the decoder will actually use.
 */

export interface Moments {
  readonly n: number;
  readonly sa: number;
  readonly sb: number;
  readonly saa: number;
  readonly sbb: number;
  readonly sab: number;
}

export interface QuantParams {
  /** Max |s|; strictly < 1 to guarantee a contraction (brief §5.1). */
  readonly sMax: number;
  /** Number of quantisation bits for s (codes 0 .. 2^sBits - 1). */
  readonly sBits: number;
  /** Number of quantisation bits for o. */
  readonly oBits: number;
  /** Offset range: o is quantised over [-oAbsMax, +oAbsMax]. */
  readonly oAbsMax: number;
}

export const DEFAULT_QUANT: QuantParams = {
  sMax: 1 - 1 / 256, // just under 1
  sBits: 5,
  oBits: 7,
  oAbsMax: 255,
};

export interface FitResult {
  /** Integer code for s, in [0, 2^sBits - 1]. */
  readonly sQ: number;
  /** Integer code for o, in [0, 2^oBits - 1]. */
  readonly oQ: number;
  /** Dequantised s actually used (|s| <= sMax). */
  readonly s: number;
  /** Dequantised o actually used. */
  readonly o: number;
  /** Error E at the quantised (s, o). */
  readonly error: number;
}

/** Moments from explicit pixel arrays (used by tests and small call sites). */
export function momentsOf(a: Float32Array, b: Float32Array): Moments {
  if (a.length !== b.length) throw new RangeError(`length mismatch ${a.length} != ${b.length}`);
  const n = a.length;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < n; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    sa += ai;
    sb += bi;
    saa += ai * ai;
    sbb += bi * bi;
    sab += ai * bi;
  }
  return { n, sa, sb, saa, sbb, sab };
}

/** Unquantised closed-form optimum (s*, o*). Flat domain -> s=0, o=mean(b). */
export function closedForm(m: Moments): { s: number; o: number } {
  const { n, sa, sb, saa, sab } = m;
  const denom = n * saa - sa * sa;
  if (denom === 0) {
    // Domain is constant: no contrast information. Best fit is a flat block.
    return { s: 0, o: sb / n };
  }
  const s = (n * sab - sa * sb) / denom;
  const o = (sb - s * sa) / n;
  return { s, o };
}

/** Evaluate E = Sum (s*a + o - b)^2 from moments, for any real s, o. */
export function errorAt(m: Moments, s: number, o: number): number {
  const { n, sa, sb, saa, sbb, sab } = m;
  // E = s^2 Saa + n o^2 + Sbb + 2 s o Sa - 2 s Sab - 2 o Sb
  return (
    s * s * saa +
    n * o * o +
    sbb +
    2 * s * o * sa -
    2 * s * sab -
    2 * o * sb
  );
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Number of integer codes for s (codes 0 .. sLevels). */
function sLevels(q: QuantParams): number {
  return (1 << q.sBits) - 1;
}

/** Number of integer codes for o. */
function oLevels(q: QuantParams): number {
  return (1 << q.oBits) - 1;
}

/** Dequantise an s code back to a value in [-sMax, sMax]. Inverse of quantiseS. */
export function dequantiseS(code: number, q: QuantParams): number {
  return (code / sLevels(q)) * (2 * q.sMax) - q.sMax;
}

/** Dequantise an o code back to a value in [-oAbsMax, oAbsMax]. Inverse of quantiseO. */
export function dequantiseO(code: number, q: QuantParams): number {
  return (code / oLevels(q)) * (2 * q.oAbsMax) - q.oAbsMax;
}

/** Quantise s in [-sMax, sMax] to an integer code and back (via dequantiseS). */
export function quantiseS(s: number, q: QuantParams): { code: number; value: number } {
  const clamped = clamp(s, -q.sMax, q.sMax);
  const t = (clamped + q.sMax) / (2 * q.sMax); // in [0, 1]
  const code = Math.round(t * sLevels(q));
  return { code, value: dequantiseS(code, q) };
}

/** Quantise o in [-oAbsMax, oAbsMax] to an integer code and back (via dequantiseO). */
export function quantiseO(o: number, q: QuantParams): { code: number; value: number } {
  const clamped = clamp(o, -q.oAbsMax, q.oAbsMax);
  const t = (clamped + q.oAbsMax) / (2 * q.oAbsMax);
  const code = Math.round(t * oLevels(q));
  return { code, value: dequantiseO(code, q) };
}

/**
 * Full fit: closed-form optimum, then quantise/clamp s and o, then report the
 * error at the quantised values (R4.1-R4.3, R4.6).
 */
export function fit(m: Moments, q: QuantParams = DEFAULT_QUANT): FitResult {
  const { s: sStar } = closedForm(m);
  const sq = quantiseS(sStar, q);
  // Re-solve o for the quantised s so the offset compensates for s rounding:
  // o* given a fixed s is (Sb - s Sa) / n.
  const oGivenS = (m.sb - sq.value * m.sa) / m.n;
  const oq = quantiseO(oGivenS, q);
  const error = errorAt(m, sq.value, oq.value);
  return { sQ: sq.code, oQ: oq.code, s: sq.value, o: oq.value, error };
}
