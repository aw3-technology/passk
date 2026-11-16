// passk: measure pass@1, pass@k and pass^k of any OpenAI-compatible model on a test set.
// The CLI itself, kept free of process globals so tests can drive it; bin.ts wires it up.
import { basename } from "node:path";
import { parseArgs } from "node:util";
import type { ClientOptions } from "./client.js";
import { GRADER_NAMES, type GraderName } from "./graders.js";
import {
  compareReports,
  formatJson,
  formatMarkdown,
  formatTable,
  summarise,
  uploadPayload,
  type Report,
} from "./report.js";
import { runCases } from "./run.js";
import { parseTestSet } from "./testset.js";
import { VERSION } from "./version.js";

export const HELP = `passk ${VERSION} — pass@k and pass^k for any OpenAI-compatible model

Usage: passk <tests.jsonl|tests.csv> [options]

Model
  -m, --model <id>          Model name (env PASSK_MODEL). Optional for Kojen endpoints.
      --base-url <url>      OpenAI-compatible base URL (env PASSK_BASE_URL, OPENAI_BASE_URL;
                            default https://api.openai.com/v1)
                            API key: env PASSK_API_KEY, else OPENAI_API_KEY
      --system <text>       System prompt for every case
      --temperature <t>     Sampling temperature (default: the server's)
      --max-tokens <n>      Max tokens per reply

Sampling
  -n, --samples <n>         Samples per case (default 5)
  -k, --k <list>            k values to report, e.g. 1,3,5 (default 1,2,4,…,n)
  -c, --concurrency <n>     Parallel requests (default 4)
      --retries <n>         Retries on 429/5xx/timeouts (default 3)
      --timeout <ms>        Per-request timeout (default 60000)

Grading
  -g, --grader <name>       Default grader: ${GRADER_NAMES.join(", ")} (default exact)
      --judge-model <id>    Model for llm-judge (env PASSK_JUDGE_MODEL)
      --judge-base-url <u>  Judge base URL (env PASSK_JUDGE_BASE_URL; default --base-url)
                            Judge key: env PASSK_JUDGE_API_KEY, else the model's key

Output
  -f, --format <fmt>        table (default), json or markdown
  -o, --out <file>          Also write the full JSON report (use it as a baseline later)
      --markdown-out <file> Also write the Markdown summary (for PR comments)
      --name <name>         A label for this run
      --compare <file>      Baseline JSON report: adds McNemar's paired test
      --fail-under <x>      Exit 1 if pass@1 is below x (0–1, or a percentage like 80)
      --fail-on-regression  Exit 1 if the comparison finds a significant regression
      --upload              Send the summary (no prompts or outputs) to Kojen
                            (env KOJEN_API_KEY; KOJEN_BASE_URL default https://kojen.ai)
  -q, --quiet               No progress on stderr

Testing
      --mock                Don't call a model: answer with each case's expected value
      --mock-fail-rate <x>  With --mock, answer wrongly for this share of samples
  -h, --help, -v, --version
`;

const OPTIONS = {
  model: { type: "string", short: "m" },
  "base-url": { type: "string" },
  system: { type: "string" },
  temperature: { type: "string" },
  "max-tokens": { type: "string" },
  samples: { type: "string", short: "n" },
  k: { type: "string", short: "k" },
  concurrency: { type: "string", short: "c" },
  retries: { type: "string" },
  timeout: { type: "string" },
  grader: { type: "string", short: "g" },
  "judge-model": { type: "string" },
  "judge-base-url": { type: "string" },
  format: { type: "string", short: "f" },
  out: { type: "string", short: "o" },
  "markdown-out": { type: "string" },
  name: { type: "string" },
  compare: { type: "string" },
  "fail-under": { type: "string" },
  "fail-on-regression": { type: "boolean" },
  upload: { type: "boolean" },
  quiet: { type: "boolean", short: "q" },
  mock: { type: "boolean" },
  "mock-fail-rate": { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

export interface CliIO {
  env: Record<string, string | undefined>;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  readFile: (path: string) => string;
  writeFile: (path: string, data: string) => void;
  fetch: typeof fetch;
}

const num = (v: string | undefined, name: string, fallback?: number) => {
  if (v === undefined) return fallback;
  const x = Number(v);
  if (!Number.isFinite(x)) throw new UsageError(`--${name} must be a number`);
  return x;
};

class UsageError extends Error {}

/** Parses a --fail-under value: 0.8 and 80 both mean 80%. */
export function parseThreshold(v: string) {
  const x = Number(v.replace(/%$/, ""));
  if (!Number.isFinite(x) || x < 0 || x > 100)
    throw new UsageError("--fail-under must be 0–1 or 0–100");
  return x > 1 ? x / 100 : x;
}

/** Runs the CLI and resolves to its exit code. */
export async function main(argv: string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (e) {
    io.stderr(`${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { values: o, positionals } = parsed;
  if (o.help) {
    io.stdout(HELP);
    return 0;
  }
  if (o.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  try {
    const file = positionals[0];
    if (!file) throw new UsageError("Give a test set: passk tests.jsonl --model <model>");
    const cases = parseTestSet(io.readFile(file), file);
    if (!cases.length) throw new UsageError(`${file} has no cases`);

    const env = io.env;
    const baseUrl =
      o["base-url"] ?? env.PASSK_BASE_URL ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
    const isKojen = /\/api\/v1\/endpoints\//.test(baseUrl);
    const model =
      o.model ?? env.PASSK_MODEL ?? (isKojen || o.mock ? "kojen-deployment" : undefined);
    if (!model) throw new UsageError("--model is required (or set PASSK_MODEL)");
    const apiKey = env.PASSK_API_KEY ?? env.OPENAI_API_KEY;
    const grader = (o.grader ?? "exact") as GraderName;
    if (!GRADER_NAMES.includes(grader)) throw new UsageError(`Unknown grader "${grader}"`);
    const format = o.format ?? "table";
    if (!["table", "json", "markdown"].includes(format))
      throw new UsageError("--format must be table, json or markdown");

    const common = {
      timeoutMs: num(o.timeout, "timeout", 60_000),
      retries: num(o.retries, "retries", 3),
      fetch: io.fetch,
    };
    const client: ClientOptions = {
      baseUrl,
      apiKey,
      model,
      temperature: num(o.temperature, "temperature"),
      maxTokens: num(o["max-tokens"], "max-tokens"),
      ...common,
    };
    const judgeModel = o["judge-model"] ?? env.PASSK_JUDGE_MODEL;
    const judge: ClientOptions | undefined = judgeModel
      ? {
          baseUrl: o["judge-base-url"] ?? env.PASSK_JUDGE_BASE_URL ?? baseUrl,
          apiKey: env.PASSK_JUDGE_API_KEY ?? apiKey,
          model: judgeModel,
          temperature: 0,
          ...common,
        }
      : undefined;

    const samples = num(o.samples, "samples", 5)!;
    if (samples < 1 || samples > 100) throw new UsageError("--samples must be 1–100");
    const ks = o.k ? o.k.split(",").map((s) => num(s.trim(), "k")!) : undefined;
    const failUnder = o["fail-under"] !== undefined ? parseThreshold(o["fail-under"]) : undefined;
    const mockFailRate = num(o["mock-fail-rate"], "mock-fail-rate", 0)!;

    if (!o.quiet)
      io.stderr(
        `passk: ${cases.length} cases × ${samples} samples on ${o.mock ? "mock" : model}\n`,
      );
    const results = await runCases(cases, {
      client,
      judge,
      samples,
      concurrency: num(o.concurrency, "concurrency", 4),
      grader,
      system: o.system,
      mock: o.mock ? { failRate: mockFailRate } : undefined,
      onProgress: o.quiet
        ? undefined
        : (done, total) => {
            if (done === total || done % Math.max(10, Math.ceil(total / 10)) === 0)
              io.stderr(`  ${done}/${total}\n`);
          },
    });

    const report: Report = summarise(results, {
      model: o.mock ? (o.model ? `mock (${o.model})` : "mock") : model,
      baseUrl: o.mock ? undefined : baseUrl,
      grader,
      name: o.name ?? basename(file),
      version: VERSION,
      ks,
    });
    if (o.compare) {
      const baseline = JSON.parse(io.readFile(o.compare)) as Report;
      if (!Array.isArray(baseline.results))
        throw new UsageError(`${o.compare} isn't a passk JSON report (run with --out to make one)`);
      report.compare = compareReports(report, baseline);
    }

    if (o.out) io.writeFile(o.out, formatJson(report));
    if (o["markdown-out"]) io.writeFile(o["markdown-out"], formatMarkdown(report) + "\n");
    io.stdout(
      (format === "json"
        ? formatJson(report)
        : format === "markdown"
          ? formatMarkdown(report)
          : formatTable(report)) + "\n",
    );

    if (o.upload) await upload(report, io);

    if (failUnder !== undefined && report.pass_at_1 < failUnder) {
      io.stderr(
        `passk: pass@1 ${(report.pass_at_1 * 100).toFixed(1)}% is below --fail-under ${(failUnder * 100).toFixed(1)}%\n`,
      );
      return 1;
    }
    if (o["fail-on-regression"] && report.compare?.verdict === "worse") {
      io.stderr("passk: significant regression against the baseline\n");
      return 1;
    }
    return 0;
  } catch (e) {
    io.stderr(`passk: ${(e as Error).message}\n`);
    return e instanceof UsageError ? 2 : 1;
  }
}

async function upload(report: Report, io: CliIO) {
  const key = io.env.KOJEN_API_KEY;
  if (!key)
    throw new UsageError("--upload needs KOJEN_API_KEY (create one at https://kojen.ai/settings)");
  const base = (io.env.KOJEN_BASE_URL ?? "https://kojen.ai").replace(/\/+$/, "");
  const resp = await io.fetch(`${base}/api/v1/passk-runs`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(uploadPayload(report)),
    signal: AbortSignal.timeout(20_000),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Upload failed (HTTP ${resp.status}): ${text.slice(0, 200)}`);
  }
  const { data } = (await resp.json()) as { data?: { id?: string } };
  io.stderr(`passk: uploaded to Kojen${data?.id ? ` (run ${data.id})` : ""}\n`);
}
