import { afterEach, describe, expect, test } from "bun:test";
import { route, type RouterConfig } from "./src/router.ts";
import { fetchSSE, retryAfterMs } from "./src/streamMonitor.ts";
import { DEFAULT_SWITCH } from "./src/roles.ts";
import { routeSteps, weakReason, type StepConfig } from "./src/stepRouter.ts";
import { ProviderError, type ChatRequest, type Pricing, type Provider, type RouteEvent } from "./src/types.ts";

type Script = string | { text: string; then: ProviderError } | ProviderError;
type Spy = Provider & { calls: ChatRequest[] };
/** One entry per call: text to stream, an error to throw, or text followed by an error. Reports usage like a real provider. */
function seq(name: string, scripts: Script[], pricing?: Pricing): Spy {
  let n = 0;
  const calls: ChatRequest[] = [];
  return {
    name,
    model: name,
    pricing,
    calls,
    async *stream(req, { onUsage }) {
      calls.push(req);
      const s = scripts[Math.min(n++, scripts.length - 1)]!;
      if (s instanceof ProviderError) throw s;
      const text = typeof s === "string" ? s : s.text;
      const words = text.match(/\S+\s*/g) ?? [];
      for (const w of words) yield w;
      onUsage?.({ inputTokens: req.messages.map((m) => m.content).join(" ").split(/\s+/).length, outputTokens: words.length });
      if (typeof s !== "string") throw s.then;
    },
  };
}
const rate = (afterMs?: number) => new ProviderError("http", "HTTP 429: rate limit", 429, afterMs);
const REQ: ChatRequest = { messages: [{ role: "user", content: "hello" }], stream: true };
const GOOD = "a perfectly fine answer with enough words";

function cfg(tiers: Provider[], retry: RouterConfig["retry"] = {}): RouterConfig {
  const waits: number[] = [];
  return { tiers, stallMs: 800, firstTokenMs: 5000, log: () => {}, retry: { sleep: async (ms) => void waits.push(ms), ...retry }, ...{ waits } } as RouterConfig & { waits: number[] };
}
const waitsOf = (c: RouterConfig) => (c as any).waits as number[];
const run = (c: RouterConfig, events?: RouteEvent[], signal = new AbortController().signal) =>
  route(REQ, c, signal, () => {}, events ? (e) => events.push(e) : undefined);

describe("429 backoff (cascade)", () => {
  test("waits exactly what the provider asked (+250 ms), retries the same model, and never hands off", async () => {
    const a = seq("a", [rate(2000), GOOD]);
    const b = seq("b", ["should not run"]);
    const c = cfg([a, b]);
    const events: RouteEvent[] = [];
    const r = await run(c, events);
    expect(r.text.trim()).toBe(GOOD);
    expect(waitsOf(c)).toEqual([2250]);
    expect(a.calls.length).toBe(2);
    expect(b.calls.length).toBe(0);
    expect(r.handedOff).toBe(false);
    expect(events.find((e) => e.type === "retry")).toMatchObject({ type: "retry", attempt: 1, waitMs: 2250, reason: "HTTP 429" });
  });

  test("without a Retry-After it backs off exponentially from the base", async () => {
    const a = seq("a", [rate(), rate(), rate(), GOOD]);
    const c = cfg([a, seq("b", ["x"])], { baseMs: 100 });
    const r = await run(c);
    expect(r.text.trim()).toBe(GOOD);
    const w = waitsOf(c);
    expect(w.length).toBe(3);
    expect(w[0]!).toBeGreaterThanOrEqual(100); expect(w[0]!).toBeLessThanOrEqual(120);
    expect(w[1]!).toBeGreaterThanOrEqual(200); expect(w[1]!).toBeLessThanOrEqual(240);
    expect(w[2]!).toBeGreaterThanOrEqual(400); expect(w[2]!).toBeLessThanOrEqual(480);
  });

  test("a wait longer than the cap is not taken: the next model answers right away", async () => {
    const a = seq("a", [rate(120_000)]);
    const b = seq("b", [GOOD]);
    const c = cfg([a, b], { maxWaitMs: 30_000 });
    const r = await run(c);
    expect(waitsOf(c)).toEqual([]);
    expect(r.handedOff).toBe(true);
    expect(r.text.trim()).toBe(GOOD);
  });

  test("retries are limited, then the tier fails over", async () => {
    const a = seq("a", [rate(10)]);
    const b = seq("b", [GOOD]);
    const c = cfg([a, b], { maxRetries: 2 });
    const r = await run(c);
    expect(a.calls.length).toBe(3); // first try + 2 retries
    expect(waitsOf(c).length).toBe(2);
    expect(r.handedOff).toBe(true);
  });

  test("503 and 529 retry too; a plain 500 does not", async () => {
    const a = seq("a", [new ProviderError("http", "HTTP 503", 503, 5), GOOD]);
    const c1 = cfg([a, seq("b", ["x"])]);
    expect((await run(c1)).handedOff).toBe(false);
    const a2 = seq("a", [new ProviderError("http", "HTTP 529", 529, 5), GOOD]);
    expect((await run(cfg([a2, seq("b", ["x"])]))).handedOff).toBe(false);
    const a3 = seq("a", [new ProviderError("http", "HTTP 500", 500)]);
    const c3 = cfg([a3, seq("b", [GOOD])]);
    const r3 = await run(c3);
    expect(a3.calls.length).toBe(1);
    expect(waitsOf(c3)).toEqual([]);
    expect(r3.handedOff).toBe(true);
  });

  test("the shared budget caps the total time spent waiting across calls", async () => {
    const budget = { remainingMs: 3000 };
    const mk = () => cfg([seq("a", [rate(2000), GOOD]), seq("b", [GOOD])], { budget });
    const c1 = mk();
    expect((await run(c1)).handedOff).toBe(false); // waits 2250 of the 3000
    expect(budget.remainingMs).toBe(750);
    const c2 = mk();
    expect((await run(c2)).handedOff).toBe(true); // needs 2250, only 750 left: escalate instead
    expect(waitsOf(c2)).toEqual([]);
  });

  test("a client that disconnects during the wait stops the request promptly", async () => {
    const ac = new AbortController();
    const a = seq("a", [rate(60_000), GOOD]);
    const c: RouterConfig = { tiers: [a, seq("b", ["x"])], stallMs: 800, firstTokenMs: 5000, log: () => {}, retry: { maxWaitMs: 120_000 } };
    const p = run(c, undefined, ac.signal);
    setTimeout(() => ac.abort(), 30);
    const t0 = performance.now();
    const r = await p;
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(r.aborted).toBe(true);
    expect(a.calls.length).toBe(1);
  });
});

describe("empty answers (cascade)", () => {
  test("a model that answers 200 OK with nothing hands off to the next model", async () => {
    const a = seq("a", [""]);
    const b = seq("b", [GOOD]);
    const r = await run(cfg([a, b]));
    expect(r.handedOff).toBe(true);
    expect(r.failures[0]).toMatchObject({ kind: "empty" });
    expect(r.text.trim()).toBe(GOOD);
  });
  test("whitespace-only counts as empty; the last tier being empty is reported as an error, not a silent blank answer", async () => {
    const r = await run(cfg([seq("a", ["   \n "]), seq("b", [""])]));
    expect(r.error).toContain("empty answer");
    expect(r.text.trim()).toBe("");
  });
});

describe("Retry-After parsing and fetchSSE", () => {
  test("header seconds, header ms, body phrases", () => {
    expect(retryAfterMs(new Headers({ "retry-after": "7" }))).toBe(7000);
    expect(retryAfterMs(new Headers({ "retry-after-ms": "1500" }))).toBe(1500);
    expect(retryAfterMs(undefined, "Please try again in 19.32s. Need more tokens?")).toBe(19320);
    expect(retryAfterMs(undefined, "try again in 250ms")).toBe(250);
    expect(retryAfterMs(undefined, "Please try again in 2m3.5s.")).toBe(123500);
    expect(retryAfterMs(undefined, "no hint")).toBeUndefined();
  });
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  test("a 429 response becomes a ProviderError carrying the wait", async () => {
    globalThis.fetch = (async () => new Response('{"error":{"message":"Rate limit. Please try again in 4.5s."}}', { status: 429 })) as unknown as typeof fetch;
    const it = fetchSSE("https://x.test", { method: "POST" }, new AbortController().signal);
    const err = await it.next().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: "http", status: 429, retryAfterMs: 4500 });
  });
});

describe("a step never ends empty", () => {
  const cheapP: Pricing = { inPerM: 0.1, outPerM: 0.5 };
  const strongP: Pricing = { inPerM: 0.2, outPerM: 2 };
  const stepCfg = (cheap: Provider, strong: Provider, extra: Partial<StepConfig> = {}): StepConfig & { waits: number[] } => {
    const waits: number[] = [];
    return {
      models: { cheap, strong },
      escalation: ["strong"],
      switch: DEFAULT_SWITCH,
      gate: { enabled: false },
      router: { stallMs: 800, firstTokenMs: 5000, log: () => {}, tiers: [cheap, strong], retry: { sleep: async (ms) => void waits.push(ms) } },
      waits,
      ...extra,
    };
  };
  const go = (text: string, c: StepConfig) => routeSteps({ messages: [{ role: "user", content: text }], stream: true }, c, new AbortController().signal, () => {});

  test("an empty step is retried on the same model with a nudge, and the retry's text is the step", async () => {
    const strong = seq("big", ["", GOOD], strongP);
    const cheap = seq("small", ["unused"], cheapP);
    const r = await go("Review this please", stepCfg(cheap, strong, { escalation: [] }));
    expect(r.error).toBeUndefined();
    expect(r.text.trim()).toBe(GOOD);
    expect(r.decisions[0]).toMatchObject({ attempts: 2, retryReason: "weak output: empty" });
    expect(strong.calls[1]!.messages.at(-1)!.content).toContain("empty or unusable");
    expect(r.events.filter((e) => e.type === "step_retry")).toHaveLength(1);
  });

  test("still empty after retries: the step switches to the other model on the last try", async () => {
    const strong = seq("big", [""], strongP);
    const cheap = seq("small", [GOOD], cheapP);
    const r = await go("Review this please", stepCfg(cheap, strong, { escalation: [] }));
    expect(r.error).toBeUndefined();
    expect(r.decisions[0]).toMatchObject({ attempts: 3, model: "big", finalModel: "small" });
    expect(r.text.trim()).toBe(GOOD);
  });

  test("when every try is empty the request errors; no blank step and no dangling separator reach the user", async () => {
    const strong = seq("big", ["PLAN PLAN PLAN PLAN PLAN", ""], strongP);
    const cheap = seq("small", [""], cheapP);
    const r = await go("Plan it, then review it", stepCfg(cheap, strong));
    expect(r.error).toContain('Step 2');
    expect(r.error).toContain("failed after 3 tries");
    expect(r.text).toBe("PLAN PLAN PLAN PLAN PLAN"); // nothing appended: no separator without text
    expect(r.decisions).toHaveLength(2);
    expect(r.decisions[1]).toMatchObject({ attempts: 3 });
  });

  test("a step cut off by errors resumes from the partial text instead of starting over", async () => {
    const half = "the first half of a long stage";
    const big = seq("big", [{ text: half, then: new ProviderError("connection", "reset") }, " and the second half of it"], strongP);
    const r = await go("Review this please", stepCfg(seq("small", ["x"], cheapP), big, { escalation: [] }));
    expect(r.error).toBeUndefined();
    expect(r.decisions[0]).toMatchObject({ attempts: 2 });
    expect(big.calls[1]!.messages.at(-1)!.content).toContain(`<partial>\n${half}`);
    expect(r.text.startsWith(half)).toBe(true);
    expect(r.text).toContain("second half");
  });

  test("rate limits inside a step are waited out and logged on the step", async () => {
    const strong = seq("big", [rate(1000), GOOD], strongP);
    const c = stepCfg(seq("small", ["x"], cheapP), strong, { escalation: [] });
    const r = await go("Review this please", c);
    expect(r.error).toBeUndefined();
    expect(c.waits).toEqual([1250]);
    expect(r.decisions[0]).toMatchObject({ attempts: 1, waitedMs: 1250 });
    expect(r.events.some((e) => e.type === "retry")).toBe(true);
  });

  test("a request-wide wait budget stops endless rate-limit waiting and reports it", async () => {
    const strong = seq("big", [rate(40_000)], strongP);
    const c = stepCfg(seq("small", ["x"], cheapP), strong, { escalation: [], maxWaitMs: 90_000 });
    c.router.retry = { ...c.router.retry, maxWaitMs: 60_000 };
    const r = await go("Review this please", c);
    expect(r.error).toContain("failed after 2 tries"); // waited once (40.25 s), then the budget (49.75 s) allowed a second wait... then gave up
    expect(r.text).toBe("");
  });

  test("a 413 'request too large' retries with a squeezed context instead of giving up", async () => {
    const tooBig = new ProviderError("http", "HTTP 413: Request too large for model", 413);
    const prevText = "word ".repeat(6000);
    const big = seq("big", [prevText, tooBig, "a proper review after squeezing the context"], strongP);
    const r = await go("Plan it, then review it", stepCfg(seq("small", ["unused"], cheapP), big, { escalation: [], context: { prevMaxChars: 8000 } }));
    expect(r.error).toBeUndefined();
    expect(r.decisions[1]!.attempts).toBe(2);
    const sizes = big.calls.filter((c) => c.messages[0]!.content.includes("Stage 2 of 2")).map((c) => c.messages[0]!.content.length);
    expect(sizes.length).toBe(2);
    expect(sizes[1]!).toBeLessThan(sizes[0]! * 0.7); // the second try sent a much smaller prompt
  });

  test("JSON-mode requests are never split into steps", async () => {
    const cheap = seq("small", ['{"a": 1, "b": "enough characters here"}'], cheapP);
    const r = await routeSteps({ messages: [{ role: "user", content: "Plan, build and review a page as json" }], stream: true, response_format: { type: "json_object" } }, stepCfg(cheap, seq("big", ["x"], strongP)), new AbortController().signal, () => {});
    expect(r.plan.steps).toHaveLength(1);
    expect(r.error).toBeUndefined();
  });

  test("weakReason: empty, whitespace and very short are weak; real text is not", () => {
    expect(weakReason("")).toBe("empty");
    expect(weakReason(" \n")).toBe("empty");
    expect(weakReason("ok.")).toContain("too short");
    expect(weakReason("this is a real sentence")).toBeNull();
    expect(weakReason("ok.", 1)).toBeNull();
  });
});
