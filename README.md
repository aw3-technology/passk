# passk

**pass@1, pass@k and pass^k, with confidence intervals, for any OpenAI-compatible model.**
A zero-dependency CLI and GitHub Action that tells you whether your LLM or agent is _reliable_,
not just whether it got lucky once.

<!-- Badges: enable once the repo and npm package exist. -->
<!-- [![npm](https://img.shields.io/npm/v/passk)](https://www.npmjs.com/package/passk) -->
<!-- [![CI](https://github.com/kojen-ai/passk/actions/workflows/ci.yml/badge.svg)](https://github.com/kojen-ai/passk/actions/workflows/ci.yml) -->
<!-- [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) -->

```text
$ npx passk tests.jsonl --model gpt-4o-mini -n 8

  Model              gpt-4o-mini
  Cases × samples    40 × 8
  pass@1             81.3% (95% CI 77.2%–84.7%)
  pass@8             95.0%
  pass^8             52.5%
  Flaky cases        17
```

(Illustrative output.) A model that passes 81% of single tries can still fail at least one of
eight tries on almost half of the cases. pass^k is the number your users feel.

- Works with **any OpenAI-compatible endpoint**: OpenAI, Kojen deployments, vLLM, Ollama,
  LiteLLM, OpenRouter, Together, Groq, Azure OpenAI gateways.
- Runs every case **N times** with concurrency, retries (429/5xx, honouring `Retry-After`) and
  timeouts.
- Graders: **exact**, **contains**, **regex**, **json-schema**, and an **LLM judge** (any
  OpenAI-compatible model).
- Statistics: unbiased **pass@k**, unbiased **pass^k**, **Wilson** 95% intervals, a **flaky-case**
  list, and **McNemar's** paired test against a baseline.
- Output as a terminal table, JSON or Markdown; `--fail-under` for CI gates.
- Node ≥ 20, no runtime dependencies. MIT.

## Quickstart

```sh
# OpenAI
export PASSK_API_KEY=sk-...
npx passk tests.jsonl --model gpt-4o-mini --samples 5

# Try it without any API: answers with each case's expected value
npx passk tests.jsonl --mock --mock-fail-rate 0.2
```

> `npx passk` works once the package is published to npm. Until then, run from a checkout:
> `npm install && npm run build && node dist/bin.js tests.jsonl ...`

## Endpoints

The base URL is anything that serves `POST {base}/chat/completions`. The key is read from
`PASSK_API_KEY` (falling back to `OPENAI_API_KEY`) and sent as `Authorization: Bearer`.

```sh
# A Kojen deployment (the model is set by the deployment, so --model is optional)
PASSK_API_KEY=kojen_dk_... npx passk tests.jsonl \
  --base-url https://kojen.ai/api/v1/endpoints/<deployment-id>

# OpenAI
PASSK_API_KEY=sk-... npx passk tests.jsonl --base-url https://api.openai.com/v1 -m gpt-4o-mini

# vLLM
npx passk tests.jsonl --base-url http://localhost:8000/v1 -m Qwen/Qwen3-8B

# Ollama
npx passk tests.jsonl --base-url http://localhost:11434/v1 -m llama3.1:8b
```

`PASSK_BASE_URL` / `OPENAI_BASE_URL` and `PASSK_MODEL` work as env alternatives.

## Test set format

JSONL, one case per line (a JSON array also works):

```jsonl
{"id": "capital", "input": "Capital of Australia? City only.", "expected": "Canberra", "grader": {"type": "exact", "ignoreCase": true}}
{"id": "math", "input": "17 * 23? Number only.", "expected": "391"}
{"id": "multi-turn", "input": [{"role": "system", "content": "You are terse."}, {"role": "user", "content": "Say hi"}], "expected": "hi", "grader": "contains"}
```

Or CSV with a header row:

```csv
id,input,expected,grader
capital,"Capital of Australia? City only.",Canberra,exact
iso,"4 July 2026 in ISO 8601?",,"{""type"":""regex"",""pattern"":""2026-07-04""}"
```

| Field      | Required | Meaning                                                                                      |
| ---------- | -------- | -------------------------------------------------------------------------------------------- |
| `input`    | yes      | A prompt string or a list of `{role, content}` messages (`prompt`/`question` also accepted). |
| `expected` | depends  | The reference answer; a list means "any of these". Needed by exact/contains.                 |
| `grader`   | no       | A grader name or config object. Defaults to `--grader` (default `exact`).                    |
| `id`       | no       | Stable case id; used to match cases against a baseline. Defaults to the line number.         |
| `system`   | no       | Per-case system prompt (overrides `--system`).                                               |

See [`examples/smoke.jsonl`](examples/smoke.jsonl).

## Graders

| Grader        | Config                                        | Passes when                                                                        |
| ------------- | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `exact`       | `ignoreCase`                                  | The reply equals `expected` after trimming and collapsing whitespace.              |
| `contains`    | `value` (string or list), `all`, `ignoreCase` | The reply contains `value` (or `expected`); with `all`, every listed string.       |
| `regex`       | `pattern`, `flags`                            | The reply matches the pattern (or `expected` as a pattern).                        |
| `json-schema` | `schema`, `equals`                            | The reply holds JSON (bare, fenced or embedded) that validates against the schema. |
| `llm-judge`   | `rubric`                                      | A judge model says it passes, given the task, reference, rubric and reply.         |

The JSON-schema grader supports `type`, `properties`, `required`, `additionalProperties`,
`items`, `enum`, `const`, `minimum`/`maximum`, `minLength`/`maxLength`, `minItems`/`maxItems` and
`pattern`.

The LLM judge uses its own endpoint:

```sh
PASSK_JUDGE_API_KEY=sk-... npx passk tests.jsonl -m llama3.1:8b \
  --base-url http://localhost:11434/v1 \
  --judge-base-url https://api.openai.com/v1 --judge-model gpt-4o
```

A failed call (after retries) counts as a failed sample, so an outage can't raise your score.

## What the numbers mean

For each case passk draws `n` samples and counts `c` correct.

- **pass@1**: the mean of `c / n` across cases: how often a single try passes. The 95% Wilson
  interval is computed over all samples.
- **pass@k** (Chen et al., 2021): the chance that _at least one_ of `k` tries passes, using the
  unbiased estimator `1 − C(n−c, k) / C(n, k)`. Useful when you can retry or pick the best.
- **pass^k** (Yao et al., 2024, τ-bench): the chance that _all_ `k` tries pass,
  `C(c, k) / C(n, k)`. The reliability number: an agent that runs a task every day needs pass^k,
  not pass@k.
- **Flaky cases**: cases with `0 < c < n`. They are where prompt and model changes show up first.
- **McNemar's test** (`--compare`): each case counts as passing when most of its samples pass;
  the test looks only at cases that changed (improved vs regressed) and gives a two-sided p-value
  (exact binomial under 25 changed cases, continuity-corrected chi-square above).

Pick `k ≤ n`; by default passk reports `k = 1, 2, 4, …, n`. Use `-k 1,3,5` to choose.

## Options

```text
passk <tests.jsonl|tests.csv> [options]

  -m, --model <id>            --base-url <url>         --system <text>
  --temperature <t>           --max-tokens <n>
  -n, --samples <n> (5)       -k, --k <list>           -c, --concurrency <n> (4)
  --retries <n> (3)           --timeout <ms> (60000)
  -g, --grader <name>         --judge-model <id>       --judge-base-url <url>
  -f, --format table|json|markdown                     -o, --out <report.json>
  --markdown-out <file>       --name <label>           --compare <baseline.json>
  --fail-under <x>            --fail-on-regression     --upload
  --mock                      --mock-fail-rate <x>     -q, --quiet
```

Exit codes: `0` ok, `1` a threshold failed (or a run error), `2` bad usage.

## Comparing against a baseline

```sh
npx passk tests.jsonl -m gpt-4o-mini -n 8 --out baseline.json
# ...change the prompt or model...
npx passk tests.jsonl -m gpt-4o-mini -n 8 --compare baseline.json --fail-on-regression
```

```text
  vs baseline pass@1  78.1% → 84.4% (+6.3 pts)
  McNemar             5 improved, 1 regressed, p = 0.2188 → no significant difference
```

(Illustrative output.) A 6-point gain on 40 cases can easily be noise; passk says so.

## GitHub Action

`action.yml` runs passk, writes the table to the job summary and posts (or updates in place) a PR
comment.

```yaml
# .github/workflows/passk.yml
name: passk
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  reliability:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: kojen-ai/passk@v0
        with:
          test-set: evals/tests.jsonl
          model: gpt-4o-mini
          base-url: https://api.openai.com/v1
          samples: 5
          fail-under: 0.8
          baseline: evals/baseline.json
        env:
          PASSK_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

Inputs: `test-set`, `model`, `base-url`, `samples`, `concurrency`, `grader`, `judge-model`,
`fail-under`, `baseline`, `fail-on-regression`, `comment`, `upload`, `passk-version`,
`github-token`. Outputs: `pass-at-1`, `report`.

To test a Kojen deployment, set `base-url: https://kojen.ai/api/v1/endpoints/<deployment-id>` and
`PASSK_API_KEY: ${{ secrets.KOJEN_DEPLOYMENT_KEY }}`.

## Uploading to Kojen

`--upload` sends the run summary to your [Kojen](https://kojen.ai) account, where runs appear
under Evaluations so you can track reliability across commits:

```sh
KOJEN_API_KEY=kojen_... npx passk tests.jsonl -m gpt-4o-mini --upload --name "main@$(git rev-parse --short HEAD)"
```

Only aggregate numbers and per-case pass counts are sent (`POST /api/v1/passk-runs`), never
prompts or model outputs. The API key needs the `write` scope. `KOJEN_BASE_URL` overrides the host.

## Library use

```ts
import { runCases, summarise, parseTestSet, formatMarkdown } from "passk";

const cases = parseTestSet(await fs.readFile("tests.jsonl", "utf8"), "tests.jsonl");
const results = await runCases(cases, {
  client: { baseUrl: "http://localhost:11434/v1", model: "llama3.1:8b" },
  samples: 5,
});
console.log(
  formatMarkdown(summarise(results, { model: "llama3.1:8b", grader: "exact", version: "lib" })),
);
```

## Development

```sh
npm install
npm test          # vitest; no network
npm run typecheck
npm run build     # dist/
```

The statistics are adapted from Kojen's evaluation engine and kept in sync with it.

## License

MIT © Kojen
