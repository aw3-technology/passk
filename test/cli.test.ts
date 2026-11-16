import { describe, expect, it, vi } from "vitest";
import { main, parseThreshold, type CliIO } from "../src/cli.js";
import { backoffMs, chatUrl, complete } from "../src/client.js";
import { compareReports, defaultKs, formatMarkdown, summarise } from "../src/report.js";
import { pool } from "../src/run.js";
import { parseCsv, parseTestSet } from "../src/testset.js";
import { readFileSync } from "node:fs";

describe("examples", () => {
  it("smoke.jsonl parses", async () => {
    const text = readFileSync(new URL("../examples/smoke.jsonl", import.meta.url), "utf8");
    expect(parseTestSet(text, "smoke.jsonl")).toHaveLength(6);
  });
});

const JSONL = [
  '{"id":"capital","input":"Capital of France?","expected":"Paris"}',
  '{"id":"math","input":"2+2?","expected":"4"}',
  '{"id":"json","input":"Give JSON","expected":{"a":1},"grader":{"type":"json-schema","schema":{"type":"object","required":["a"]}}}',
].join("\n");

function io(files: Record<string, string>, fetchImpl?: typeof fetch) {
  const out: string[] = [];
  const err: string[] = [];
  const written: Record<string, string> = {};
  const value: CliIO = {
    env: {},
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    readFile: (p) => {
      if (!(p in files)) throw new Error(`ENOENT ${p}`);
      return files[p];
    },
    writeFile: (p, d) => {
      written[p] = d;
    },
    fetch:
      fetchImpl ??
      (async () => {
        throw new Error("network disabled in tests");
      }),
  };
  return { value, out, err, written };
}

describe("test sets", () => {
  it("parses JSONL", () => {
    const cases = parseTestSet(JSONL, "t.jsonl");
    expect(cases).toHaveLength(3);
    expect(cases[2].grader).toEqual({
      type: "json-schema",
      schema: { type: "object", required: ["a"] },
    });
  });
  it("parses CSV with quotes, commas and JSON graders", () => {
    const csv =
      'id,input,expected,grader\n1,"Hello, world","say ""hi""",contains\n2,x,y,"{""type"":""regex"",""pattern"":""^y$""}"\n';
    const cases = parseTestSet(csv, "t.csv");
    expect(cases[0]).toMatchObject({
      id: "1",
      input: "Hello, world",
      expected: 'say "hi"',
      grader: "contains",
    });
    expect(cases[1].grader).toEqual({ type: "regex", pattern: "^y$" });
    expect(parseCsv('a,"b\nc"\n')).toEqual([["a", "b\nc"]]);
  });
  it("rejects cases without input", () => {
    expect(() => parseTestSet('{"expected":"x"}', "t.jsonl")).toThrow(/input/);
  });
});

describe("client", () => {
  it("builds the chat URL", () => {
    expect(chatUrl("https://api.openai.com/v1/")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(chatUrl("https://kojen.ai/api/v1/endpoints/abc/chat/completions")).toBe(
      "https://kojen.ai/api/v1/endpoints/abc/chat/completions",
    );
  });
  it("retries 429 and 5xx, then succeeds", async () => {
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls++;
      if (calls === 1) return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
      if (calls === 2) return new Response("{}", { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
    const sleep = vi.fn(async () => {});
    const r = await complete(
      {
        baseUrl: "http://x.test/v1",
        apiKey: "k",
        model: "m",
        fetch: fetch as typeof globalThis.fetch,
        sleep,
      },
      [{ role: "user", content: "hi" }],
    );
    expect(r.content).toBe("ok");
    expect(r.attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });
  it("doesn't retry 400s", async () => {
    const fetch = vi.fn(
      async () => new Response('{"error":{"message":"bad model"}}', { status: 400 }),
    );
    await expect(
      complete(
        {
          baseUrl: "http://x.test",
          model: "m",
          fetch: fetch as typeof globalThis.fetch,
          sleep: async () => {},
        },
        [],
      ),
    ).rejects.toThrow(/bad model/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("backs off exponentially within a cap", () => {
    expect(backoffMs(0, undefined, () => 1)).toBe(500);
    expect(backoffMs(3, undefined, () => 1)).toBe(4000);
    expect(backoffMs(20, undefined, () => 1)).toBe(20_000);
    expect(backoffMs(0, 1500)).toBe(1500);
  });
});

describe("pool", () => {
  it("caps concurrency and keeps order", async () => {
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 10 }, (_, i) => async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1));
      active--;
      return i;
    });
    expect(await pool(tasks, 3)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(peak).toBeLessThanOrEqual(3);
  });
});

describe("report", () => {
  const results = [
    { id: "a", n: 4, c: 4, samples: [] },
    { id: "b", n: 4, c: 2, samples: [] },
    { id: "c", n: 4, c: 0, samples: [] },
  ];
  it("summarises pass@1, pass@k, pass^k and flaky cases", () => {
    const r = summarise(results, { model: "m", grader: "exact", version: "0" });
    expect(r.pass_at_1).toBe(0.5);
    expect(r.ks).toEqual([1, 2, 4]);
    expect(r.pass_hat_k[4]).toBeCloseTo(1 / 3, 3);
    expect(r.pass_at_k[4]).toBeCloseTo(2 / 3, 3);
    expect(r.flaky).toEqual([{ id: "b", c: 2, n: 4 }]);
    expect(r.always_fail).toBe(1);
    expect(r.pass_at_1_ci[0]).toBeLessThan(0.5);
    expect(formatMarkdown(r)).toContain("| pass^4 |");
  });
  it("defaults k to powers of two up to n", () => {
    expect(defaultKs(5)).toEqual([1, 2, 4, 5]);
    expect(defaultKs(1)).toEqual([1]);
  });
  it("compares to a baseline by majority pass", () => {
    const now = summarise(results, { model: "m", grader: "exact", version: "0" });
    const base = summarise(
      [
        { id: "a", n: 4, c: 0, samples: [] },
        { id: "b", n: 4, c: 4, samples: [] },
        { id: "c", n: 4, c: 0, samples: [] },
        { id: "gone", n: 4, c: 4, samples: [] },
      ],
      { model: "old", grader: "exact", version: "0" },
    );
    const c = compareReports(now, base);
    expect(c.matched).toBe(3);
    expect(c.improved).toBe(1);
    expect(c.regressed).toBe(1);
    expect(c.verdict).toBe("no significant difference");
  });
  it("reads thresholds as fractions or percentages", () => {
    expect(parseThreshold("0.8")).toBe(0.8);
    expect(parseThreshold("80")).toBe(0.8);
    expect(parseThreshold("75%")).toBe(0.75);
  });
});

describe("cli", () => {
  it("runs a mock evaluation end to end without the network", async () => {
    const t = io({ "t.jsonl": JSONL });
    const code = await main(
      ["t.jsonl", "--mock", "-n", "3", "-q", "-o", "out.json", "--markdown-out", "out.md"],
      t.value,
    );
    expect(code).toBe(0);
    const report = JSON.parse(t.written["out.json"]);
    expect(report.pass_at_1).toBe(1);
    expect(report.cases).toBe(3);
    expect(t.written["out.md"]).toContain("<!-- passk-report -->");
    expect(t.out.join("")).toContain("pass@1");
  });
  it("fails under the threshold and compares to a baseline", async () => {
    const first = io({ "t.jsonl": JSONL });
    await main(["t.jsonl", "--mock", "-n", "4", "-q", "-o", "base.json"], first.value);
    const t = io({ "t.jsonl": JSONL, "base.json": first.written["base.json"] });
    const code = await main(
      [
        "t.jsonl",
        "--mock",
        "--mock-fail-rate",
        "0.9",
        "-n",
        "4",
        "-q",
        "--fail-under",
        "0.8",
        "--compare",
        "base.json",
        "-f",
        "json",
      ],
      t.value,
    );
    expect(code).toBe(1);
    const report = JSON.parse(t.out.join(""));
    expect(report.compare.matched).toBe(3);
    expect(report.pass_at_1).toBeLessThan(0.8);
  });
  it("calls an OpenAI-compatible endpoint and uploads a summary", async () => {
    const calls: { url: string; body: Record<string, unknown>; auth?: string }[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const auth = (init?.headers as Record<string, string>).Authorization;
      calls.push({ url: String(url), body, auth });
      if (String(url).endsWith("/passk-runs"))
        return new Response(JSON.stringify({ data: { id: "run-1" } }), { status: 201 });
      const q = body.messages.at(-1).content as string;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: q.includes("France") ? "Paris" : "5" } }],
        }),
      );
    }) as typeof globalThis.fetch;
    const t = io({ "t.jsonl": JSONL.split("\n").slice(0, 2).join("\n") }, fetch);
    t.value.env = {
      PASSK_API_KEY: "sk-test",
      KOJEN_API_KEY: "kojen_test",
      PASSK_BASE_URL: "http://llm.test/v1",
    };
    const code = await main(["t.jsonl", "-m", "tiny", "-n", "2", "-q", "--upload"], t.value);
    expect(code).toBe(0);
    const chat = calls.filter((c) => c.url === "http://llm.test/v1/chat/completions");
    expect(chat).toHaveLength(4);
    expect(chat[0].auth).toBe("Bearer sk-test");
    expect(chat[0].body.model).toBe("tiny");
    const up = calls.find((c) => c.url === "https://kojen.ai/api/v1/passk-runs")!;
    expect(up.auth).toBe("Bearer kojen_test");
    expect(up.body.pass_at_1).toBe(0.5);
    expect(up.body.base_url_host).toBe("llm.test");
    // Summary only: no prompts or outputs leave the machine.
    expect(JSON.stringify(up.body)).not.toContain("France");
    expect(t.err.join("")).toContain("run-1");
  });
  it("needs a model unless the base URL is a Kojen endpoint", async () => {
    const t = io({ "t.jsonl": JSONL });
    expect(await main(["t.jsonl", "-q"], t.value)).toBe(2);
    expect(t.err.join("")).toMatch(/--model/);
  });
  it("prints help", async () => {
    const t = io({});
    expect(await main(["--help"], t.value)).toBe(0);
    expect(t.out.join("")).toContain("Usage: passk");
  });
});
