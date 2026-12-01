import { describe, expect, test } from "bun:test";
import { checkGroq, checkOllama, runSetupCheck, ollamaHas, DEFAULT_GROQ_MODEL, GROQ_MODELS_URL } from "./src/setup.ts";
import { createApp } from "./src/index.ts";
import { MockProvider } from "./src/providers/mock.ts";

const SECRET = "gsk_SETUP_SECRET_xyz";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tags = (...m: [string, number][]) => json({ models: m.map(([name, size]) => ({ name, size })) });
const groqList = (...ids: string[]) => json({ data: ids.map((id) => ({ id })) });
const down = async (): Promise<Response> => { throw new TypeError("fetch failed"); };

describe("checkOllama", () => {
  test("running with the model installed; models listed largest first", async () => {
    let url = "";
    const r = await checkOllama({ host: "127.0.0.1", model: "llama3.2", fetch: async (u) => { url = u; return tags(["llama3.2:latest", 2e9], ["qwen2.5:14b", 9e9]); } });
    expect(url).toBe("http://127.0.0.1:11434/api/tags");
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("llama3.2 is installed");
    expect(r.models.map((m) => m.name)).toEqual(["qwen2.5:14b", "llama3.2:latest"]);
  });
  test("not reachable: says to start Ollama or set OLLAMA_HOST", async () => {
    const r = await checkOllama({ host: "10.0.0.5:11434", fetch: down });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("Couldn't reach Ollama at http://10.0.0.5:11434");
    expect(r.fix).toContain("ollama serve");
    expect(r.fix).toContain("OLLAMA_HOST");
  });
  test("model missing: tells you the exact pull command", async () => {
    const r = await checkOllama({ model: "mistral", fetch: async () => tags(["llama3.2:latest", 1]) });
    expect(r.ok).toBe(false);
    expect(r.fix).toContain("ollama pull mistral");
    expect(r.fix).toContain("llama3.2:latest");
  });
  test("no models, wrong service, bad host each get their own fix", async () => {
    const none = await checkOllama({ fetch: async () => json({ models: [] }) });
    expect(none.fix).toContain("ollama pull");
    const http = await checkOllama({ fetch: async () => new Response("nope", { status: 404 }) });
    expect(http.detail).toContain("HTTP 404");
    const wrong = await checkOllama({ fetch: async () => json({ hello: 1 }) });
    expect(wrong.detail).toContain("didn't answer like an Ollama server");
    const bad = await checkOllama({ host: "ftp://x", fetch: down });
    expect(bad.ok).toBe(false);
    expect(bad.host).toBe("");
    expect(bad.fix).toContain("host:port");
  });
  test("ollamaHas matches :latest like the Ollama CLI", () => {
    expect(ollamaHas(["llama3:latest"], "llama3")).toBe(true);
    expect(ollamaHas(["llama3:8b"], "llama3")).toBe(false);
  });
});

describe("checkGroq", () => {
  test("valid key and model: sends the key only to Groq, never returns it", async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const r = await checkGroq({ key: SECRET, fetch: async (u, i) => { seen = { url: u, auth: new Headers(i?.headers).get("authorization") }; return groqList("openai/gpt-oss-20b", DEFAULT_GROQ_MODEL); } });
    expect(seen).toEqual({ url: GROQ_MODELS_URL, auth: `Bearer ${SECRET}` });
    expect(r.ok).toBe(true);
    expect(r.keySource).toBe("typed");
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
  test("each failure has a fix", async () => {
    const none = await checkGroq({ fetch: down });
    expect(none).toMatchObject({ ok: false, keySource: "none" });
    expect(none.fix).toContain("console.groq.com/keys");
    expect((await checkGroq({ key: "bad", fetch: async () => new Response("", { status: 401 }) })).detail).toContain("rejected");
    expect((await checkGroq({ key: "k", fetch: async () => new Response("", { status: 429 }) })).fix).toContain("Wait a minute");
    expect((await checkGroq({ key: "k", fetch: async () => new Response("", { status: 503 }) })).detail).toContain("HTTP 503");
    expect((await checkGroq({ key: "k", fetch: down })).detail).toContain("Couldn't reach Groq");
    const missing = await checkGroq({ key: "k", model: "no-such-model", fetch: async () => groqList("a", "b") });
    expect(missing.detail).toContain("doesn't offer no-such-model");
    expect(missing.fix).toContain("a, b");
  });
});

describe("runSetupCheck", () => {
  const fetchBoth = async (u: string) => (u.includes("groq") ? groqList(DEFAULT_GROQ_MODEL) : tags(["llama3.2", 1]));
  test("both pass: suggests a local-first ladder (Ollama $0, then Groq)", async () => {
    const r = await runSetupCheck({ ollama: { model: "llama3.2" }, groq: { key: SECRET } }, { fetch: fetchBoth, env: {} });
    expect(r.suggestedTiers).toBe(`ollama:llama3.2,groq:${DEFAULT_GROQ_MODEL}`);
  });
  test("falls back to OLLAMA_HOST and GROQ_API_KEY from the proxy env", async () => {
    const urls: string[] = [];
    const r = await runSetupCheck({ ollama: {}, groq: {} }, { fetch: async (u) => { urls.push(u); return fetchBoth(u); }, env: { OLLAMA_HOST: "192.168.1.9:11500", GROQ_API_KEY: SECRET } });
    expect(urls).toContain("http://192.168.1.9:11500/api/tags");
    expect(r.groq?.keySource).toBe("env");
    expect(r.suggestedTiers).toBeNull(); // no Ollama model named
  });
});

describe("POST /api/setup-check", () => {
  const mk = (extra: object) => {
    const m = new MockProvider("mock");
    const app = createApp({ tiers: [m, m], log: () => {}, ...extra } as never);
    return (body: unknown) => app.request("http://127.0.0.1/api/setup-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  };
  test("runs the checks with the injected fetch and never echoes the key", async () => {
    const post = mk({ setup: { env: {}, fetch: async (u: string) => (u.includes("groq") ? groqList(DEFAULT_GROQ_MODEL) : tags(["llama3.2", 1])) } });
    const r = await post({ ollama: { model: "llama3.2" }, groq: { key: SECRET } });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain(SECRET);
    const b = JSON.parse(text);
    expect(b.ollama.ok).toBe(true);
    expect(b.groq.ok).toBe(true);
  });
  test("empty body is a 400", async () => {
    expect((await mk({ setup: { env: {}, fetch: down } })({})).status).toBe(400);
  });
  test("disabled in demo mode", async () => {
    const post = mk({ setup: { env: {}, fetch: down }, demo: { perIpPerWindow: 5, windowMs: 60_000, dailyCap: 10, maxConcurrent: 2, maxPromptChars: 1000 } });
    expect((await post({ groq: { key: SECRET } })).status).toBe(403);
  });
});
