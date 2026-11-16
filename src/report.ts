// Summaries (pass@1 with a Wilson interval, pass@k, pass^k, flaky cases), baseline comparison with
// McNemar's test, and the table / Markdown / JSON renderings.
import type { CaseResult } from "./run.js";
import {
  mcnemar,
  mean,
  passAtK,
  passHatK,
  round4,
  wilson,
  type Interval,
  type McNemarResult,
} from "./stats.js";

export const REPORT_VERSION = 1;

export interface Comparison {
  baseline_model?: string;
  baseline_pass_at_1: number;
  delta_pass_at_1: number;
  /** Cases present in both runs. */
  matched: number;
  /** Matched cases that pass (by majority of samples) only now / only in the baseline. */
  improved: number;
  regressed: number;
  mcnemar: McNemarResult;
  verdict: "better" | "worse" | "no significant difference";
}

export interface Report {
  tool: "passk";
  report_version: number;
  passk_version: string;
  created_at: string;
  name?: string;
  model: string;
  base_url_host?: string;
  grader: string;
  samples: number;
  cases: number;
  pass_at_1: number;
  pass_at_1_ci: Interval;
  ks: number[];
  pass_at_k: Record<string, number>;
  pass_hat_k: Record<string, number>;
  flaky: { id: string; c: number; n: number }[];
  always_pass: number;
  always_fail: number;
  errors: number;
  latency_ms?: { p50: number; p95: number };
  total_tokens?: number;
  compare?: Comparison;
  results: CaseResult[];
}

/** Default k values: 1, 2, 4, … up to n, always including n. */
export function defaultKs(n: number) {
  const ks: number[] = [];
  for (let k = 1; k < n; k *= 2) ks.push(k);
  ks.push(n);
  return [...new Set(ks)];
}

function percentile(xs: number[], q: number) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

export function summarise(
  results: CaseResult[],
  meta: {
    model: string;
    baseUrl?: string;
    grader: string;
    name?: string;
    version: string;
    ks?: number[];
  },
): Report {
  const n = results[0]?.n ?? 0;
  const ks = (meta.ks?.length ? meta.ks : defaultKs(n)).filter((k) => k >= 1 && k <= n);
  const successes = results.reduce((a, r) => a + r.c, 0);
  const trials = results.reduce((a, r) => a + r.n, 0);
  const at: Record<string, number> = {};
  const hat: Record<string, number> = {};
  for (const k of ks) {
    at[k] = round4(mean(results.map((r) => passAtK(r.n, r.c, k))));
    hat[k] = round4(mean(results.map((r) => passHatK(r.n, r.c, k))));
  }
  const samples = results.flatMap((r) => r.samples);
  const latencies = samples
    .map((s) => s.latency_ms)
    .filter((x): x is number => typeof x === "number");
  const tokens = samples.reduce((a, s) => a + (s.tokens ?? 0), 0);
  let host: string | undefined;
  try {
    host = meta.baseUrl ? new URL(meta.baseUrl).host : undefined;
  } catch {
    host = undefined;
  }
  return {
    tool: "passk",
    report_version: REPORT_VERSION,
    passk_version: meta.version,
    created_at: new Date().toISOString(),
    name: meta.name,
    model: meta.model,
    base_url_host: host,
    grader: meta.grader,
    samples: n,
    cases: results.length,
    pass_at_1: round4(mean(results.map((r) => (r.n ? r.c / r.n : 0)))),
    pass_at_1_ci: wilson(successes, trials),
    ks,
    pass_at_k: at,
    pass_hat_k: hat,
    flaky: results.filter((r) => r.c > 0 && r.c < r.n).map((r) => ({ id: r.id, c: r.c, n: r.n })),
    always_pass: results.filter((r) => r.n > 0 && r.c === r.n).length,
    always_fail: results.filter((r) => r.c === 0).length,
    errors: samples.filter((s) => s.error).length,
    latency_ms: latencies.length
      ? { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) }
      : undefined,
    total_tokens: tokens || undefined,
    results,
  };
}

/** A case "passes" for comparison when most of its samples passed. */
const majority = (r: { n: number; c: number }) => r.c * 2 > r.n;

export function compareReports(
  current: Report,
  baseline: Pick<Report, "results" | "pass_at_1" | "model">,
  alpha = 0.05,
): Comparison {
  const base = new Map(baseline.results.map((r) => [r.id, r]));
  let improved = 0;
  let regressed = 0;
  let matched = 0;
  for (const r of current.results) {
    const b = base.get(r.id);
    if (!b) continue;
    matched++;
    const now = majority(r);
    const before = majority(b);
    if (now && !before) improved++;
    else if (before && !now) regressed++;
  }
  const test = mcnemar(improved, regressed);
  const delta = round4(current.pass_at_1 - baseline.pass_at_1);
  return {
    baseline_model: baseline.model,
    baseline_pass_at_1: baseline.pass_at_1,
    delta_pass_at_1: delta,
    matched,
    improved,
    regressed,
    mcnemar: test,
    verdict:
      test.p_value < alpha
        ? improved > regressed
          ? "better"
          : "worse"
        : "no significant difference",
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const ci = ([lo, hi]: Interval) => `${pct(lo)}–${pct(hi)}`;

function rows(r: Report): [string, string][] {
  const out: [string, string][] = [
    ["Model", r.model],
    ["Cases × samples", `${r.cases} × ${r.samples}`],
    ["pass@1", `${pct(r.pass_at_1)} (95% CI ${ci(r.pass_at_1_ci)})`],
  ];
  for (const k of r.ks) if (k > 1) out.push([`pass@${k}`, pct(r.pass_at_k[k])]);
  for (const k of r.ks) if (k > 1) out.push([`pass^${k}`, pct(r.pass_hat_k[k])]);
  out.push(["Flaky cases", String(r.flaky.length)]);
  out.push(["Always fail", String(r.always_fail)]);
  if (r.errors) out.push(["Call/grader errors", String(r.errors)]);
  if (r.latency_ms) out.push(["Latency p50 / p95", `${r.latency_ms.p50} / ${r.latency_ms.p95} ms`]);
  if (r.compare) {
    const c = r.compare;
    const sign = c.delta_pass_at_1 >= 0 ? "+" : "";
    out.push([
      "vs baseline pass@1",
      `${pct(c.baseline_pass_at_1)} → ${pct(r.pass_at_1)} (${sign}${(c.delta_pass_at_1 * 100).toFixed(1)} pts)`,
    ]);
    out.push([
      "McNemar",
      `${c.improved} improved, ${c.regressed} regressed, p = ${c.mcnemar.p_value} → ${c.verdict}`,
    ]);
  }
  return out;
}

export function formatTable(r: Report) {
  const data = rows(r);
  const w = Math.max(...data.map(([k]) => k.length));
  const lines = data.map(([k, v]) => `  ${k.padEnd(w)}  ${v}`);
  if (r.flaky.length) {
    lines.push("", "  Flaky (passed some samples, not all):");
    for (const f of r.flaky.slice(0, 20)) lines.push(`    ${f.id}  ${f.c}/${f.n}`);
    if (r.flaky.length > 20) lines.push(`    … and ${r.flaky.length - 20} more`);
  }
  return lines.join("\n");
}

export const COMMENT_MARKER = "<!-- passk-report -->";

const mdCell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function formatMarkdown(r: Report) {
  const title = r.name ? `passk: ${r.name}` : "passk results";
  const lines = [
    COMMENT_MARKER,
    `### ${title}`,
    "",
    "| Metric | Value |",
    "| --- | --- |",
    ...rows(r).map(([k, v]) => `| ${mdCell(k)} | ${mdCell(v)} |`),
  ];
  if (r.flaky.length) {
    lines.push(
      "",
      `<details><summary>${r.flaky.length} flaky case(s)</summary>`,
      "",
      "| Case | Passed |",
      "| --- | --- |",
    );
    for (const f of r.flaky.slice(0, 50)) lines.push(`| ${mdCell(f.id)} | ${f.c}/${f.n} |`);
    lines.push("", "</details>");
  }
  lines.push(
    "",
    "<sub>pass@k: chance at least one of k tries passes. pass^k: chance all k tries pass (reliability). Generated by [passk](https://kojen.ai/open-source/passk).</sub>",
  );
  return lines.join("\n");
}

export function formatJson(r: Report) {
  return JSON.stringify(r, null, 2);
}

/** What --upload sends: the summary and per-case counts, never prompts or outputs. */
export function uploadPayload(r: Report) {
  return {
    name: r.name ?? null,
    model: r.model,
    base_url_host: r.base_url_host ?? null,
    grader: r.grader,
    samples: r.samples,
    cases: r.cases,
    pass_at_1: r.pass_at_1,
    pass_at_1_ci: r.pass_at_1_ci,
    pass_at_k: r.pass_at_k,
    pass_hat_k: r.pass_hat_k,
    flaky: r.flaky.slice(0, 200),
    summary: {
      passk_version: r.passk_version,
      always_pass: r.always_pass,
      always_fail: r.always_fail,
      errors: r.errors,
      latency_ms: r.latency_ms ?? null,
      total_tokens: r.total_tokens ?? null,
      compare: r.compare ?? null,
      per_case: r.results.slice(0, 2000).map((x) => ({ id: x.id, n: x.n, c: x.c })),
    },
  };
}
