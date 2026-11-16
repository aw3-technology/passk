// A small JSON Schema subset, enough to check structured model output without a dependency:
// type (incl. arrays of types), properties, required, additionalProperties: false, items, enum,
// const, minimum / maximum, minLength / maxLength, minItems / maxItems, pattern.

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

const typeMatches = (actual: string, wanted: string) =>
  actual === wanted || (wanted === "number" && actual === "integer");

const deepEqual = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Returns a list of problems; empty means the value is valid. */
export function validateSchema(value: unknown, schema: JsonSchema, path = "$"): string[] {
  const errs: string[] = [];
  const t = typeOf(value);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((w) => typeMatches(t, w))) {
      errs.push(`${path}: expected ${types.join(" | ")}, got ${t}`);
      return errs;
    }
  }
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, value)))
    errs.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
  if ("const" in schema && !deepEqual(schema.const, value))
    errs.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum)
      errs.push(`${path}: must be ≥ ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      errs.push(`${path}: must be ≤ ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength)
      errs.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      errs.push(`${path}: longer than ${schema.maxLength}`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value))
      errs.push(`${path}: doesn't match /${schema.pattern}/`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      errs.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      errs.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items)
      value.forEach((v, i) => errs.push(...validateSchema(v, schema.items!, `${path}[${i}]`)));
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? [])
      if (!(key in obj)) errs.push(`${path}: missing required "${key}"`);
    const props = schema.properties ?? {};
    for (const [key, v] of Object.entries(obj)) {
      if (props[key]) errs.push(...validateSchema(v, props[key], `${path}.${key}`));
      else if (schema.additionalProperties === false)
        errs.push(`${path}: unexpected property "${key}"`);
      else if (typeof schema.additionalProperties === "object")
        errs.push(...validateSchema(v, schema.additionalProperties, `${path}.${key}`));
    }
  }
  return errs;
}

/**
 * Pulls the JSON value out of a model reply: the whole reply, a ```json fenced block, or the
 * first {...} / [...] span. Returns undefined when there is none.
 */
export function extractJson(text: string): unknown {
  const attempts = [text.trim()];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) attempts.push(fence[1].trim());
  const obj = text.indexOf("{");
  const arr = text.indexOf("[");
  const start = obj < 0 ? arr : arr < 0 ? obj : Math.min(obj, arr);
  if (start >= 0) {
    const close = text[start] === "{" ? "}" : "]";
    const end = text.lastIndexOf(close);
    if (end > start) attempts.push(text.slice(start, end + 1));
  }
  for (const a of attempts) {
    try {
      return JSON.parse(a);
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}
