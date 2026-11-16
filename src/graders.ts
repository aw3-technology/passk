// Graders turn one model reply into pass/fail. Deterministic graders (exact, contains, regex,
// json-schema) need no network; llm-judge asks a second OpenAI-compatible model.
import { complete, type ClientOptions } from "./client.js";
import { extractJson, validateSchema, type JsonSchema } from "./schema.js";
import { inputText, type TestCase } from "./testset.js";

export type GraderName = "exact" | "contains" | "regex" | "json-schema" | "llm-judge";

export type GraderConfig =
  | GraderName
  | { type: "exact"; ignoreCase?: boolean }
  | { type: "contains"; ignoreCase?: boolean; value?: string | string[]; all?: boolean }
  | { type: "regex"; pattern?: string; flags?: string }
  | { type: "json-schema"; schema?: JsonSchema; equals?: unknown }
  | { type: "llm-judge"; rubric?: string };

export interface GradeResult {
  pass: boolean;
  reason?: string;
}

export interface GradeContext {
  /** Needed only by llm-judge. */
  judge?: ClientOptions;
}

export const GRADER_NAMES: GraderName[] = [
  "exact",
  "contains",
  "regex",
  "json-schema",
  "llm-judge",
];

export function graderType(
  g: GraderConfig | undefined,
  fallback: GraderName = "exact",
): GraderName {
  if (!g) return fallback;
  const t = typeof g === "string" ? g : g.type;
  if (!GRADER_NAMES.includes(t)) throw new Error(`Unknown grader "${t}"`);
  return t;
}

const norm = (s: string, ignoreCase?: boolean) => {
  const t = s.trim().replace(/\s+/g, " ");
  return ignoreCase ? t.toLowerCase() : t;
};

const asText = (v: unknown) =>
  typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);

export async function grade(
  output: string,
  c: TestCase,
  fallback: GraderName,
  ctx: GradeContext = {},
): Promise<GradeResult> {
  const cfg = (typeof c.grader === "object" ? c.grader : {}) as Record<string, unknown>;
  const type = graderType(c.grader, fallback);
  switch (type) {
    case "exact": {
      if (c.expected === undefined) return { pass: false, reason: "no expected value" };
      const options = Array.isArray(c.expected) ? c.expected : [c.expected];
      const ok = options.some(
        (e) => norm(output, !!cfg.ignoreCase) === norm(asText(e), !!cfg.ignoreCase),
      );
      return { pass: ok, reason: ok ? undefined : "output differs from expected" };
    }
    case "contains": {
      const raw = cfg.value ?? c.expected;
      if (raw === undefined) return { pass: false, reason: "no expected value" };
      const needles = (Array.isArray(raw) ? raw : [raw]).map(asText);
      const hay = cfg.ignoreCase ? output.toLowerCase() : output;
      const has = (n: string) => hay.includes(cfg.ignoreCase ? n.toLowerCase() : n);
      const ok = cfg.all ? needles.every(has) : needles.some(has);
      return { pass: ok, reason: ok ? undefined : `missing ${JSON.stringify(needles)}` };
    }
    case "regex": {
      const pattern = (cfg.pattern as string | undefined) ?? asText(c.expected);
      if (!pattern) return { pass: false, reason: "no pattern" };
      const ok = new RegExp(pattern, (cfg.flags as string | undefined) ?? "").test(output);
      return { pass: ok, reason: ok ? undefined : `no match for /${pattern}/` };
    }
    case "json-schema": {
      const value = extractJson(output);
      if (value === undefined) return { pass: false, reason: "reply contains no JSON" };
      const schema =
        (cfg.schema as JsonSchema | undefined) ??
        (c.expected && typeof c.expected === "object" && !Array.isArray(c.expected)
          ? (c.expected as JsonSchema)
          : undefined);
      if (schema) {
        const errs = validateSchema(value, schema);
        if (errs.length) return { pass: false, reason: errs.slice(0, 3).join("; ") };
      }
      if ("equals" in cfg && JSON.stringify(cfg.equals) !== JSON.stringify(value))
        return { pass: false, reason: "JSON differs from expected" };
      return { pass: true };
    }
    case "llm-judge":
      return judge(output, c, (cfg.rubric as string | undefined) ?? undefined, ctx);
  }
}

export const JUDGE_SYSTEM =
  'You are a strict grader. Decide whether the RESPONSE correctly and fully satisfies the TASK, using the REFERENCE answer and RUBRIC when given. Ignore style unless the rubric asks about it. Reply with only a JSON object: {"pass": true|false, "reason": "<one sentence>"}.';

export function judgePrompt(output: string, c: TestCase, rubric?: string) {
  return [
    `TASK:\n${inputText(c)}`,
    c.expected !== undefined ? `REFERENCE:\n${asText(c.expected)}` : null,
    rubric ? `RUBRIC:\n${rubric}` : null,
    `RESPONSE:\n${output}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Reads the judge's verdict from JSON, or from a bare PASS/FAIL as a fallback. */
export function parseVerdict(text: string): GradeResult {
  const j = extractJson(text) as { pass?: unknown; reason?: unknown } | undefined;
  if (j && typeof j === "object" && "pass" in j) {
    const pass = j.pass === true || j.pass === "true" || j.pass === 1;
    return { pass, reason: typeof j.reason === "string" ? j.reason : undefined };
  }
  if (/\bPASS\b/i.test(text) && !/\bFAIL\b/i.test(text)) return { pass: true };
  return { pass: false, reason: `unreadable verdict: ${text.slice(0, 120)}` };
}

async function judge(
  output: string,
  c: TestCase,
  rubric: string | undefined,
  ctx: GradeContext,
): Promise<GradeResult> {
  if (!ctx.judge) throw new Error("llm-judge needs --judge-model (and a judge base URL / key)");
  const { content } = await complete({ ...ctx.judge, temperature: ctx.judge.temperature ?? 0 }, [
    { role: "system", content: JUDGE_SYSTEM },
    { role: "user", content: judgePrompt(output, c, rubric) },
  ]);
  return parseVerdict(content);
}
