// Guided-setup checks used by POST /api/setup-check (onboarding in the chat window and the browser).
// Pure apart from the injected fetch, so every message is unit-tested (setup.test.ts). Each failure says what is
// wrong AND what to do about it. A Groq key is used once for the check and never echoed in a result.
import { normalizeOllamaHost } from "./ollama.ts";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
export const GROQ_KEYS_URL = "https://console.groq.com/keys";
/** Strong-tier default for the guided setup: Groq lists it and it is in the verified price book. */
export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";

export interface CheckResult {
  ok: boolean;
  /** What we found, in one sentence. */
  detail: string;
  /** What to do next. Present on every failure. */
  fix?: string;
}

export interface OllamaCheck extends CheckResult {
  /** Normalized server root that was checked ("" if the host itself was invalid). */
  host: string;
  /** Installed models, largest first (so the UI can suggest a strong local model). */
  models: { name: string; size: number | null }[];
}

export interface GroqCheck extends CheckResult {
  /** Where the key came from: typed into the form, the proxy's GROQ_API_KEY, or nowhere. */
  keySource: "typed" | "env" | "none";
}

const timeout = (ms: number) => AbortSignal.timeout(ms);

/** "llama3" matches "llama3:latest", like Ollama's own CLI. Same rule as app/config.cjs. */
export function ollamaHas(names: string[], model: string): boolean {
  return names.includes(model) || (!model.includes(":") && names.includes(`${model}:latest`));
}

/** Is Ollama reachable at this host, and (if a model is named) is it installed? */
export async function checkOllama(opts: { host?: string; model?: string; fetch: Fetch; timeoutMs?: number }): Promise<OllamaCheck> {
  let host: string;
  try {
    host = normalizeOllamaHost(opts.host);
  } catch (e) {
    return { ok: false, host: "", models: [], detail: (e as Error).message, fix: "Use host:port, for example 127.0.0.1:11434 (Ollama's default)." };
  }
  const model = opts.model?.trim() || "";
  let res: Response;
  try {
    res = await opts.fetch(`${host}/api/tags`, { signal: timeout(opts.timeoutMs ?? 4000) });
  } catch {
    return {
      ok: false,
      host,
      models: [],
      detail: `Couldn't reach Ollama at ${host}.`,
      fix: "Start the Ollama app (or run `ollama serve`). If Ollama runs on another machine or port, set OLLAMA_HOST, for example OLLAMA_HOST=192.168.1.20:11434.",
    };
  }
  if (!res.ok) {
    return { ok: false, host, models: [], detail: `${host} answered HTTP ${res.status} instead of Ollama's model list.`, fix: "Check that OLLAMA_HOST points at an Ollama server (default 127.0.0.1:11434)." };
  }
  let models: OllamaCheck["models"];
  try {
    const body = (await res.json()) as { models?: unknown };
    if (!Array.isArray(body.models)) throw new Error("no models array");
    models = body.models
      .filter((m): m is { name: string; size?: unknown } => !!m && typeof (m as { name?: unknown }).name === "string")
      .map((m) => ({ name: m.name, size: typeof m.size === "number" ? m.size : null }))
      .sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
  } catch {
    return { ok: false, host, models: [], detail: `${host} didn't answer like an Ollama server.`, fix: "Check that OLLAMA_HOST points at Ollama, not another service." };
  }
  if (!models.length) {
    return { ok: false, host, models, detail: `Ollama is running at ${host} but has no models installed.`, fix: "Install one, for example: ollama pull llama3.2" };
  }
  const names = models.map((m) => m.name);
  if (model && !ollamaHas(names, model)) {
    return {
      ok: false,
      host,
      models,
      detail: `${model} isn't installed in Ollama at ${host}.`,
      fix: `Run: ollama pull ${model}  (installed now: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""})`,
    };
  }
  return {
    ok: true,
    host,
    models,
    detail: model ? `Ollama is running at ${host} and ${model} is installed.` : `Ollama is running at ${host} with ${models.length} model${models.length === 1 ? "" : "s"} installed.`,
  };
}

/** Does Groq accept this key, and does it offer the model? The key is sent only to Groq and never returned. */
export async function checkGroq(opts: { key?: string; keySource?: GroqCheck["keySource"]; model?: string; fetch: Fetch; timeoutMs?: number }): Promise<GroqCheck> {
  const key = opts.key?.trim() || "";
  const keySource = key ? (opts.keySource ?? "typed") : "none";
  const model = opts.model?.trim() || DEFAULT_GROQ_MODEL;
  if (!key) {
    return { ok: false, keySource, detail: "No Groq API key.", fix: `Create one at ${GROQ_KEYS_URL} and paste it here, or set GROQ_API_KEY before starting Attic.` };
  }
  let res: Response;
  try {
    res = await opts.fetch(GROQ_MODELS_URL, { headers: { authorization: `Bearer ${key}` }, signal: timeout(opts.timeoutMs ?? 8000) });
  } catch {
    return { ok: false, keySource, detail: "Couldn't reach Groq.", fix: "Check your internet connection (and any proxy or firewall), then check again." };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, keySource, detail: "Groq rejected this key.", fix: `Copy the key again from ${GROQ_KEYS_URL} (Groq keys start with gsk_).` };
  }
  if (res.status === 429) return { ok: false, keySource, detail: "Groq rate-limited the check.", fix: "Wait a minute, then check again." };
  if (!res.ok) return { ok: false, keySource, detail: `Groq answered HTTP ${res.status}.`, fix: "Groq may be having trouble; check again in a moment." };
  let ids: string[];
  try {
    const body = (await res.json()) as { data?: unknown };
    if (!Array.isArray(body.data)) throw new Error("no data array");
    ids = body.data.map((m) => (m as { id?: unknown })?.id).filter((id): id is string => typeof id === "string");
  } catch {
    return { ok: false, keySource, detail: "Groq sent an unexpected model list.", fix: "Check again in a moment." };
  }
  if (!ids.includes(model)) {
    const some = ids.slice(0, 5).join(", ");
    return { ok: false, keySource, detail: `Groq accepted the key but doesn't offer ${model}.`, fix: some ? `Pick a model Groq lists, for example: ${some}.` : "Groq listed no models for this key." };
  }
  return { ok: true, keySource, detail: `Groq accepted the key${keySource === "env" ? " from GROQ_API_KEY" : ""} and offers ${model}.` };
}

export interface SetupCheckBody {
  ollama?: { host?: unknown; model?: unknown };
  groq?: { key?: unknown; model?: unknown };
}

export interface SetupCheckResponse {
  ollama?: OllamaCheck;
  groq?: GroqCheck;
  /** ATTIC_TIERS for a local-first ladder (Ollama $0 first, Groq last) when both checks passed with a model. */
  suggestedTiers: string | null;
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** Runs the checks the body asks for. Defaults (host, key) come from the proxy's own environment. */
export async function runSetupCheck(body: SetupCheckBody, deps: { fetch: Fetch; env: Record<string, string | undefined> }): Promise<SetupCheckResponse> {
  const out: SetupCheckResponse = { suggestedTiers: null };
  const jobs: Promise<void>[] = [];
  if (body.ollama) {
    const host = str(body.ollama.host)?.trim() || deps.env.OLLAMA_HOST || deps.env.OLLAMA_URL || "";
    jobs.push(checkOllama({ host, model: str(body.ollama.model), fetch: deps.fetch }).then((r) => void (out.ollama = r)));
  }
  if (body.groq) {
    const typed = str(body.groq.key)?.trim() || "";
    const key = typed || deps.env.GROQ_API_KEY?.trim() || "";
    jobs.push(checkGroq({ key, keySource: typed ? "typed" : "env", model: str(body.groq.model), fetch: deps.fetch }).then((r) => void (out.groq = r)));
  }
  await Promise.all(jobs);
  const om = str(body.ollama?.model)?.trim();
  if (out.ollama?.ok && om && out.groq?.ok) out.suggestedTiers = `ollama:${om},groq:${str(body.groq?.model)?.trim() || DEFAULT_GROQ_MODEL}`;
  return out;
}
