import { describe, expect, test } from "bun:test";
import { listenError } from "./src/index.ts";
import { explainProviderError, OpenAICompatProvider } from "./src/providers/openaiCompat.ts";
import { ProviderError, type ChatRequest } from "./src/types.ts";

// Fresh-machine failures should read as "what to do", without changing kind/status (the router's retry rules use them).

const REQ: ChatRequest = { messages: [{ role: "user", content: "hi" }] };
async function collect(p: OpenAICompatProvider) {
  let out = "";
  for await (const d of p.stream(REQ, { signal: new AbortController().signal })) out += d;
  return out;
}
function serveStatus(status: number, body: string) {
  return Bun.serve({ port: 0, fetch: () => new Response(body, { status, headers: { "content-type": "application/json" } }) });
}

describe("explainProviderError", () => {
  test("Ollama not running says how to start it", () => {
    const e = explainProviderError(new ProviderError("connection", "ECONNREFUSED: Unable to connect"), "ollama", "http://127.0.0.1:11434/v1", "llama3.2");
    expect(e.kind).toBe("connection");
    expect(e.message).toContain("can't reach Ollama at http://127.0.0.1:11434");
    expect(e.message).toContain("ollama serve");
  });

  test("Ollama model not pulled says which pull to run, keeps the HTTP prefix", () => {
    const e = explainProviderError(
      new ProviderError("http", 'HTTP 404: {"error":{"message":"model \\"qwen3\\" not found, try pulling it first"}}', 404),
      "ollama", "http://127.0.0.1:11434/v1", "qwen3",
    );
    expect(e.status).toBe(404);
    expect(e.message).toStartWith('HTTP 404: model "qwen3" not found');
    expect(e.message).toContain("ollama pull qwen3");
  });

  test("Groq 401 points at the key", () => {
    const e = explainProviderError(new ProviderError("http", 'HTTP 401: {"error":{"message":"Invalid API Key"}}', 401), "groq", "https://api.groq.com/openai/v1", "m");
    expect(e.message).toStartWith("HTTP 401: Invalid API Key.");
    expect(e.message).toContain("GROQ_API_KEY");
  });

  test("keeps status, Retry-After and the 413 prefix the step router matches", () => {
    const rate = explainProviderError(new ProviderError("http", 'HTTP 429: {"error":{"message":"Rate limit reached"}}', 429, 1500), "groq", "u", "m");
    expect(rate.status).toBe(429);
    expect(rate.retryAfterMs).toBe(1500);
    expect(rate.message).toBe("HTTP 429: Rate limit reached");
    const big = explainProviderError(new ProviderError("http", 'HTTP 413: {"error":{"message":"Request too large"}}', 413), "groq", "u", "m");
    expect(big.message).toMatch(/\b413\b|too large/i);
  });

  test("other errors pass through untouched", () => {
    const stall = new ProviderError("stall", "no token for 800ms");
    expect(explainProviderError(stall, "ollama", "u", "m")).toBe(stall);
    const plain = new ProviderError("http", "HTTP 500: boom", 500);
    expect(explainProviderError(plain, "groq", "u", "m")).toBe(plain);
  });
});

describe("OpenAICompatProvider error copy", () => {
  test("closed Ollama port gives the start-Ollama message", async () => {
    const s = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = s.port;
    s.stop(true);
    const err = await collect(new OpenAICompatProvider({ name: "ollama", baseUrl: `http://127.0.0.1:${port}/v1`, model: "m" })).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("connection");
    expect((err as ProviderError).message).toContain(`can't reach Ollama at http://127.0.0.1:${port}`);
  });

  test("Ollama 404 for a missing model suggests ollama pull", async () => {
    const s = serveStatus(404, JSON.stringify({ error: { message: 'model "tiny" not found, try pulling it first' } }));
    try {
      const err = await collect(new OpenAICompatProvider({ name: "ollama", baseUrl: `http://127.0.0.1:${s.port}/v1`, model: "tiny" })).catch((e) => e);
      expect((err as ProviderError).status).toBe(404);
      expect((err as ProviderError).message).toContain("ollama pull tiny");
    } finally {
      s.stop(true);
    }
  });
});

describe("listenError", () => {
  test("a busy port names the port and the PORT fix", () => {
    const a = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    try {
      let caught: unknown;
      try {
        Bun.serve({ port: a.port, hostname: "127.0.0.1", fetch: () => new Response("") }).stop(true);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeDefined();
      expect(listenError(caught, "127.0.0.1", a.port!)).toBe(
        `port ${a.port} is already in use (another Attic, or another dev server). Stop it, or pick another port: PORT=${a.port! + 1} bun start`,
      );
    } finally {
      a.stop(true);
    }
  });

  test("3000 suggests 3001", () => {
    expect(listenError(Object.assign(new Error("Failed to start server. Is port 3000 in use?"), { code: "EADDRINUSE" }), "127.0.0.1", 3000)).toContain("PORT=3001 bun start");
  });
});
