/**
 * Plain CPU reference implementations, in float64, written for readability
 * rather than speed. The GPU results are compared against these.
 */

export interface RefStats {
  n: number;
  mean: number;
  variance: number;
  min: number;
  max: number;
  exceedances: number;
  firstExceedance: number | null;
}

/** Two-pass mean / population variance, plus min, max and redline exceedances. */
export function refStats(x: ArrayLike<number>, lo = -Infinity, hi = Infinity): RefStats {
  const n = x.length;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  let exceedances = 0;
  let firstExceedance: number | null = null;
  for (let i = 0; i < n; i++) {
    sum += x[i];
    min = Math.min(min, x[i]);
    max = Math.max(max, x[i]);
    if (x[i] < lo || x[i] > hi) {
      exceedances++;
      if (firstExceedance === null) firstExceedance = i;
    }
  }
  const mean = n ? sum / n : 0;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (x[i] - mean) ** 2;
  return { n, mean, variance: n ? ss / n : 0, min, max, exceedances, firstExceedance };
}

/** Same bucket rule as decimate.wgsl: bucket b covers [floor(b·n/B), floor((b+1)·n/B)), at least one sample. */
export function refDecimate(x: ArrayLike<number>, buckets: number): Array<[number, number]> {
  const n = x.length;
  const out: Array<[number, number]> = [];
  for (let b = 0; b < buckets; b++) {
    const lo = Math.floor((b * n) / buckets);
    const hi = Math.min(Math.max(Math.floor(((b + 1) * n) / buckets), lo + 1), n);
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = lo; i < hi; i++) {
      mn = Math.min(mn, x[i]);
      mx = Math.max(mx, x[i]);
    }
    out.push([mn, mx]);
  }
  return out;
}

/**
 * Textbook O(N²) DFT, one-sided amplitude spectrum with the same scaling as fft.wgsl:
 *   A[k] = c_k · |Σ x[i]·w[i]·e^(−2πi·k·i/N)| / Σw,   c_k = 1 for k = 0 and N/2, else 2
 */
export function refAmplitudeSpectrum(x: ArrayLike<number>, w: ArrayLike<number>): Float64Array {
  const N = x.length;
  const wsum = Array.from(w).reduce((a, b) => a + b, 0);
  const out = new Float64Array(N / 2 + 1);
  for (let k = 0; k <= N / 2; k++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < N; i++) {
      const phi = (-2 * Math.PI * k * i) / N;
      re += x[i] * w[i] * Math.cos(phi);
      im += x[i] * w[i] * Math.sin(phi);
    }
    const c = k === 0 || k === N / 2 ? 1 : 2;
    out[k] = (c * Math.hypot(re, im)) / wsum;
  }
  return out;
}

/** The naive one-pass variance E[x²] − E[x]², evaluated the way float32 hardware would. */
export function naiveFloat32Variance(x: ArrayLike<number>): number {
  const f = Math.fround;
  let s = f(0);
  let s2 = f(0);
  for (let i = 0; i < x.length; i++) {
    s = f(s + f(x[i]));
    s2 = f(s2 + f(f(x[i]) * f(x[i])));
  }
  const n = f(x.length);
  const mean = f(s / n);
  return f(f(s2 / n) - f(mean * mean));
}
