// Runs every case n times against the model (with a concurrency cap), grades each sample and
// returns per-case results. Summaries and formatting live in report.ts.
import { complete, type ClientOptions } from "./client.js";
import { grade, type GraderName } from "./graders.js";
import { toMessages, type TestCase } from "./testset.js";

export interface SampleResult {
  pass: boolean;
  output: string;
  reason?: string;
  error?: string;
  latency_ms?: number;
  tokens?: number;
}

export interface CaseResult {
  id: string;
  n: number;
  c: number;
  samples: SampleResult[];
}

export interface RunOptions {
  client: ClientOptions;
  judge?: ClientOptions;
  samples: number;
  concurrency?: number;
  grader?: GraderName;
  system?: string;
  /** Answer without calling any model (see mockResponder). */
  mock?: { failRate?: number; seed?: string };
  onProgress?: (done: number, total: number) => void;
  /** Longest output kept per sample in the results. */
  maxOutputChars?: number;
}

/** FNV-1a, for deterministic mock answers. */
function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // murmur3's finaliser, so inputs that differ only in their last character spread out.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * The --mock model: answers each case with its expected value, except a deterministic
 * `failRate` share of samples, which get a wrong answer. No network.
 */
export function mockAnswer(c: TestCase, sample: number, failRate = 0, seed = "passk") {
  const wrong = hash(`${seed}:${c.id}:${sample}`) < failRate;
  if (wrong) return "I don't know.";
  const e = Array.isArray(c.expected) ? c.expected[0] : c.expected;
  if (e === undefined) return "mock answer";
  return typeof e === "string" ? e : JSON.stringify(e);
}

/** Runs tasks with at most `limit` in flight, preserving result order. */
export async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, worker));
  return results;
}

export async function runCases(cases: TestCase[], opts: RunOptions): Promise<CaseResult[]> {
  const n = Math.max(1, Math.floor(opts.samples));
  const total = cases.length * n;
  const maxChars = opts.maxOutputChars ?? 2000;
  let done = 0;
  const tasks = cases.flatMap((c) =>
    Array.from({ length: n }, (_, s) => async (): Promise<SampleResult> => {
      const result = await runSample(c, s, opts, maxChars);
      opts.onProgress?.(++done, total);
      return result;
    }),
  );
  const flat = await pool(tasks, opts.concurrency ?? 4);
  return cases.map((c, i) => {
    const samples = flat.slice(i * n, (i + 1) * n);
    return { id: c.id, n, c: samples.filter((s) => s.pass).length, samples };
  });
}

async function runSample(
  c: TestCase,
  s: number,
  opts: RunOptions,
  maxChars: number,
): Promise<SampleResult> {
  let output: string;
  let latency: number | undefined;
  let tokens: number | undefined;
  try {
    if (opts.mock) {
      output = mockAnswer(c, s, opts.mock.failRate, opts.mock.seed);
      latency = 0;
    } else {
      const r = await complete(opts.client, toMessages(c, opts.system));
      output = r.content;
      latency = r.latencyMs;
      tokens = r.usage?.total_tokens;
    }
  } catch (e) {
    // A sample whose call failed counts as a failure, so outages can't inflate scores.
    return { pass: false, output: "", error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const g = await grade(output, c, opts.grader ?? "exact", { judge: opts.judge });
    return {
      pass: g.pass,
      output: output.slice(0, maxChars),
      reason: g.reason,
      latency_ms: latency,
      tokens,
    };
  } catch (e) {
    return {
      pass: false,
      output: output.slice(0, maxChars),
      error: `grader: ${e instanceof Error ? e.message : String(e)}`,
      latency_ms: latency,
      tokens,
    };
  }
}
