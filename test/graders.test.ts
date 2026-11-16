import { describe, expect, it, vi } from "vitest";
import { grade, parseVerdict } from "../src/graders.js";
import { extractJson, validateSchema } from "../src/schema.js";
import type { TestCase } from "../src/testset.js";

const tc = (over: Partial<TestCase>): TestCase => ({ id: "1", input: "q", ...over });

describe("deterministic graders", () => {
  it("exact trims and collapses whitespace", async () => {
    expect((await grade("  Paris \n", tc({ expected: "Paris" }), "exact")).pass).toBe(true);
    expect((await grade("paris", tc({ expected: "Paris" }), "exact")).pass).toBe(false);
    expect(
      (
        await grade(
          "paris",
          tc({ expected: "Paris", grader: { type: "exact", ignoreCase: true } }),
          "exact",
        )
      ).pass,
    ).toBe(true);
  });
  it("exact accepts any of a list", async () => {
    expect((await grade("4", tc({ expected: ["four", "4"] }), "exact")).pass).toBe(true);
  });
  it("contains", async () => {
    expect((await grade("The answer is 42.", tc({ expected: "42" }), "contains")).pass).toBe(true);
    expect(
      (
        await grade(
          "red and blue",
          tc({ grader: { type: "contains", value: ["red", "green"], all: true } }),
          "exact",
        )
      ).pass,
    ).toBe(false);
  });
  it("regex", async () => {
    const c = tc({ grader: { type: "regex", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } });
    expect((await grade("2026-11-15", c, "exact")).pass).toBe(true);
    expect((await grade("15 Nov 2026", c, "exact")).pass).toBe(false);
  });
  it("json-schema validates extracted JSON", async () => {
    const schema = {
      type: "object",
      required: ["name", "age"],
      additionalProperties: false,
      properties: { name: { type: "string", minLength: 1 }, age: { type: "integer", minimum: 0 } },
    };
    const c = tc({ grader: { type: "json-schema", schema } });
    expect((await grade('```json\n{"name":"Ada","age":36}\n```', c, "exact")).pass).toBe(true);
    const bad = await grade('{"name":"Ada","age":-1,"x":1}', c, "exact");
    expect(bad.pass).toBe(false);
    expect(bad.reason).toMatch(/age/);
    expect((await grade("no json here", c, "exact")).pass).toBe(false);
  });
  it("unknown grader throws", async () => {
    await expect(grade("x", tc({ grader: "nope" as never }), "exact")).rejects.toThrow(
      /Unknown grader/,
    );
  });
});

describe("schema", () => {
  it("checks enums, arrays and number types", () => {
    expect(validateSchema("a", { enum: ["a", "b"] })).toEqual([]);
    expect(validateSchema("c", { enum: ["a", "b"] })).toHaveLength(1);
    expect(
      validateSchema([1, 2], { type: "array", items: { type: "integer" }, maxItems: 2 }),
    ).toEqual([]);
    expect(validateSchema([1, "x"], { type: "array", items: { type: "integer" } })).toHaveLength(1);
    expect(validateSchema(3, { type: "number" })).toEqual([]);
    expect(validateSchema(3.5, { type: "integer" })).toHaveLength(1);
    expect(validateSchema(null, { type: ["string", "null"] })).toEqual([]);
  });
  it("extracts JSON from prose", () => {
    expect(extractJson('Sure! {"a": [1, 2]} Hope that helps.')).toEqual({ a: [1, 2] });
    expect(extractJson("nothing")).toBeUndefined();
  });
});

describe("llm-judge", () => {
  it("parses verdicts", () => {
    expect(parseVerdict('{"pass": true, "reason": "ok"}')).toEqual({ pass: true, reason: "ok" });
    expect(parseVerdict('```json\n{"pass": false}\n```').pass).toBe(false);
    expect(parseVerdict("PASS").pass).toBe(true);
    expect(parseVerdict("hmm").pass).toBe(false);
  });
  it("calls the judge endpoint with the task, reference and response", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ choices: [{ message: { content: '{"pass":true}' } }] })),
    );
    const r = await grade(
      "Paris is the capital.",
      tc({
        input: "Capital of France?",
        expected: "Paris",
        grader: { type: "llm-judge", rubric: "Must name Paris" },
      }),
      "exact",
      {
        judge: {
          baseUrl: "http://judge.test/v1",
          model: "judge-1",
          fetch: fetch as typeof globalThis.fetch,
        },
      },
    );
    expect(r.pass).toBe(true);
    expect(String(fetch.mock.calls[0][0])).toBe("http://judge.test/v1/chat/completions");
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body.model).toBe("judge-1");
    expect(body.temperature).toBe(0);
    expect(body.messages[1].content).toContain("Must name Paris");
    expect(body.messages[1].content).toContain("Paris is the capital.");
  });
  it("needs a judge", async () => {
    await expect(grade("x", tc({ grader: "llm-judge" }), "exact")).rejects.toThrow(/judge/);
  });
});
