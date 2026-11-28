import type { ChatRequest } from "./types.ts";

/** Returns a problem description if the finished text is unacceptable for this request, else null. */
export type Verifier = (text: string) => string | null;

const kind = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

function typeMatches(v: unknown, t: string): boolean {
  if (t === "integer") return typeof v === "number" && Number.isInteger(v);
  if (t === "number") return typeof v === "number";
  return kind(v) === t;
}

/** Light JSON-Schema check: top-level type, required keys, and the `type` of properties that are present. Not a full validator. */
export function checkSchema(v: unknown, schema: any): string | null {
  if (typeof schema?.type === "string" && !typeMatches(v, schema.type)) return `expected ${schema.type}, got ${kind(v)}`;
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>;
    const missing = (Array.isArray(schema?.required) ? schema.required : []).filter((k: string) => !(k in obj));
    if (missing.length) return `missing required key(s): ${missing.join(", ")}`;
    for (const [k, def] of Object.entries<any>(schema?.properties ?? {})) {
      if (k in obj && typeof def?.type === "string" && !typeMatches(obj[k], def.type)) return `"${k}" should be ${def.type}`;
    }
  }
  return null;
}

/**
 * Only structured-output requests are verified. The answer is buffered (not streamed) so invalid output
 * can be discarded and retried on the next tier instead of being sent to the client.
 */
export function verifierFor(req: ChatRequest): Verifier | undefined {
  const rf = req.response_format;
  if (!rf || (rf.type !== "json_object" && rf.type !== "json_schema")) return undefined;
  const schema = rf.type === "json_schema" ? rf.json_schema?.schema : undefined;
  return (text) => {
    let v: unknown;
    try {
      v = JSON.parse(text.trim());
    } catch {
      return "output is not valid JSON";
    }
    if (rf.type === "json_object" && kind(v) !== "object") return "json_object mode requires a JSON object";
    return schema ? checkSchema(v, schema) : null;
  };
}
