import { describe, expect, it } from "vitest";
import { mcnemar, mcnemarPaired, passAtK, passHatK, wilson } from "../src/stats.js";

/** Brute force: average over every k-subset of n samples with c correct. */
function bruteForce(n: number, c: number, k: number, all: boolean) {
  const items = Array.from({ length: n }, (_, i) => i < c);
  let hits = 0;
  let total = 0;
  const pick = (start: number, chosen: boolean[]) => {
    if (chosen.length === k) {
      total++;
      if (all ? chosen.every(Boolean) : chosen.some(Boolean)) hits++;
      return;
    }
    for (let i = start; i < n; i++) pick(i + 1, [...chosen, items[i]]);
  };
  pick(0, []);
  return hits / total;
}

describe("passAtK", () => {
  it("matches brute force over subsets", () => {
    for (let n = 1; n <= 7; n++)
      for (let c = 0; c <= n; c++)
        for (let k = 1; k <= n; k++)
          expect(passAtK(n, c, k)).toBeCloseTo(bruteForce(n, c, k, false), 10);
  });
  it("is c/n at k = 1", () => {
    expect(passAtK(10, 3, 1)).toBeCloseTo(0.3, 10);
  });
  it("handles edges", () => {
    expect(passAtK(5, 0, 3)).toBe(0);
    expect(passAtK(5, 5, 3)).toBe(1);
    expect(passAtK(0, 0, 1)).toBe(0);
    expect(passAtK(3, 1, 10)).toBe(1); // k clamps to n
  });
});

describe("passHatK", () => {
  it("matches brute force over subsets", () => {
    for (let n = 1; n <= 7; n++)
      for (let c = 0; c <= n; c++)
        for (let k = 1; k <= n; k++)
          expect(passHatK(n, c, k)).toBeCloseTo(bruteForce(n, c, k, true), 10);
  });
  it("is C(c,k)/C(n,k)", () => {
    // C(4,2)/C(5,2) = 6/10
    expect(passHatK(5, 4, 2)).toBeCloseTo(0.6, 10);
    expect(passHatK(5, 1, 2)).toBe(0);
  });
  it("never exceeds pass@k", () => {
    for (let c = 0; c <= 8; c++) expect(passHatK(8, c, 4)).toBeLessThanOrEqual(passAtK(8, c, 4));
  });
});

describe("wilson", () => {
  it("gives the textbook interval", () => {
    // 8/10 at 95%: about [0.490, 0.943]
    const [lo, hi] = wilson(8, 10);
    expect(lo).toBeCloseTo(0.4902, 3);
    expect(hi).toBeCloseTo(0.9433, 3);
  });
  it("stays inside [0, 1] at the extremes", () => {
    expect(wilson(0, 10)[0]).toBe(0);
    expect(wilson(10, 10)[1]).toBe(1);
    expect(wilson(0, 10)[1]).toBeGreaterThan(0);
    expect(wilson(0, 0)).toEqual([0, 1]);
  });
});

describe("mcnemar", () => {
  it("is 1 with no discordant pairs", () => {
    expect(mcnemar(0, 0).p_value).toBe(1);
  });
  it("uses the exact test for small counts", () => {
    // 1 vs 9: two-sided exact p = 2 * (1 + 10) / 1024
    const r = mcnemar(1, 9);
    expect(r.method).toBe("exact");
    expect(r.p_value).toBeCloseTo(22 / 1024, 4);
  });
  it("uses chi-square for large counts", () => {
    const r = mcnemar(10, 30);
    expect(r.method).toBe("chi2");
    expect(r.p_value).toBeLessThan(0.01);
  });
  it("pairs per-case results", () => {
    const r = mcnemarPaired([true, true, false, false], [true, false, true, true]);
    expect(r.a_only).toBe(1);
    expect(r.b_only).toBe(2);
  });
});
