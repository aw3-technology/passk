// A minimal OpenAI-compatible chat completions client: works with Kojen deployment endpoints,
// OpenAI, vLLM, Ollama, LiteLLM, OpenRouter and anything else that speaks /chat/completions.
import type { ChatMessage } from "./testset.js";

export interface ClientOptions {
  /** e.g. https://api.openai.com/v1, http://localhost:11434/v1, https://kojen.ai/api/v1/endpoints/<id> */
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  /** Retries after the first attempt, on 429, 5xx, timeouts and network errors. */
  retries?: number;
  fetch?: typeof fetch;
  /** Overridable for tests. */
  sleep?: (ms: number) => Promise<void>;
  headers?: Record<string, string>;
}

export interface Completion {
  content: string;
  latencyMs: number;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  attempts: number;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}

export function chatUrl(baseUrl: string) {
  const base = baseUrl.replace(/\/+$/, "");
  return /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const retryable = (e: unknown) =>
  e instanceof HttpError
    ? e.status === 408 || e.status === 409 || e.status === 429 || e.status >= 500
    : true; // network errors, timeouts

/** Exponential backoff with full jitter, capped at 20 s; honours Retry-After when given. */
export function backoffMs(attempt: number, retryAfterMs?: number, random = Math.random) {
  if (retryAfterMs !== undefined && retryAfterMs >= 0) return Math.min(retryAfterMs, 60_000);
  return Math.round(Math.min(20_000, 500 * 2 ** attempt) * (0.5 + random() / 2));
}

function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return secs * 1000;
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

export async function complete(
  opts: ClientOptions,
  messages: ChatMessage[],
  extra: Record<string, unknown> = {},
): Promise<Completion> {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const retries = opts.retries ?? 3;
  const body: Record<string, unknown> = { model: opts.model, messages, ...extra };
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const started = Date.now();
    try {
      const resp = await doFetch(chatUrl(opts.baseUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
          ...opts.headers,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      });
      const text = await resp.text();
      if (!resp.ok) {
        let message = text.slice(0, 300);
        try {
          const j = JSON.parse(text);
          message = j?.error?.message ?? j?.error ?? message;
        } catch {
          // not JSON
        }
        throw new HttpError(
          resp.status,
          `HTTP ${resp.status}: ${message}`,
          parseRetryAfter(resp.headers.get("retry-after")),
        );
      }
      const data = JSON.parse(text);
      const content = data?.choices?.[0]?.message?.content;
      return {
        content:
          typeof content === "string" ? content : content == null ? "" : JSON.stringify(content),
        latencyMs: Date.now() - started,
        usage: data?.usage,
        attempts: attempt + 1,
      };
    } catch (e) {
      lastError = e;
      if (attempt === retries || !retryable(e)) break;
      await sleep(backoffMs(attempt, e instanceof HttpError ? e.retryAfterMs : undefined));
    }
  }
  if (lastError instanceof Error && lastError.name === "TimeoutError")
    throw new Error(`Timed out after ${opts.timeoutMs ?? 60_000} ms`);
  throw lastError;
}
