// Statistics for honest pass-rate reporting: Wilson intervals, unbiased pass@k and pass^k, and
// McNemar's paired test.
//
// Adapted from Kojen's src/lib/server/dojo/stats.ts (https://kojen.ai), MIT licensed, copied here
// so passk stays a standalone package with no dependencies. Keep the two in sync.

export type Interval = [number, number];

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
export const round4 = (x: number) => Math.round(x * 10_000) / 10_000;
const roundInterval = ([lo, hi]: Interval): Interval => [round4(lo), round4(hi)];

export const mean = (xs: readonly number[]) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

/**
 * Wilson score interval for a binomial proportion (successes out of n). Unlike the normal
 * approximation it behaves at 0%, 100% and small n. z = 1.96 gives a 95% interval.
 */
export function wilson(successes: number, n: number, z = 1.96): Interval {
  if (n <= 0) return [0, 1];
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return roundInterval([clamp01(centre - half), clamp01(centre + half)]);
}

/** Complementary error function (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7). */
function erfc(x: number) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * z);
  const poly =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const r = poly * Math.exp(-z * z);
  return x >= 0 ? r : 2 - r;
}

function binomPmfHalf(n: number, k: number) {
  // C(n, k) / 2^n, computed in log space so it stays accurate for larger n.
  let logC = 0;
  for (let i = 1; i <= k; i++) logC += Math.log(n - k + i) - Math.log(i);
  return Math.exp(logC - n * Math.LN2);
}

export interface McNemarResult {
  /** Cases only A got right. */
  a_only: number;
  /** Cases only B got right. */
  b_only: number;
  p_value: number;
  method: "exact" | "chi2";
}

/**
 * McNemar's test on discordant pairs: are A and B equally accurate on the same cases?
 * Uses the exact binomial test below 25 discordant pairs, the continuity-corrected chi-square above.
 * Two-sided p-value.
 */
export function mcnemar(aOnly: number, bOnly: number): McNemarResult {
  const n = aOnly + bOnly;
  if (n === 0) return { a_only: aOnly, b_only: bOnly, p_value: 1, method: "exact" };
  if (n < 25) {
    const k = Math.min(aOnly, bOnly);
    let tail = 0;
    for (let i = 0; i <= k; i++) tail += binomPmfHalf(n, i);
    return {
      a_only: aOnly,
      b_only: bOnly,
      p_value: round4(Math.min(1, 2 * tail)),
      method: "exact",
    };
  }
  const stat = (Math.abs(aOnly - bOnly) - 1) ** 2 / n;
  return {
    a_only: aOnly,
    b_only: bOnly,
    p_value: round4(Math.min(1, erfc(Math.sqrt(stat / 2)))),
    method: "chi2",
  };
}

/** McNemar from per-case pass/fail of A and B on the same cases (same order). */
export function mcnemarPaired(a: readonly boolean[], b: readonly boolean[]): McNemarResult {
  if (a.length !== b.length) throw new Error("mcnemarPaired needs arrays of equal length");
  let aOnly = 0;
  let bOnly = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] && !b[i]) aOnly++;
    else if (b[i] && !a[i]) bOnly++;
  }
  return mcnemar(aOnly, bOnly);
}

/**
 * Unbiased pass@k (Chen et al., 2021): the chance that at least one of k samples drawn from the n
 * generated for a case is correct, given c of the n were correct. 1 - C(n-c, k) / C(n, k).
 */
export function passAtK(n: number, c: number, k: number) {
  if (k <= 0 || n <= 0) return 0;
  if (k > n) k = n;
  if (n - c < k) return 1;
  let prod = 1;
  for (let i = n - c + 1; i <= n; i++) prod *= 1 - k / i;
  return 1 - prod;
}

/**
 * pass^k (Yao et al., 2024): the chance that all k samples drawn from the n are correct — a
 * reliability measure. C(c, k) / C(n, k).
 */
export function passHatK(n: number, c: number, k: number) {
  if (k <= 0 || n <= 0) return 0;
  if (k > n) k = n;
  if (c < k) return 0;
  let prod = 1;
  for (let i = 0; i < k; i++) prod *= (c - i) / (n - i);
  return prod;
}
