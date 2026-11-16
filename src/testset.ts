// Test sets: JSONL (one case per line) or CSV (header row: input, expected, and optionally id,
// grader, system). A case's `grader` may be a grader name ("exact") or a config object; in CSV
// it may be a name or a JSON object.
import type { GraderConfig } from "./graders.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface TestCase {
  id: string;
  /** A prompt string, or a full message list. */
  input: string | ChatMessage[];
  expected?: unknown;
  grader?: GraderConfig;
  /** Per-case system prompt (overrides --system). */
  system?: string;
}

export function parseTestSet(text: string, filename = "tests.jsonl"): TestCase[] {
  const isCsv = /\.csv$/i.test(filename);
  const raw = isCsv ? parseCsvRecords(text) : parseJsonl(text);
  return raw.map((r, i) => normaliseCase(r, i, isCsv));
}

function parseJsonl(text: string): Record<string, unknown>[] {
  const trimmed = text.trim();
  // Accept a plain JSON array too.
  if (trimmed.startsWith("[")) {
    const arr = JSON.parse(trimmed);
    if (!Array.isArray(arr)) throw new Error("Expected a JSON array of cases");
    return arr;
  }
  const out: Record<string, unknown>[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim() || line.trim().startsWith("//")) return;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new Error(`Line ${i + 1} is not valid JSON`);
    }
  });
  return out;
}

/** RFC 4180 CSV: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f !== "")) rows.push(row);
  return rows;
}

function parseCsvRecords(text: string): Record<string, unknown>[] {
  const [header, ...rows] = parseCsv(text.replace(/^﻿/, ""));
  if (!header) return [];
  const cols = header.map((h) => h.trim().toLowerCase());
  return rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] ?? ""])));
}

function normaliseCase(r: Record<string, unknown>, i: number, fromCsv: boolean): TestCase {
  if (!r || typeof r !== "object") throw new Error(`Case ${i + 1} is not an object`);
  const input = r.input ?? r.prompt ?? r.question ?? r.messages;
  if (typeof input !== "string" && !Array.isArray(input))
    throw new Error(`Case ${i + 1} needs an "input" (a string or a list of messages)`);
  if (typeof input === "string" && !input.trim())
    throw new Error(`Case ${i + 1} has an empty input`);
  let grader = r.grader as GraderConfig | undefined;
  if (fromCsv && typeof grader === "string") {
    const g = grader.trim();
    grader = g.startsWith("{") ? JSON.parse(g) : g ? (g as GraderConfig) : undefined;
  }
  let expected = r.expected ?? r.answer ?? r.output;
  if (fromCsv && expected === "") expected = undefined;
  return {
    id: r.id !== undefined && r.id !== "" ? String(r.id) : String(i + 1),
    input: input as TestCase["input"],
    expected,
    grader,
    system: typeof r.system === "string" && r.system ? r.system : undefined,
  };
}

export function toMessages(c: TestCase, defaultSystem?: string): ChatMessage[] {
  const messages: ChatMessage[] =
    typeof c.input === "string" ? [{ role: "user", content: c.input }] : [...c.input];
  const system = c.system ?? defaultSystem;
  if (system && messages[0]?.role !== "system")
    messages.unshift({ role: "system", content: system });
  return messages;
}

export const inputText = (c: TestCase) =>
  typeof c.input === "string" ? c.input : c.input.map((m) => `${m.role}: ${m.content}`).join("\n");
