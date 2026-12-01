import { describe, expect, test } from "bun:test";
import { createApp, providersFromEnv } from "./src/index.ts";
import { MockProvider, DEFAULT_SCRIPT, type MockOptions } from "./src/providers/mock.ts";
import { cleanContinuation, route } from "./src/router.ts";
import { monitor } from "./src/streamMonitor.ts";
import { ProviderError, type ChatRequest, type Provider, type StreamOptions } from "./src/types.ts";

const FAST = { tokenDelayMs: 1 };
const REQ: ChatRequest = { messages: [{ role: "user", content: "hi" }], stream: true };

/** Wraps a provider and records the AbortSignal of each stream() call. */
class Spy implements Provider {
  signals: AbortSignal[] = [];
  continuations: (string | undefined)[] = [];
  constructor(private inner: Provider) {}
  get name() {
    return this.inner.name;
  }
  stream(req: ChatRequest, opts: StreamOptions) {
    this.signals.push(opts.signal);
    this.continuations.push(opts.continuation);
    return this.inner.stream(req, opts);
  }
}

function setup(primary: MockOptions = {}, fallback: MockOptions = {}, extra: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const p = new Spy(new MockProvider("gemini", { ...FAST, ...primary }));
  const f = new Spy(new MockProvider("claude", { ...FAST, ...fallback }));
  const app = createApp({ primary: p, fallback: f, log: (m) => logs.push(m), ...extra });
  return { app, p, f, logs };
}

async function post(app: ReturnType<typeof createApp>, body: object, headers: Record<string, string> = {}) {
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

interface Parsed {
  raw: string;
  events: string[];
  text: string;
  finishReasons: string[];
  done: number;
  errors: string[];
}
function parse(raw: string): Parsed {
  const events = raw.split("\n\n").filter(Boolean).map((e) => e.replace(/^data: /, ""));
  let text = "";
  const finishReasons: string[] = [];
  const errors: string[] = [];
  let done = 0;
  for (const e of events) {
    if (e === "[DONE]") {
      done++;
      continue;
    }
    const j = JSON.parse(e);
    if (j.error) errors.push(j.error.message);
    const ch = j.choices?.[0];
    if (ch?.delta?.content) text += ch.delta.content;
    if (ch?.finish_reason) finishReasons.push(ch.finish_reason);
  }
  return { raw, events, text, finishReasons, done, errors };
}
async function stream(app: ReturnType<typeof createApp>, body: object = REQ) {
  const res = await post(app, { ...REQ, ...body });
  expect(res.status).toBe(200);
  return parse(await res.text());
}

describe("normal streaming", () => {
  test("Gemini (primary) streams the full text, no handoff", async () => {
    const { app, f, logs } = setup();
    const r = await stream(app);
    expect(r.text).toBe(DEFAULT_SCRIPT);
    expect(f.signals.length).toBe(0);
    expect(logs.some((l) => l.includes("[handoff]"))).toBe(false);
  });

  test("Claude streams the full text when it is the primary", async () => {
    const claude = new MockProvider("claude", FAST);
    const app = createApp({ primary: claude, fallback: new MockProvider("gemini", FAST), log: () => {} });
    expect((await stream(app)).text).toBe(DEFAULT_SCRIPT);
  });
});

describe("failover", () => {
  for (const n of [5, 10, 20]) {
    test(`Gemini fails after ${n} tokens -> one continuous response`, async () => {
      const { app, p, f, logs } = setup();
      const r = await stream(app, { simulateFailAfterTokens: n });
      expect(r.text).toBe(DEFAULT_SCRIPT);
      // The fallback got exactly the text the client had already received.
      const delivered = DEFAULT_SCRIPT.match(/\S+\s*/g)!.slice(0, n).join("");
      expect(f.continuations[0]).toBe(delivered);
      expect(p.signals[0]!.aborted).toBe(true); // upstream cleaned up
      expect(logs.some((l) => l.includes("[handoff] gemini -> claude"))).toBe(true);
      expect(r.finishReasons).toEqual(["stop"]);
      expect(r.done).toBe(1);
    });
  }

  test("x-attic-simulate-fail-after header works", async () => {
    const { app, f } = setup();
    const res = await post(app, REQ, { "x-attic-simulate-fail-after": "7" });
    const r = parse(await res.text());
    expect(r.text).toBe(DEFAULT_SCRIPT);
    expect(f.signals.length).toBe(1);
  });

  test("inter-token stall (>800ms) triggers handoff", async () => {
    const { app, f, logs } = setup({ simulatedFailureKind: "stall" });
    const t0 = performance.now();
    const r = await stream(app, { simulateFailAfterTokens: 5 });
    const elapsed = performance.now() - t0;
    expect(r.text).toBe(DEFAULT_SCRIPT);
    expect(f.signals.length).toBe(1);
    expect(logs.some((l) => l.includes("stall"))).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(780);
    expect(elapsed).toBeLessThan(2000); // detected at ~800ms, not after the 5s stall
  });

  test("a slow-but-alive stream (gaps < 800ms) does not trigger handoff", async () => {
    const { app, f } = setup({ tokenDelayMs: 50 }, {}, { stallMs: 800 });
    const r = await stream(app, { messages: [{ role: "user", content: "x" }] });
    expect(r.text).toBe(DEFAULT_SCRIPT);
    expect(f.signals.length).toBe(0);
  }, 15000);

  test("upstream HTTP 503 before any token -> fallback answers fully", async () => {
    const { app, f, logs } = setup({ failure: { kind: "http", status: 503 } }, {}, { retry: { maxRetries: 0 } });
    const r = await stream(app);
    expect(r.text).toBe(DEFAULT_SCRIPT);
    expect(f.continuations[0]).toBeUndefined(); // nothing delivered, plain request
    expect(logs.some((l) => l.includes("http"))).toBe(true);
  });

  test("interrupted stream (ends without completion) -> handoff", async () => {
    const { app, f } = setup({ failure: { kind: "interrupted", afterTokens: 8 } });
    const r = await stream(app);
    expect(r.text).toBe(DEFAULT_SCRIPT);
    expect(f.signals.length).toBe(1);
  });

  test("connection failure mid-stream -> handoff", async () => {
    const { app } = setup({ failure: { kind: "connection", afterTokens: 12 } });
    expect((await stream(app)).text).toBe(DEFAULT_SCRIPT);
  });

  test("both providers fail -> partial text, one error event, one [DONE], no stop chunk", async () => {
    const { app } = setup(
      { failure: { kind: "connection", afterTokens: 5 } },
      { failure: { kind: "http", status: 500 } },
    );
    const r = await stream(app);
    expect(r.text).toBe(DEFAULT_SCRIPT.match(/\S+\s*/g)!.slice(0, 5).join(""));
    expect(r.errors.length).toBe(1);
    expect(r.finishReasons).toEqual([]);
    expect(r.done).toBe(1);
  });

  test("route() reports timing metrics", async () => {
    const { p, f } = setup();
    const out: string[] = [];
    const res = await route(
      { ...REQ, simulateFailAfterTokens: 5 },
      { primary: p, fallback: f, stallMs: 800, firstTokenMs: 5000 },
      new AbortController().signal,
      (d) => out.push(d),
    );
    expect(res.handedOff).toBe(true);
    expect(res.timing.ttftMs).toBeGreaterThan(0);
    expect(res.timing.failoverDetectionMs).toBeDefined();
    expect(res.timing.recoveryMs).toBeGreaterThan(0);
    expect(res.timing.totalMs).toBeGreaterThan(res.timing.ttftMs!);
    expect(out.join("")).toBe(res.text);
  });
});

describe("duplicate / overlap handling", () => {
  test("fallback that repeats words and adds filler is trimmed to a clean seam", async () => {
    const { app } = setup({}, { repeatWordsOnContinue: 3, fillerOnContinue: "Sure, continuing: " });
    const r = await stream(app, { simulateFailAfterTokens: 10 });
    expect(r.text).toBe(DEFAULT_SCRIPT);
  });

  test("cleanContinuation unit cases", () => {
    expect(cleanContinuation("The quick brown fox ", "brown fox jumps over")).toBe(" jumps over".trimStart());
    expect(cleanContinuation("Hello world ", "Sure, here is the rest: and more")).toBe("and more");
    // No overlap -> untouched.
    expect(cleanContinuation("One two ", "three four")).toBe("three four");
    // Short single-word match is NOT trimmed (could be legit).
    expect(cleanContinuation("He said it ", "it was fine")).toBe("it was fine");
    // Sentence end without trailing space gets a space.
    expect(cleanContinuation("Done.", "Next")).toBe(" Next");
  });

  test("KNOWN LIMITATION: restart-from-beginning is not detected", () => {
    const out = cleanContinuation("Alpha beta gamma delta epsilon ", "Alpha beta gamma delta epsilon zeta");
    // Tail overlap catches this one fully; a restart far earlier in the text would not.
    expect(out).toBe(" zeta".trimStart());
    const far = "Alpha beta gamma. " + "x ".repeat(100);
    expect(cleanContinuation(far, "Alpha beta gamma. more")).toBe("Alpha beta gamma. more");
  });
});

describe("client disconnect", () => {
  test("route(): abort mid-stream stops emitting and aborts upstream", async () => {
    const p = new Spy(new MockProvider("gemini", { tokenDelayMs: 5 }));
    const f = new Spy(new MockProvider("claude", FAST));
    const ac = new AbortController();
    const out: string[] = [];
    const res = await route(
      REQ,
      { primary: p, fallback: f, stallMs: 800, firstTokenMs: 5000 },
      ac.signal,
      (d) => {
        out.push(d);
        if (out.length === 3) ac.abort();
      },
    );
    expect(res.aborted).toBe(true);
    expect(out.length).toBe(3);
    expect(p.signals[0]!.aborted).toBe(true);
    expect(f.signals.length).toBe(0); // no failover on client disconnect
  });

  test("HTTP: client drops connection -> upstream aborted", async () => {
    const p = new Spy(new MockProvider("gemini", { tokenDelayMs: 20 }));
    const f = new Spy(new MockProvider("claude", FAST));
    const app = createApp({ primary: p, fallback: f, log: () => {} });
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    try {
      const ac = new AbortController();
      const res = await fetch(`http://localhost:${server.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(REQ),
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      await reader.read();
      await reader.read();
      ac.abort();
      await reader.cancel().catch(() => {});
      for (let i = 0; i < 50 && !p.signals[0]!.aborted; i++) await Bun.sleep(20);
      expect(p.signals[0]!.aborted).toBe(true);
      expect(f.signals.length).toBe(0);
    } finally {
      await server.stop(true);
    }
  });
});

describe("SSE format", () => {
  test("headers, framing, role chunk first, valid JSON, one stop, one [DONE] last", async () => {
    const { app } = setup();
    const res = await post(app, { ...REQ, simulateFailAfterTokens: 6 });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const raw = await res.text();
    // Every event is `data: ...` terminated by a blank line.
    expect(raw.endsWith("\n\n")).toBe(true);
    const blocks = raw.split("\n\n").filter(Boolean);
    for (const b of blocks) expect(b.startsWith("data: ")).toBe(true);
    const r = parse(raw);
    const first = JSON.parse(r.events[0]!);
    expect(first.object).toBe("chat.completion.chunk");
    expect(first.choices[0].delta.role).toBe("assistant");
    expect(r.events.at(-1)).toBe("[DONE]");
    expect(r.finishReasons).toEqual(["stop"]);
    expect(r.done).toBe(1);
    const ids = new Set(r.events.slice(0, -1).map((e) => JSON.parse(e).id));
    expect(ids.size).toBe(1); // same completion id across the handoff
  });

  test("non-streaming request returns a chat.completion JSON", async () => {
    const { app } = setup();
    const res = await post(app, { messages: REQ.messages, simulateFailAfterTokens: 5 });
    const j = (await res.json()) as any;
    expect(j.object).toBe("chat.completion");
    expect(j.choices[0].message.content).toBe(DEFAULT_SCRIPT);
  });

  test("invalid body -> 400", async () => {
    const { app } = setup();
    expect((await post(app, { messages: [] })).status).toBe(400);
    expect((await post(app, { messages: [{ role: "user", content: "x" }], simulateFailAfterTokens: -1 })).status).toBe(400);
  });
});

describe("monitor + safety", () => {
  test("first-token timeout is reported separately from stall", async () => {
    const ac = new AbortController();
    const src = new MockProvider("slow", { firstTokenDelayMs: 500 }).stream(REQ, { signal: ac.signal });
    const it = monitor(src, { controller: ac, stallTimeoutMs: 800, firstTokenTimeoutMs: 50 });
    const err = await it.next().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("timeout");
    expect(ac.signal.aborted).toBe(true);
  });

  test("real providers are refused without ATTIC_ALLOW_REAL=1", () => {
    expect(() => providersFromEnv({ ATTIC_PRIMARY: "groq", GROQ_API_KEY: "x", GROQ_MODEL: "m" })).toThrow(/ALLOW_REAL/);
    const { primary, fallback } = providersFromEnv({});
    expect(primary).toBeInstanceOf(MockProvider);
    expect(fallback).toBeInstanceOf(MockProvider);
  });
});

// ---- OpenAI-compatible adapter (Groq / Ollama) against a local fake server ----
import { OpenAICompatProvider } from "./src/providers/openaiCompat.ts";

function sse(...events: string[]) {
  return events.map((e) => `data: ${e}\n\n`).join("");
}
const delta = (content: string) => JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] });

function fakeServer(handler: (req: Request, body: any) => Response) {
  const seen: { auth: string | null; body: any }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      seen.push({ auth: req.headers.get("authorization"), body });
      return handler(req, body);
    },
  });
  return { server, seen, url: `http://localhost:${server.port}/v1` };
}

async function collect(p: Provider, opts: Partial<StreamOptions> = {}) {
  let out = "";
  for await (const d of p.stream(REQ, { signal: new AbortController().signal, ...opts })) out += d;
  return out;
}

describe("OpenAICompatProvider", () => {
  test("streams deltas, sends bearer key and model", async () => {
    const f = fakeServer(() => new Response(sse(delta("Hel"), delta("lo"), "[DONE]")));
    try {
      const p = new OpenAICompatProvider({ name: "groq", baseUrl: f.url, model: "m1", apiKey: "k" });
      expect(await collect(p)).toBe("Hello");
      expect(f.seen[0]!.auth).toBe("Bearer k");
      expect(f.seen[0]!.body.model).toBe("m1");
      expect(f.seen[0]!.body.stream).toBe(true);
    } finally {
      f.server.stop(true);
    }
  });

  test("no auth header without a key (Ollama)", async () => {
    const f = fakeServer(() => new Response(sse(delta("x"), "[DONE]")));
    try {
      await collect(new OpenAICompatProvider({ name: "ollama", baseUrl: f.url, model: "m" }));
      expect(f.seen[0]!.auth).toBeNull();
    } finally {
      f.server.stop(true);
    }
  });

  test("stream cut before [DONE] is an 'interrupted' error", async () => {
    const f = fakeServer(() => new Response(sse(delta("partial"))));
    try {
      const p = new OpenAICompatProvider({ name: "groq", baseUrl: f.url, model: "m" });
      const err = await collect(p).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).kind).toBe("interrupted");
    } finally {
      f.server.stop(true);
    }
  });

  test("HTTP 429 becomes an 'http' error with status", async () => {
    const f = fakeServer(() => new Response('{"error":{"message":"rate limited"}}', { status: 429 }));
    try {
      const p = new OpenAICompatProvider({ name: "groq", baseUrl: f.url, model: "m" });
      const err = (await collect(p).catch((e) => e)) as ProviderError;
      expect(err.kind).toBe("http");
      expect(err.status).toBe(429);
    } finally {
      f.server.stop(true);
    }
  });

  test("continuation is sent as extra messages", async () => {
    const f = fakeServer(() => new Response(sse(delta("rest"), "[DONE]")));
    try {
      const p = new OpenAICompatProvider({ name: "groq", baseUrl: f.url, model: "m" });
      await collect(p, { continuation: "already said" });
      const last = f.seen[0]!.body.messages.at(-1);
      expect(last.content).toContain("already said");
    } finally {
      f.server.stop(true);
    }
  });
});

describe("provider registry", () => {
  test("ollama needs no ALLOW_REAL but needs a model", () => {
    expect(() => providersFromEnv({ ATTIC_PRIMARY: "ollama" })).toThrow(/OLLAMA_MODEL/);
    const { primary } = providersFromEnv({ ATTIC_PRIMARY: "ollama", OLLAMA_MODEL: "gemma3:12b" });
    expect(primary.name).toBe("ollama");
  });

  test("groq fallback is refused without ALLOW_REAL, works with it", () => {
    const base = { ATTIC_FALLBACK: "groq", GROQ_API_KEY: "k", GROQ_MODEL: "m" };
    expect(() => providersFromEnv(base)).toThrow(/ALLOW_REAL/);
    expect(providersFromEnv({ ...base, ATTIC_ALLOW_REAL: "1" }).fallback.name).toBe("groq");
  });

  test("unsupported providers are rejected up front, even with keys and ALLOW_REAL set", () => {
    expect(() => providersFromEnv({ ATTIC_PRIMARY: "nope" })).toThrow(/"nope" isn't supported/);
    for (const kind of ["openai", "gemini", "anthropic", "cerebras"]) {
      const env = { ATTIC_TIERS: `${kind}:m,groq:b`, ATTIC_ALLOW_REAL: "1", GROQ_API_KEY: "k", OPENAI_API_KEY: "k", GEMINI_API_KEY: "k", ANTHROPIC_API_KEY: "k", CEREBRAS_API_KEY: "k" };
      expect(() => providersFromEnv(env)).toThrow(/isn't supported in this build; use groq or ollama/);
    }
  });

  test("OLLAMA_HOST is the standard: bare host:port, a full URL, a trailing /v1 and 0.0.0.0 all work", () => {
    const url = (env: Record<string, string>) =>
      (providersFromEnv({ ATTIC_TIERS: "ollama:a,ollama:b", ...env }, () => {}).primary as unknown as { baseUrl: string }).baseUrl;
    expect(url({})).toBe("http://127.0.0.1:11434/v1");
    expect(url({ OLLAMA_HOST: "127.0.0.1:11434" })).toBe("http://127.0.0.1:11434/v1");
    expect(url({ OLLAMA_HOST: "0.0.0.0" })).toBe("http://127.0.0.1:11434/v1");
    expect(url({ OLLAMA_HOST: "http://gpu-box:8080/" })).toBe("http://gpu-box:8080/v1");
    expect(url({ OLLAMA_HOST: "http://gpu-box:8080/v1" })).toBe("http://gpu-box:8080/v1");
    expect(url({ OLLAMA_HOST: "https://ollama.example" })).toBe("https://ollama.example/v1");
    expect(() => url({ OLLAMA_HOST: "ftp://x" })).toThrow(/http or https/);
  });

  test("OLLAMA_URL still works when OLLAMA_HOST is unset, with one deprecation warning; OLLAMA_HOST wins", () => {
    const warnings: string[] = [];
    const { tiers } = providersFromEnv({ ATTIC_TIERS: "ollama:a,ollama:b", OLLAMA_URL: "http://old:11434/v1" }, (m) => warnings.push(m));
    expect((tiers[0] as unknown as { baseUrl: string }).baseUrl).toBe("http://old:11434/v1");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("OLLAMA_URL is deprecated");
    const both: string[] = [];
    const t2 = providersFromEnv({ ATTIC_TIERS: "ollama:a,ollama:b", OLLAMA_URL: "http://old", OLLAMA_HOST: "new:1" }, (m) => both.push(m));
    expect((t2.primary as unknown as { baseUrl: string }).baseUrl).toBe("http://new:1/v1");
    expect(both).toEqual([]);
  });

  test("a local Ollama model costs nothing per token; Groq models carry the listed price", () => {
    const { tiers } = providersFromEnv({ ATTIC_TIERS: "ollama:qwen3:8b,groq:openai/gpt-oss-120b", ATTIC_ALLOW_REAL: "1", GROQ_API_KEY: "k" });
    expect(tiers[0]!.pricing).toEqual({ inPerM: 0, outPerM: 0 });
    expect(tiers[1]!.pricing).toEqual({ inPerM: 0.15, outPerM: 0.6 });
  });
});

// ---- tiers, quality detection, telemetry ----
import { repetitionDetector } from "./src/detectors.ts";
import { Telemetry } from "./src/telemetry.ts";

describe("tier ladder", () => {
  test("three tiers: two failures in a row still produce one clean answer", async () => {
    const t0 = new MockProvider("small", { ...FAST, failure: { kind: "interrupted", afterTokens: 5 } });
    const t1 = new MockProvider("mid", { ...FAST, failure: { kind: "interrupted", afterTokens: 5 } });
    const t2 = new MockProvider("big", FAST);
    const res = await route(REQ, { tiers: [t0, t1, t2], stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, () => {});
    expect(res.text).toBe(DEFAULT_SCRIPT);
    expect(res.handedOff).toBe(true);
    expect(res.provider).toBe("big");
    expect(res.tierUsage.map((u) => u.provider)).toEqual(["small", "mid", "big"]);
    expect(res.failures).toHaveLength(2);
    expect(res.error).toBeUndefined();
  });

  test("emit reports which tier wrote each delta", async () => {
    const t0 = new MockProvider("small", { ...FAST, failure: { kind: "interrupted", afterTokens: 4 } });
    const t1 = new MockProvider("big", FAST);
    const tiersSeen = new Set<number>();
    await route(REQ, { tiers: [t0, t1], stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, (_d, tier) => tiersSeen.add(tier));
    expect([...tiersSeen].sort()).toEqual([0, 1]);
  });

  test("all tiers failing yields partial text and an error, not a crash", async () => {
    const dead = (n: string) => new MockProvider(n, { ...FAST, failure: { kind: "connection", afterTokens: 3 } });
    const res = await route(REQ, { tiers: [dead("a"), dead("b")], stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, () => {});
    expect(res.error).toContain("b failed");
    expect(res.text.length).toBeGreaterThan(0);
  });

  test("simulateFailAfterTokens also works on non-mock providers", async () => {
    const real: Provider = {
      name: "realish",
      async *stream() {
        for (let i = 0; i < 20; i++) yield `w${i} `;
      },
    };
    const res = await route(
      { ...REQ, simulateFailAfterTokens: 3 },
      { tiers: [real, new MockProvider("big", FAST)], stallMs: 800, firstTokenMs: 5000 },
      new AbortController().signal,
      () => {},
    );
    expect(res.handedOff).toBe(true);
    expect(res.failures[0]!.message).toContain("simulated failure after 3");
  });
});

describe("quality detection", () => {
  test("repetitionDetector flags loops, ignores normal prose", () => {
    const loop = "Sure. " + "the answer is that we should repeat this. ".repeat(3);
    expect(repetitionDetector(loop)).toContain("repeating loop");
    expect(repetitionDetector(DEFAULT_SCRIPT)).toBeNull();
    expect(repetitionDetector("ha ha ha ha ha ha ha ha")).toBeNull(); // short units are fine
    expect(repetitionDetector("----------------------------------------------------")).toBeNull();
  });

  test("a looping cheap model is cut off and the big model takes over", async () => {
    const looper: Provider = {
      name: "looper",
      async *stream(_r, { signal }) {
        yield "Here is the answer. ";
        for (let i = 0; i < 200 && !signal.aborted; i++) {
          yield "the quick brown fox jumps over it. ";
          await Bun.sleep(1);
        }
      },
    };
    const res = await route(REQ, { tiers: [looper, new MockProvider("big", FAST)], stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, () => {});
    expect(res.handedOff).toBe(true);
    expect(res.failures[0]!.kind).toBe("degraded");
    expect(res.tierUsage[0]!.outChars).toBeLessThan(400); // stopped after ~3 repeats, not 200
  });
});

describe("telemetry + stats API", () => {
  test("records escalations and cost; /api/stats and /api/requests reflect them", async () => {
    const cheap = new MockProvider("small", FAST);
    cheap.pricing = { inPerM: 1, outPerM: 2 };
    const big = new MockProvider("big", FAST);
    big.pricing = { inPerM: 10, outPerM: 20 };
    const app = createApp({ tiers: [cheap, big], telemetry: new Telemetry(), log: () => {} });

    await (await post(app, { messages: [{ role: "user", content: "plain one" }], stream: false })).json();
    await (await post(app, { messages: [{ role: "user", content: "fail one" }], stream: false, simulateFailAfterTokens: 5 })).json();

    const stats: any = await (await app.request("/api/stats")).json();
    expect(stats.requests).toBe(2);
    expect(stats.escalated).toBe(1);
    expect(stats.costUSD).toBeGreaterThan(0);
    expect(stats.requestsCompared).toBe(2);
    expect(stats.baselineUSD).toBeGreaterThan(stats.comparedCostUSD); // cheaper than always-big
    expect(stats.savingsPct).toBeGreaterThan(0);
    expect(stats.baseline).toMatchObject({ model: "big", estimated: true });
    expect(stats.referencePricing).toBeUndefined(); // no invented reference price
    expect(stats.savingsVsReferencePct).toBeUndefined();

    const rows = (await (await app.request("/api/requests")).json()) as any[];
    expect(rows).toHaveLength(2);
    const failed: any = rows.find((r: any) => r.prompt_preview === "fail one");
    expect(failed.escalated).toBe(1);
    expect(failed.tiers.map((t: any) => t.provider)).toEqual(["small", "big"]);
    expect(failed.reason).toContain("connection");
  });

  test("streaming chunks carry the tier that produced them", async () => {
    const app = createApp({ tiers: [new MockProvider("small", FAST), new MockProvider("big", FAST)], log: () => {} });
    const res = await post(app, { messages: [{ role: "user", content: "hi" }], stream: true, simulateFailAfterTokens: 5 });
    const tiers = new Set<number>();
    for (const line of (await res.text()).split("\n")) {
      if (line.startsWith("data: ") && line !== "data: [DONE]") {
        const j = JSON.parse(line.slice(6));
        if (j.attic) tiers.add(j.attic.tier);
      }
    }
    expect([...tiers].sort()).toEqual([0, 1]);
  });

  test("the chat is served at / and the inspector at /inspector", async () => {
    const app = createApp({ tiers: [new MockProvider("a", FAST), new MockProvider("b", FAST)], log: () => {} });
    const chat = await app.request("/");
    expect(chat.status).toBe(200);
    expect(chat.headers.get("content-type")).toContain("text/html");
    const chatHtml = await chat.text();
    expect(chatHtml).toContain('id="thread"');
    const insp = await app.request("/inspector");
    expect(insp.status).toBe(200);
    expect(await insp.text()).toContain("Recent requests");
    expect(chatHtml).not.toEqual(await (await app.request("/inspector")).text());
  });
});

describe("ATTIC_TIERS", () => {
  const env = { ATTIC_ALLOW_REAL: "1", GROQ_API_KEY: "k" };
  test("parses N tiers with models and attaches known prices", () => {
    const { tiers } = providersFromEnv({ ...env, ATTIC_TIERS: "groq:openai/gpt-oss-20b, groq:openai/gpt-oss-120b" });
    expect(tiers.map((t) => t.model)).toEqual(["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
    expect(tiers[0]!.pricing).toBeDefined();
  });
  test("ollama model with a colon keeps its tag; ollama needs no ALLOW_REAL", () => {
    const { tiers } = providersFromEnv({ ATTIC_TIERS: "ollama:gemma3:12b,ollama:gemma3:27b" });
    expect(tiers[0]!.model).toBe("gemma3:12b");
  });
  test("needs 2+ tiers and refuses hosted tiers without ALLOW_REAL", () => {
    expect(() => providersFromEnv({ ...env, ATTIC_TIERS: "groq:x" })).toThrow(/at least 2/);
    expect(() => providersFromEnv({ GROQ_API_KEY: "k", ATTIC_TIERS: "groq:a,groq:b" })).toThrow(/ALLOW_REAL/);
  });
  test("ATTIC_PRICES overrides the price table", () => {
    const { tiers } = providersFromEnv({ ...env, ATTIC_TIERS: "groq:m1,groq:m2", ATTIC_PRICES: "m1=1/2,m2=3/4" });
    expect(tiers[1]!.pricing).toEqual({ inPerM: 3, outPerM: 4 });
  });
});

describe("seam on word boundary", () => {
  test("a half-delivered word is held back, never sent, and the next tier starts on a clean boundary", async () => {
    let seenContinuation: string | undefined;
    const small: Provider = {
      name: "small",
      async *stream() {
        for (const t of ["A ", "database ", "index ", "speeds ", "up ", "the", " retriev"]) yield t;
        throw new ProviderError("interrupted", "cut");
      },
    };
    const big: Provider = {
      name: "big",
      async *stream(_r, { continuation }) {
        seenContinuation = continuation;
        yield "retrieval of rows.";
      },
    };
    const out: string[] = [];
    const res = await route(REQ, { tiers: [small, big], stallMs: 800, firstTokenMs: 5000, headChars: 1 }, new AbortController().signal, (d) => out.push(d));
    expect(seenContinuation).toBe("A database index speeds up the ");
    expect(res.text).toBe("A database index speeds up the retrieval of rows.");
    expect(out.join("")).toBe(res.text);
  });
});

describe("local-only access", () => {
  const mk = () => createApp({ tiers: [new MockProvider("a", FAST), new MockProvider("b", FAST)], log: () => {} });
  test("loopback hosts work, other hosts are refused (DNS rebinding)", async () => {
    expect((await mk().request("http://127.0.0.1:3000/health")).status).toBe(200);
    expect((await mk().request("http://localhost:3000/health")).status).toBe(200);
    expect((await mk().request("http://evil.example:3000/health")).status).toBe(403);
  });
  test("a cross-site browser Origin is refused; same-origin and no-Origin are fine", async () => {
    const body = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
    const h = (origin?: string) => ({ "content-type": "application/json", ...(origin && { origin }) });
    const call = (origin?: string) => mk().request("http://localhost:3000/v1/chat/completions", { method: "POST", headers: h(origin), body });
    expect((await call("https://evil.example")).status).toBe(403);
    expect((await call("http://localhost:3000")).status).toBe(200);
    expect((await call()).status).toBe(200);
  });
});

describe("savings honesty", () => {
  test("stats say whether every tier has a price, so the UI can refuse to claim savings", async () => {
    const unpriced = createApp({ tiers: [new MockProvider("a", FAST), new MockProvider("b", FAST)], log: () => {} });
    expect(((await (await unpriced.request("/api/stats")).json()) as any).allTiersPriced).toBe(false);
    const a = new MockProvider("a", FAST); a.pricing = { inPerM: 1, outPerM: 2 };
    const b = new MockProvider("b", FAST); b.pricing = { inPerM: 3, outPerM: 4 };
    const priced = createApp({ tiers: [a, b], log: () => {} });
    expect(((await (await priced.request("/api/stats")).json()) as any).allTiersPriced).toBe(true);
  });
});

// ---- smarter detection ----
import { garbledDetector, repeatedSentenceDetector } from "./src/detectors.ts";
import { checkSchema, verifierFor } from "./src/verify.ts";

const text = (name: string, ...chunks: string[]): Provider => ({
  name,
  async *stream() {
    for (const c of chunks) yield c;
  },
});
const rf = (type: string, schema?: unknown) => ({ type, ...(schema ? { json_schema: { schema } } : {}) });

describe("more detectors", () => {
  test("repeatedSentenceDetector: same sentence 3x or twice in a row; normal prose is fine", () => {
    const s = "The cache is invalidated on every write operation.";
    expect(repeatedSentenceDetector(`${s} Other text here that differs. ${s} More different words appear now. ${s}`)).toContain("repeating sentence");
    expect(repeatedSentenceDetector(`First we do this thing carefully. ${s} ${s}`)).toContain("repeating sentence");
    expect(repeatedSentenceDetector(DEFAULT_SCRIPT)).toBeNull();
    expect(repeatedSentenceDetector("Yes. Yes. Yes. Yes.")).toBeNull(); // short sentences are ignored
  });
  test("garbledDetector: replacement chars and long single-character runs; separators and digits are fine", () => {
    expect(garbledDetector("ok ��� broken")).toContain("garbled");
    expect(garbledDetector("a" + "z".repeat(45))).toContain("character run");
    expect(garbledDetector("-".repeat(60) + " " + "=".repeat(60) + " " + "0".repeat(60))).toBeNull();
    expect(garbledDetector(DEFAULT_SCRIPT)).toBeNull();
  });
  test("a sentence loop cuts the cheap tier off and the next tier continues", async () => {
    const s = "The query planner chooses the cheapest execution plan available. ";
    const looper: Provider = {
      name: "looper",
      async *stream(_r, { signal }) {
        yield "Start of the answer here. ";
        for (let i = 0; i < 50 && !signal.aborted; i++) {
          yield s;
          yield `Unique filler number ${i} sits between the repeats of that sentence. `;
        }
      },
    };
    const res = await route(REQ, { tiers: [looper, new MockProvider("big", FAST)], stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, () => {});
    expect(res.failures[0]!.kind).toBe("degraded");
    expect(res.failures[0]!.message).toContain("repeating sentence");
    expect(res.handedOff).toBe(true);
  });
});

describe("truncation", () => {
  const cut = () => fakeServer(() => new Response(sse(delta("half an ans"), JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] }), "[DONE]")));
  test("hitting the provider's length cap (client set no max_tokens) is a 'truncated' failure", async () => {
    const f = cut();
    try {
      const p = new OpenAICompatProvider({ name: "groq", baseUrl: f.url, model: "m" });
      const err = (await collect(p).catch((e) => e)) as ProviderError;
      expect(err).toBeInstanceOf(ProviderError);
      expect(err.kind).toBe("truncated");
    } finally {
      f.server.stop(true);
    }
  });
  test("but if the client set max_tokens, stopping at the cap is expected, not a failure", async () => {
    const f = cut();
    try {
      const p = new OpenAICompatProvider({ name: "groq", baseUrl: f.url, model: "m" });
      let out = "";
      for await (const d of p.stream({ ...REQ, max_tokens: 5 }, { signal: new AbortController().signal })) out += d;
      expect(out).toBe("half an ans");
    } finally {
      f.server.stop(true);
    }
  });
  test("a truncated tier escalates and the next tier finishes the answer", async () => {
    const small: Provider = {
      name: "small",
      async *stream() {
        yield "The answer begins and ";
        throw new ProviderError("truncated", "stopped at its length limit");
      },
    };
    const res = await route(REQ, { tiers: [small, text("big", "continues to the end.")], stallMs: 800, firstTokenMs: 5000, headChars: 1 }, new AbortController().signal, () => {});
    expect(res.failures[0]!.kind).toBe("truncated");
    expect(res.text).toContain("continues to the end.");
  });
});

describe("JSON mode (buffered verification)", () => {
  const run = (tiers: Provider[], req: ChatRequest) => route(req, { tiers, stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, () => {});
  const jreq = (extra: Partial<ChatRequest> = {}): ChatRequest => ({ messages: [{ role: "user", content: "give json" }], stream: true, response_format: rf("json_object"), ...extra });

  test("verifierFor only activates for json_object / json_schema", () => {
    expect(verifierFor(REQ)).toBeUndefined();
    expect(verifierFor({ ...REQ, response_format: rf("text") })).toBeUndefined();
    expect(verifierFor(jreq())).toBeDefined();
  });
  test("invalid JSON from the cheap tier is discarded; the next tier's valid JSON is what the client gets", async () => {
    const emitted: string[] = [];
    const res = await route(jreq(), { tiers: [text("small", '{"name": "Ada", "age": '), text("big", '{"name":"Ada","age":36}')], stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, (d) => emitted.push(d));
    expect(JSON.parse(res.text)).toEqual({ name: "Ada", age: 36 });
    expect(emitted).toEqual(['{"name":"Ada","age":36}']); // nothing from the bad tier ever reached the client
    expect(res.failures[0]!.kind).toBe("invalid_output");
    expect(res.tierUsage.map((u) => u.provider)).toEqual(["small", "big"]);
    expect(res.error).toBeUndefined();
  });
  test("valid JSON on the first tier costs nothing extra", async () => {
    const res = await run([text("small", '{"ok":', "true}"), text("big", "{}")], jreq());
    expect(JSON.parse(res.text)).toEqual({ ok: true });
    expect(res.handedOff).toBe(false);
    expect(res.tierUsage).toHaveLength(1);
  });
  test("json_object rejects arrays and bare strings", async () => {
    const res = await run([text("small", "[1,2]"), text("big", '{"a":1}')], jreq());
    expect(res.failures[0]!.message).toContain("requires a JSON object");
    expect(res.text).toBe('{"a":1}');
  });
  test("json_schema: missing required key or wrong property type escalates", async () => {
    const schema = { type: "object", required: ["name", "age"], properties: { age: { type: "integer" } } };
    const r = jreq({ response_format: rf("json_schema", schema) });
    expect((await run([text("small", '{"name":"A"}'), text("big", '{"name":"A","age":3}')], r)).failures[0]!.message).toContain("missing required key(s): age");
    expect((await run([text("small", '{"name":"A","age":"x"}'), text("big", '{"name":"A","age":3}')], r)).failures[0]!.message).toContain('"age" should be integer');
    expect(checkSchema({ a: 1 }, { type: "object", required: ["a"] })).toBeNull();
  });
  test("every tier invalid: no text is sent and the error says why", async () => {
    const emitted: string[] = [];
    const res = await route(jreq(), { tiers: [text("a", "nope"), text("b", "still nope")], stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, (d) => emitted.push(d));
    expect(res.text).toBe("");
    expect(emitted).toEqual([]);
    expect(res.error).toContain("not valid JSON");
  });
  test("a provider error in JSON mode also moves to the next tier, fresh (no continuation)", async () => {
    const seen: (string | undefined)[] = [];
    const flaky: Provider = { name: "flaky", async *stream() { yield '{"a"'; throw new ProviderError("connection", "reset"); } };
    const good: Provider = { name: "good", async *stream(_r, o) { seen.push(o.continuation); yield '{"a":1}'; } };
    const res = await run([flaky, good], jreq());
    expect(res.text).toBe('{"a":1}');
    expect(seen).toEqual([undefined]);
  });
  test("simulateFailAfterTokens works in JSON mode too", async () => {
    const res = await run([text("real", '{"a":', "1}"), text("big", '{"a":1}')], jreq({ simulateFailAfterTokens: 1 }));
    expect(res.failures[0]!.message).toContain("simulated failure");
    expect(res.text).toBe('{"a":1}');
  });

  test("HTTP: non-stream JSON request escalates and returns clean JSON; all-invalid gives 502", async () => {
    const app = createApp({ tiers: [text("small", "```json oops"), text("big", '{"x":1}')], log: () => {} });
    const ok: any = await (await post(app, { messages: [{ role: "user", content: "j" }], stream: false, response_format: rf("json_object") })).json();
    expect(JSON.parse(ok.choices[0].message.content)).toEqual({ x: 1 });
    const bad = createApp({ tiers: [text("a", "x"), text("b", "y")], log: () => {} });
    const res = await post(bad, { messages: [{ role: "user", content: "j" }], stream: false, response_format: rf("json_object") });
    expect(res.status).toBe(502);
  });
  test("HTTP: streaming JSON request gets one complete chunk, then stop and [DONE]", async () => {
    const app = createApp({ tiers: [text("small", "{bad"), text("big", '{"y":2}')], log: () => {} });
    const out = await (await post(app, { messages: [{ role: "user", content: "j" }], stream: true, response_format: rf("json_object") })).text();
    const chunks = out.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)));
    const body = chunks.map((c) => c.choices[0].delta.content ?? "").join("");
    expect(JSON.parse(body)).toEqual({ y: 2 });
    expect(chunks.at(-1).choices[0].finish_reason).toBe("stop");
    expect(out).toContain("[DONE]");
  });
  test("HTTP: malformed response_format is a 400", async () => {
    const app = createApp({ tiers: [new MockProvider("a", FAST), new MockProvider("b", FAST)], log: () => {} });
    expect((await post(app, { messages: [{ role: "user", content: "j" }], response_format: "json" })).status).toBe(400);
  });
  test("adapter forwards response_format to the provider", async () => {
    const f = fakeServer(() => new Response(sse(delta("{}"), "[DONE]")));
    try {
      const p = new OpenAICompatProvider({ name: "groq", baseUrl: f.url, model: "m" });
      for await (const _ of p.stream(jreq(), { signal: new AbortController().signal })) void _;
      expect(f.seen[0]!.body.response_format).toEqual({ type: "json_object" });
    } finally {
      f.server.stop(true);
    }
  });
});

describe("live inspector: events, failure injection, pin tier", () => {
  const cfg = (tiers: Provider[]) => ({ tiers, stallMs: 800, firstTokenMs: 5000 });
  const prose = (name: string, script: string) => new MockProvider(name, { ...FAST, script });
  const long = "Databases store rows in pages on disk and an index keeps a sorted structure over a column so that lookups can skip most of those pages instead of scanning every single row in the table each time.";
  const run = (req: ChatRequest, tiers: Provider[] = [prose("small", long), prose("big", long)]) => {
    const live: string[] = [];
    return route(req, cfg(tiers), new AbortController().signal, () => {}, (e) => live.push(e.type)).then((res) => ({ res, live }));
  };
  const types = (res: { events: { type: string }[] }) => res.events.map((e) => e.type);

  test("a clean request records tier_start, first_token, finish in order and no failure", async () => {
    const { res, live } = await run({ ...REQ });
    expect(types(res)).toEqual(["tier_start", "first_token", "finish"]);
    expect(live).toEqual(types(res)); // onEvent sees the same events as they happen
    const ts = res.events.map((e) => e.t);
    expect([...ts].sort((a, b) => a - b)).toEqual(ts);
    expect(res.events.at(-1)).toMatchObject({ type: "finish", status: "ok" });
  });

  test("a handoff shows failure, handoff, the next tier starting, then resumed", async () => {
    const { res } = await run({ ...REQ, simulateFailure: { type: "drop", afterTokens: 5 } });
    expect(types(res)).toEqual(["tier_start", "inject", "first_token", "failure", "handoff", "tier_start", "first_token", "resumed", "finish"]);
    const failure = res.events.find((e) => e.type === "failure") as any;
    expect(failure).toMatchObject({ tier: 0, kind: "connection", injected: true });
    expect(failure.message).toContain("[injected]");
    expect(res.events.find((e) => e.type === "handoff")).toMatchObject({ from: 0, to: 1, discarded: false });
    expect(res.handedOff).toBe(true);
  });

  test("stall injection is caught by the stream monitor at ~800 ms", async () => {
    const { res } = await run({ ...REQ, simulateFailure: { type: "stall", afterTokens: 4 } });
    const f = res.events.find((e) => e.type === "failure") as any;
    expect(f.kind).toBe("stall");
    const lastTok = res.events.filter((e) => e.type === "first_token")[0]!.t;
    expect(f.t - lastTok).toBeGreaterThan(700);
    expect(res.timing.failoverDetectionMs).toBeGreaterThan(750);
    expect(res.timing.failoverDetectionMs).toBeLessThan(1500);
    expect(res.text.length).toBeGreaterThan(20);
  });

  test("repetition loop and garbled output are caught by the detectors as 'degraded'", async () => {
    for (const type of ["loop", "garble"] as const) {
      const { res } = await run({ ...REQ, simulateFailure: { type, afterTokens: 5 } });
      expect(res.failures[0]!.kind).toBe("degraded");
      expect(res.handedOff).toBe(true);
      // Detection happens after a delta is sent, so the 3 repeats that tripped it were already delivered (not retracted),
      // but the loop is stopped there instead of running on.
      expect(res.text.match(/lookups skip the full scan/g)?.length ?? 0).toBeLessThanOrEqual(type === "loop" ? 3 : 0);
    }
  });

  test("injection fires at the end if the real answer is shorter than afterTokens", async () => {
    const { res } = await run({ ...REQ, simulateFailure: { type: "drop", afterTokens: 500 } }, [prose("small", "just four short words"), prose("big", "just four short words")]);
    expect(res.failures[0]!.kind).toBe("connection");
  });

  test("invalid_json injection: bad JSON never reaches the client, next tier's valid JSON does", async () => {
    const emitted: string[] = [];
    const tiers = [prose("small", '{"ok":true}'), prose("big", '{"ok":true}')];
    const res = await route(
      { ...REQ, response_format: { type: "json_object" }, simulateFailure: { type: "invalid_json" } },
      cfg(tiers),
      new AbortController().signal,
      (d) => emitted.push(d),
    );
    expect(emitted).toEqual(['{"ok":true}']);
    expect(res.failures[0]).toMatchObject({ kind: "invalid_output" });
    expect(types(res)).toEqual(["tier_start", "inject", "first_token", "failure", "handoff", "tier_start", "first_token", "resumed", "finish"]);
    expect(res.events.find((e) => e.type === "handoff")).toMatchObject({ discarded: true });
  });

  test("a natural (non-injected) failure is not labelled injected", async () => {
    const flaky: Provider = { name: "flaky", async *stream() { yield "hello "; throw new ProviderError("connection", "reset"); } };
    const { res } = await run({ ...REQ }, [flaky, prose("big", "hello world again")]);
    const f = res.events.find((e) => e.type === "failure") as any;
    expect(f.injected).toBeUndefined();
    expect(f.message).not.toContain("[injected]");
  });

  test("abort records finish: aborted", async () => {
    const ac = new AbortController();
    const slow = new MockProvider("slow", { tokenDelayMs: 20, script: long });
    const p = route({ ...REQ }, cfg([slow, prose("big", long)]), ac.signal, () => {});
    setTimeout(() => ac.abort(), 60);
    const res = await p;
    expect(res.events.at(-1)).toMatchObject({ type: "finish", status: "aborted" });
  });

  // ----- HTTP -----
  const sseChunks = (raw: string) => raw.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)));
  const mkApp = () => createApp({ tiers: [prose("small", long), prose("big", long)], log: () => {} });

  test("events only stream when x-attic-events: 1 is sent; plain clients see no extra chunks", async () => {
    const plain = sseChunks(await (await post(mkApp(), { ...REQ, simulateFailure: { type: "drop", afterTokens: 3 } })).text());
    expect(plain.some((c) => c.attic?.event || c.attic?.summary)).toBe(false);

    const res = await post(mkApp(), { ...REQ, simulateFailure: { type: "drop", afterTokens: 3 } }, { "x-attic-events": "1" });
    const chunks = sseChunks(await res.text());
    const evs = chunks.filter((c) => c.attic?.event).map((c) => c.attic.event.type);
    expect(evs).toContain("handoff");
    expect(evs.at(-1)).toBe("finish");
    const text = chunks.map((c) => c.choices[0].delta.content ?? "").join("");
    expect(text).toBe(long.replace(/\s+$/, "") + (text.endsWith(" ") ? " " : ""));
    expect(chunks.filter((c) => c.attic?.summary)).toHaveLength(1);
  });

  test("summary carries real cost vs an ESTIMATED top-model baseline, and null when a model has no price", async () => {
    const cheap = prose("small", long);
    cheap.pricing = { inPerM: 1, outPerM: 2 };
    const big = prose("big", long);
    big.pricing = { inPerM: 10, outPerM: 20 };
    const app = createApp({ tiers: [cheap, big], log: () => {} });
    const sum = sseChunks(await (await post(app, { ...REQ }, { "x-attic-events": "1" })).text()).find((c) => c.attic?.summary)!.attic.summary;
    expect(sum.baselineEstimated).toBe(true);
    expect(sum.costComplete).toBe(true);
    expect(sum.costUSD).toBeGreaterThan(0);
    expect(sum.baselineCostUSD).toBeGreaterThan(sum.costUSD);
    expect(sum.baselineModel).toBe("big");
    expect(sum.inputTokens).toBeGreaterThan(0);
    expect(sum.outputTokens).toBeGreaterThan(0);
    expect(sum.pinned).toBe(false);

    const unpriced = sseChunks(await (await post(mkApp(), { ...REQ }, { "x-attic-events": "1" })).text()).find((c) => c.attic?.summary)!.attic.summary;
    expect(unpriced.costUSD).toBeNull();
    expect(unpriced.baselineCostUSD).toBeNull();
  });

  test("a provider that reports no usage is never costed from character counts", async () => {
    const quiet = (name: string): Provider & { pricing: { inPerM: number; outPerM: number } } => ({
      name,
      pricing: { inPerM: 1, outPerM: 2 },
      stream: async function* () { yield "hello there world "; },
    });
    const telemetry = new Telemetry();
    const app = createApp({ tiers: [quiet("a"), quiet("b")], telemetry, log: () => {} });
    const sum = sseChunks(await (await post(app, { ...REQ }, { "x-attic-events": "1" })).text()).find((c) => c.attic?.summary)!.attic.summary;
    expect(sum.costUSD).toBeNull();
    expect(sum.costComplete).toBe(false);
    expect(sum.baselineCostUSD).toBeNull();
    const stats: any = await (await app.request("/api/stats")).json();
    expect(stats.requests).toBe(1);
    expect(stats.requestsCompared).toBe(0);
    expect(stats.savingsPct).toBeNull(); // no data is "unknown", never "100% saved"
    expect(stats.savedUSD).toBeNull();
  });

  test("a tier that fails without reporting usage makes the cost a lower bound, and the request is left out of savings", async () => {
    const cheap = new MockProvider("small", FAST); cheap.pricing = { inPerM: 1, outPerM: 2 };
    const real: Provider & { pricing: { inPerM: number; outPerM: number } } = {
      name: "big", pricing: { inPerM: 10, outPerM: 20 },
      stream: async function* () { yield "the rest of the answer "; },
    };
    const app = createApp({ tiers: [cheap, real], telemetry: new Telemetry(), log: () => {} });
    const sum = sseChunks(await (await post(app, { ...REQ, simulateFailAfterTokens: 3 }, { "x-attic-events": "1" })).text()).find((c) => c.attic?.summary)!.attic.summary;
    expect(sum.handedOff).toBe(true);
    expect(sum.costUSD).toBeGreaterThan(0); // the tier that did report
    expect(sum.costComplete).toBe(false);
    expect(sum.baselineCostUSD).toBeNull();
    expect(((await (await app.request("/api/stats")).json()) as any).requestsCompared).toBe(0);
  });

  test("JSON-mode retries: the discarded tier is billed but the baseline only counts what reached the user", async () => {
    const cheap = prose("small", "this is definitely not json at all, just a long ramble of words"); cheap.pricing = { inPerM: 1, outPerM: 2 };
    const big = new MockProvider("big", FAST); big.pricing = { inPerM: 10, outPerM: 20 };
    const app = createApp({ tiers: [cheap, big], log: () => {} });
    const sum = sseChunks(await (await post(app, { ...REQ, response_format: { type: "json_object" } }, { "x-attic-events": "1" })).text()).find((c) => c.attic?.summary)!.attic.summary;
    expect(sum.handedOff).toBe(true);
    expect(sum.costComplete).toBe(true);
    // Both tiers were billed; the baseline prices only the big tier's output (the discarded ramble never reached the user).
    const bigOnly = (sum.baselineCostUSD as number);
    expect(sum.costUSD).toBeGreaterThan(0);
    expect(bigOnly).toBeGreaterThan(0);
    expect(sum.outputTokens).toBeGreaterThan(Math.round((bigOnly * 1e6 - sum.inputTokens * 10) / 20)); // billed output > delivered output
  });

  test("x-attic-pin-tier runs one tier only, never fails over, and is not logged", async () => {
    const small = new Spy(prose("small", long));
    const bigP = new Spy(prose("big", long));
    const app = createApp({ tiers: [small, bigP], telemetry: new Telemetry(), log: () => {} });
    const r = parse(await (await post(app, { ...REQ }, { "x-attic-pin-tier": "top" })).text());
    expect(r.text.trim()).toBe(long);
    expect(small.signals.length).toBe(0);
    expect(bigP.signals.length).toBe(1);
    expect(((await (await app.request("/api/stats")).json()) as any).requests).toBe(0);
    // unpinned requests are still logged, with their events
    await post(app, { ...REQ, stream: false, simulateFailure: { type: "drop", afterTokens: 3 } });
    const rows = (await (await app.request("/api/requests")).json()) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].events.map((e: any) => e.type)).toContain("handoff");
  });

  test("pin-tier and injection validation", async () => {
    const app = mkApp();
    const bad = (body: object, headers: Record<string, string> = {}) => post(app, { ...REQ, ...body }, headers).then((r) => r.status);
    expect(await bad({}, { "x-attic-pin-tier": "9" })).toBe(400);
    expect(await bad({}, { "x-attic-pin-tier": "nope" })).toBe(400);
    expect(await bad({ simulateFailure: { type: "drop" } }, { "x-attic-pin-tier": "0" })).toBe(400);
    expect(await bad({ simulateFailure: { type: "explode" } })).toBe(400);
    expect(await bad({ simulateFailure: { type: "stall", afterTokens: -1 } })).toBe(400);
    expect(await bad({ simulateFailure: { type: "invalid_json" } })).toBe(400); // needs JSON mode
    expect(await bad({ simulateFailure: { type: "invalid_json" }, response_format: { type: "json_object" } })).toBe(200);
  });

  test("an old attic.db without the events column is migrated, not broken", () => {
    const path = `${process.env.TMPDIR ?? "/tmp"}/attic-migrate-${crypto.randomUUID()}.db`;
    const { Database } = require("bun:sqlite");
    const old = new Database(path, { create: true });
    old.run(`CREATE TABLE requests (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, prompt_preview TEXT, prompt_chars INTEGER,
      output_chars INTEGER, tiers TEXT, escalated INTEGER, reason TEXT, ttft_ms REAL, total_ms REAL,
      est_cost REAL, est_baseline_top REAL, est_baseline_ref REAL, status TEXT)`);
    old.run(`INSERT INTO requests VALUES ('a',1,'old',1,1,'[]',0,NULL,1,1,0,0,0,'ok')`);
    old.close();
    const t = new Telemetry(path);
    expect(t.recent(5)[0]!.events).toBeNull();
    require("node:fs").rmSync(path, { force: true });
  });
});

describe("public demo mode: caps, rate limits, privacy", () => {
  const demoOpts = { perIpPerWindow: 3, windowMs: 60_000, dailyCap: 100, maxConcurrent: 2, maxPromptChars: 50, maxMessages: 2, maxTokens: 100, trustProxy: true };
  const mk = (o: Partial<typeof demoOpts> = {}) => setup({}, {}, { demo: { ...demoOpts, ...o } });
  const body = (content = "hi") => ({ messages: [{ role: "user", content }], stream: false });
  const ip = (n: number) => ({ "x-forwarded-for": `10.0.0.${n}` });

  test("anyone may reach it (no loopback restriction), but cross-origin is still blocked", async () => {
    const { app } = mk();
    const ok = await app.request("http://demo.example.com/health");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).demo).toMatchObject({ perIpPerWindow: 3, maxPromptChars: 50 });
    const cross = await app.request("http://demo.example.com/health", { headers: { origin: "https://evil.example" } });
    expect(cross.status).toBe(403);
  });

  test("non-demo servers still refuse non-loopback hosts", async () => {
    const { app } = setup();
    expect((await app.request("http://demo.example.com/health")).status).toBe(403);
  });

  test("rate limit is per IP and returns 429 with Retry-After", async () => {
    const { app } = mk();
    for (let i = 0; i < 3; i++) expect((await post(app, body(), ip(1))).status).toBe(200);
    const blocked = await post(app, body(), ip(1));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await blocked.json()) as any).error.type).toBe("rate_limit_error");
    expect((await post(app, body(), ip(2))).status).toBe(200); // another visitor is unaffected
  });

  test("daily cap applies across all visitors", async () => {
    const { app } = mk({ dailyCap: 2 });
    expect((await post(app, body(), ip(1))).status).toBe(200);
    expect((await post(app, body(), ip(2))).status).toBe(200);
    const r = await post(app, body(), ip(3));
    expect(r.status).toBe(429);
    expect(((await r.json()) as any).error.message).toContain("daily limit");
  });

  test("concurrency cap rejects extra in-flight requests, and slots are released", async () => {
    const { app } = setup({ firstTokenDelayMs: 150 }, {}, { demo: { ...demoOpts, perIpPerWindow: 50, maxConcurrent: 1 } });
    const first = post(app, body(), ip(1));
    await new Promise((r) => setTimeout(r, 20));
    expect((await post(app, body(), ip(2))).status).toBe(429);
    expect((await first).status).toBe(200);
    expect((await post(app, body(), ip(3))).status).toBe(200);
  });

  test("oversized prompts and too many messages are rejected before any model is called", async () => {
    const { app, p } = mk();
    const long = await post(app, body("x".repeat(51)), ip(1));
    expect(long.status).toBe(400);
    expect(((await long.json()) as any).error.message).toContain("50 characters");
    const many = await post(app, { messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }] }, ip(1));
    expect(many.status).toBe(400);
    expect(p.signals.length).toBe(0);
  });

  test("output length is clamped to the demo ceiling", async () => {
    const seen: (number | undefined)[] = [];
    const spy: Provider = { name: "spy", stream: async function* (req) { seen.push(req.max_tokens); yield "ok "; } };
    const app = createApp({ tiers: [spy, spy], log: () => {}, demo: demoOpts });
    await post(app, { ...body(), max_tokens: 5000 }, ip(1));
    await post(app, body(), ip(1));
    expect(seen).toEqual([100, 100]);
  });

  test("other visitors' requests are never exposed", async () => {
    const { app } = mk();
    await post(app, body("secret prompt"), ip(1));
    const list = await (await app.request("/api/requests")).json();
    expect(list).toEqual([]);
  });
});
