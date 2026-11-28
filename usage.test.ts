// Provider-reported usage (B1). Fixtures mimic each provider's documented stream format;
// they are NOT recordings of live calls. Live verification still needed.
import { afterEach, describe, expect, test } from "bun:test";
import { AnthropicProvider } from "./src/providers/anthropic.ts";
import { GeminiProvider } from "./src/providers/gemini.ts";
import { OpenAICompatProvider } from "./src/providers/openaiCompat.ts";
import { route } from "./src/router.ts";
import type { ChatRequest, Provider, Usage } from "./src/types.ts";

const REQ: ChatRequest = { messages: [{ role: "user", content: "hi" }], stream: true };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const sse = (...events: (object | string)[]) =>
  new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

function stubFetch(res: () => Response) {
  const seen: any[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    seen.push(JSON.parse(init.body));
    return res();
  }) as typeof fetch;
  return seen;
}

async function run(p: Provider) {
  let text = "";
  let usage: Usage | undefined;
  for await (const d of p.stream(REQ, { signal: new AbortController().signal, onUsage: (u) => (usage = u) })) text += d;
  return { text, usage };
}

describe("provider-reported usage", () => {
  test("OpenAI-compatible: reads final-chunk usage incl. cached and reasoning tokens, and asks for it", async () => {
    const seen = stubFetch(() =>
      sse(
        { choices: [{ delta: { content: "Hi" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 40,
            prompt_tokens_details: { cached_tokens: 100 },
            completion_tokens_details: { reasoning_tokens: 25 },
          },
        },
        "[DONE]",
      ),
    );
    const r = await run(new OpenAICompatProvider({ name: "openai", baseUrl: "http://x/v1", model: "m" }));
    expect(r.text).toBe("Hi");
    expect(r.usage).toEqual({ inputTokens: 120, outputTokens: 40, cachedReadTokens: 100, reasoningTokens: 25 });
    expect(seen[0].stream_options).toEqual({ include_usage: true });
  });

  test("OpenAI-compatible: Groq's x_groq.usage is read too", async () => {
    stubFetch(() =>
      sse(
        { choices: [{ delta: { content: "Hi" } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }], x_groq: { usage: { prompt_tokens: 9, completion_tokens: 3 } } },
        "[DONE]",
      ),
    );
    const r = await run(new OpenAICompatProvider({ name: "groq", baseUrl: "http://x/v1", model: "m" }));
    expect(r.usage).toEqual({ inputTokens: 9, outputTokens: 3 });
  });

  test("OpenAI-compatible: reasoning_effort is sent only to gpt-oss models", async () => {
    const seen = stubFetch(() => sse({ choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }, "[DONE]"));
    const req: ChatRequest = { ...REQ, reasoning_effort: "low" };
    const go = async (model: string) => {
      for await (const _ of new OpenAICompatProvider({ name: "groq", baseUrl: "http://x/v1", model }).stream(req, { signal: new AbortController().signal })) void _;
    };
    await go("openai/gpt-oss-20b");
    await go("llama3.1-8b");
    expect(seen[0].reasoning_effort).toBe("low");
    expect(seen[1].reasoning_effort).toBeUndefined();
  });

  test("OpenAI-compatible: a server that reports nothing leaves usage undefined (no invented numbers)", async () => {
    stubFetch(() => sse({ choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] }, "[DONE]"));
    const r = await run(new OpenAICompatProvider({ name: "ollama", baseUrl: "http://x/v1", model: "m" }));
    expect(r.usage).toBeUndefined();
  });

  test("Gemini: usageMetadata maps to usage, thinking tokens count as output", async () => {
    stubFetch(() =>
      sse(
        { candidates: [{ content: { parts: [{ text: "Hi" }] } }] },
        {
          candidates: [{ content: { parts: [{ text: "!" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 30, cachedContentTokenCount: 20 },
        },
      ),
    );
    const r = await run(new GeminiProvider("k", "gemini-x"));
    expect(r.text).toBe("Hi!");
    expect(r.usage).toEqual({ inputTokens: 50, outputTokens: 40, cachedReadTokens: 20, reasoningTokens: 30 });
  });

  test("Anthropic: input and cache counts from message_start, cumulative output from message_delta", async () => {
    stubFetch(() =>
      sse(
        {
          type: "message_start",
          message: { usage: { input_tokens: 15, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, output_tokens: 1 } },
        },
        { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } },
        { type: "message_delta", usage: { output_tokens: 22 } },
        { type: "message_stop" },
      ),
    );
    const r = await run(new AnthropicProvider("k", "claude-x"));
    expect(r.text).toBe("Hi");
    expect(r.usage).toEqual({ inputTokens: 815, outputTokens: 22, cachedReadTokens: 800, cacheWriteTokens: 0 });
  });
});

describe("router records reported usage per tier", () => {
  test("each tier that ran carries its own reported usage, including the failed one", async () => {
    const flaky: Provider = {
      name: "cheap",
      async *stream(_r, { onUsage }) {
        yield "hello ";
        onUsage?.({ inputTokens: 10, outputTokens: 2 });
        throw new (await import("./src/types.ts")).ProviderError("connection", "reset");
      },
    };
    const good: Provider = {
      name: "big",
      async *stream(_r, { onUsage }) {
        yield "world ";
        onUsage?.({ inputTokens: 30, outputTokens: 5 });
      },
    };
    const res = await route(REQ, { tiers: [flaky, good], stallMs: 800, firstTokenMs: 5000 }, new AbortController().signal, () => {});
    expect(res.handedOff).toBe(true);
    expect(res.tierUsage.map((u) => u.reported)).toEqual([
      { inputTokens: 10, outputTokens: 2 },
      { inputTokens: 30, outputTokens: 5 },
    ]);
  });
});

import { reportedCostUSD } from "./src/pricing.ts";

describe("reportedCostUSD", () => {
  const p = { inPerM: 3, outPerM: 15, cachedInPerM: 0.3, cacheWritePerM: 3.75 };
  test("splits fresh, cached-read and cache-write input; output at output rate", () => {
    // 1000 total input = 100 fresh + 800 cached read + 100 cache write; 200 output
    const c = reportedCostUSD(p, { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 800, cacheWriteTokens: 100 });
    expect(c).toBeCloseTo((100 * 3 + 800 * 0.3 + 100 * 3.75 + 200 * 15) / 1e6, 12);
  });
  test("no cache rates: cached tokens are billed at the normal input rate (never a made-up discount)", () => {
    const c = reportedCostUSD({ inPerM: 2, outPerM: 8 }, { inputTokens: 500, outputTokens: 10, cachedReadTokens: 400 });
    expect(c).toBeCloseTo((500 * 2 + 10 * 8) / 1e6, 12);
  });
  test("missing price or usage is null, not zero", () => {
    expect(reportedCostUSD(undefined, { inputTokens: 1, outputTokens: 1 })).toBeNull();
    expect(reportedCostUSD(p, undefined)).toBeNull();
  });
});

import { PRICE_BOOK } from "./src/pricing.ts";

describe("price book", () => {
  test("every entry cites an https source, an access date and a status", () => {
    for (const [model, e] of Object.entries(PRICE_BOOK)) {
      expect(e.source, model).toMatch(/^https:\/\//);
      expect(e.accessed, model).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(["summarized", "verified"], model).toContain(e.status);
    }
  });
  test("a tiered price returns null above its valid range instead of a wrong cost", () => {
    const haiku = PRICE_BOOK["claude-haiku-5-5"]!.pricing;
    expect(reportedCostUSD(haiku, { inputTokens: 50_000, outputTokens: 100 })).not.toBeNull();
    expect(reportedCostUSD(haiku, { inputTokens: 150_000, outputTokens: 100 })).toBeNull();
  });
});

import { activePrices, baselineCostUSD, runCost } from "./src/pricing.ts";
import type { TierUsage } from "./src/types.ts";

describe("runCost and baselineCostUSD", () => {
  const cheap = { inPerM: 0.1, outPerM: 0.4 };
  const top = { inPerM: 4, outPerM: 20 };
  const tu = (tier: number, reported?: { inputTokens: number; outputTokens: number; reasoningTokens?: number }, delivered?: boolean): TierUsage => ({
    tier, provider: "p", outChars: 1, ...(reported && { reported }), ...(delivered !== undefined && { delivered }),
  });

  test("reasoning tokens are inside outputTokens and billed once, at the output rate", () => {
    // 123 output tokens of which 58 are reasoning (a real Groq reading): cost uses 123, not 123 + 58 and not the visible text.
    const rc = runCost([tu(0, { inputTokens: 84, outputTokens: 123, reasoningTokens: 58 })], [cheap]);
    expect(rc.costUSD).toBeCloseTo((84 * 0.1 + 123 * 0.4) / 1e6, 12);
    expect(rc.reasoningTokens).toBe(58);
    expect(rc.outputTokens).toBe(123);
    expect(rc.complete).toBe(true);
  });

  test("a tier with no reported usage makes the cost a lower bound", () => {
    const rc = runCost([tu(0, { inputTokens: 10, outputTokens: 10 }), tu(1)], [cheap, top]);
    expect(rc.costUSD).toBeCloseTo((10 * 0.1 + 10 * 0.4) / 1e6, 12);
    expect(rc.complete).toBe(false);
    expect(rc.uncostedTiers).toBe(1);
  });

  test("no usage or no price anywhere is null, never zero", () => {
    expect(runCost([tu(0)], [cheap]).costUSD).toBeNull();
    expect(runCost([tu(0, { inputTokens: 1, outputTokens: 1 })], [undefined]).costUSD).toBeNull();
    expect(runCost([], []).complete).toBe(false);
  });

  test("baseline = top model price on first tier's input tokens and delivered output tokens", () => {
    const b = baselineCostUSD(top, [tu(0, { inputTokens: 100, outputTokens: 30 }), tu(1, { inputTokens: 130, outputTokens: 70 })]);
    expect(b).toBeCloseTo((100 * 4 + 100 * 20) / 1e6, 12); // 30 + 70 output tokens; the re-read of delivered text is not part of the baseline input
  });

  test("baseline skips discarded tiers and is null when a delivered tier lacks usage or the top has no price", () => {
    const b = baselineCostUSD(top, [tu(0, { inputTokens: 100, outputTokens: 500 }, false), tu(1, { inputTokens: 100, outputTokens: 40 })]);
    expect(b).toBeCloseTo((100 * 4 + 40 * 20) / 1e6, 12);
    expect(baselineCostUSD(top, [tu(0, { inputTokens: 1, outputTokens: 1 }), tu(1)])).toBeNull();
    expect(baselineCostUSD(undefined, [tu(0, { inputTokens: 1, outputTokens: 1 })])).toBeNull();
  });
});

describe("price book hygiene", () => {
  test("every shipped entry was verified against raw page text, and dated prices expire instead of going stale", () => {
    for (const [model, e] of Object.entries(PRICE_BOOK)) expect(e.status, model).toBe("verified");
    expect(activePrices(new Date("2026-12-31T23:00:00Z"))["gemini-3.8-flash"]).toBeDefined();
    expect(activePrices(new Date("2027-01-01T00:00:00Z"))["gemini-3.8-flash"]).toBeUndefined();
  });
  test("models that could not be verified from the provider's page are not in the book", () => {
    expect(PRICE_BOOK["gpt-5-nano"]).toBeUndefined();
    expect(PRICE_BOOK["grok-4.3"]).toBeUndefined();
  });
});
