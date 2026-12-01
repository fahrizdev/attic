import { describe, expect, test } from "bun:test";
import { createApp } from "./src/index.ts";
import { evaluateGate, predictRouting } from "./src/gate.ts";
import { planRules } from "./src/planner.ts";
import { DEFAULT_CONTEXT, DEFAULT_GATE, DEFAULT_SWITCH, parseRoles } from "./src/roles.ts";
import type { ModelRef } from "./src/switch.ts";
import type { ChatRequest, Pricing, Provider } from "./src/types.ts";

const model = (id: string, p?: Pricing): ModelRef => ({ id, pricing: p });
const cheap4x = model("small", { inPerM: 0.1, outPerM: 0.5 });
const strong = model("big", { inPerM: 0.2, outPerM: 2 }); // 4x on output
const gate = (plan: string, models = { cheap: cheap4x, strong }, chars = 400, g = DEFAULT_GATE) =>
  evaluateGate(planRules(plan), models, chars, DEFAULT_SWITCH, DEFAULT_CONTEXT, g);

describe("worth routing? gate", () => {
  test("single-step requests and a disabled gate just pass", () => {
    expect(gate("Explain how a hash map works")).toMatchObject({ pass: true, reason: "single-step request" });
    expect(gate("Plan, build and review a page", undefined, 400, { ...DEFAULT_GATE, enabled: false })).toMatchObject({ pass: true, reason: "gate disabled" });
  });

  test("an unknown price means no prediction, so one model runs and it says why", () => {
    const g = gate("Plan, build and review a page", { cheap: model("small"), strong });
    expect(g.pass).toBe(false);
    expect(g.reason).toContain("no listed price for small");
    expect(g.predictedSavingsPct).toBeNull();
  });

  test("Groq's real 2x pair (0.3 / 0.6) clears the price-gap check: the same 2x threshold the router uses", () => {
    const g = gate("Plan, build and review a page", { cheap: model("small", { inPerM: 0.075, outPerM: 0.3 }), strong: model("big", { inPerM: 0.15, outPerM: 0.6 }) });
    expect(g.priceRatio).toBeCloseTo(2, 5);
    expect(g.reason).not.toContain("price gap is only");
    expect(g.predictedSavingsPct).not.toBeNull(); // it went on to predict the saving
  });

  test("a price gap under 2x fails with the gap in the reason", () => {
    const g = gate("Plan, build and review a page", { cheap: model("small", { inPerM: 0.1, outPerM: 0.3 }), strong: model("big", { inPerM: 0.15, outPerM: 0.57 }) });
    expect(g.pass).toBe(false);
    expect(g.reason).toContain("only 1.9x (needs 2x)");
    expect(g.reason).toContain("big runs the whole task");
    expect(g.predictedSavingsPct).toBeNull();
  });

  test("an all-local (free) ladder can't save money: it says so instead of claiming a saving", () => {
    const free = { inPerM: 0, outPerM: 0 };
    const g = gate("Plan, build and review a page", { cheap: model("ollama:small", free), strong: model("ollama:big", free) });
    expect(g.pass).toBe(false);
    expect(g.reason).toContain("costs nothing per token");
    expect(g.predictedSavingsPct).toBeNull();
  });

  test("a free local cheap model under a paid strong one is no price-gap failure; the ratio is recorded as null", () => {
    const g = gate("Plan, build and review a page", { cheap: model("ollama:small", { inPerM: 0, outPerM: 0 }), strong });
    expect(g.priceRatio).toBeNull();
    expect(g.reason).not.toContain("price gap is only");
    expect(g.predictedSavingsPct!).toBeGreaterThan(0);
    expect(g.predictedRoutedUSD!).toBeLessThan(g.predictedSingleUSD!);
  });

  test("a wide gap with a long cheap step passes and predicts a real saving", () => {
    const g = gate("Plan, build and review a page");
    expect(g.pass).toBe(true);
    expect(g.priceRatio).toBe(4);
    expect(g.predictedSavingsPct!).toBeGreaterThan(30);
    expect(g.predictedRoutedUSD!).toBeLessThan(g.predictedSingleUSD!);
    expect(g.reason).toContain("predicted saving");
  });

  test("a wide gap but mostly strong-role work: the saving is under the threshold, so no routing", () => {
    const g = gate("1. design the API\n2. implement the auth flow\n3. review everything\n4. list the pros and cons");
    expect(g.pass).toBe(false);
    expect(g.predictedSavingsPct!).toBeLessThan(15);
    expect(g.reason).toContain("after re-sending context");
  });

  test("re-sending context is counted: the same plan predicts a smaller saving in 'full' mode than in diet mode", () => {
    const plan = planRules("Research the market, write a draft, polish it, then review it");
    const diet = predictRouting(plan, { cheap: cheap4x, strong }, 400, DEFAULT_SWITCH, { ...DEFAULT_CONTEXT, mode: "diet" });
    const full = predictRouting(plan, { cheap: cheap4x, strong }, 400, DEFAULT_SWITCH, { ...DEFAULT_CONTEXT, mode: "full" });
    expect(full.routedUSD!).toBeGreaterThanOrEqual(diet.routedUSD!);
    expect(diet.singleUSD).toBe(full.singleUSD);
  });

  test("roles.json can tune the gate and the diet, and rejects nonsense", () => {
    const r = parseRoles({ gate: { minPriceRatio: 5, minSavingsPct: 25 }, context: { mode: "full", prevMaxChars: 5000 } });
    expect(r.gate).toMatchObject({ enabled: true, minPriceRatio: 5, minSavingsPct: 25 });
    expect(r.context).toMatchObject({ mode: "full", prevMaxChars: 5000, summaryChars: 240 });
    expect(() => parseRoles({ gate: { minSavingsPct: 150 } })).toThrow(/gate/);
    expect(() => parseRoles({ context: { mode: "weird" } })).toThrow(/context/);
  });
});

describe("the gate in the router", () => {
  type Spy = Provider & { calls: ChatRequest[] };
  const spy = (name: string, text: string, pricing: Pricing): Spy => {
    const calls: ChatRequest[] = [];
    return {
      name, model: name, pricing, calls,
      async *stream(req, { onUsage }) {
        calls.push(req);
        const words = text.match(/\S+\s*/g)!;
        for (const w of words) yield w;
        onUsage?.({ inputTokens: req.messages.map((m) => m.content).join(" ").split(/\s+/).length, outputTokens: words.length });
      },
    };
  };
  const post = (app: ReturnType<typeof createApp>, body: object) =>
    app.request("http://localhost:3000/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", "x-attic-mode": "steps", "x-attic-events": "1" }, body: JSON.stringify(body) });
  const sse = (raw: string) => raw.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)));
  const body = { stream: true, messages: [{ role: "user", content: "Plan, build and review a small landing page" }] };

  test("a price gap under 2x: the whole task runs on the strong model, untouched, and costs exactly the baseline", async () => {
    const cheap = spy("small", "cheap answer words that should never be used here", { inPerM: 0.1, outPerM: 0.3 });
    const big = spy("big", "the strong model answers the entire request in one go", { inPerM: 0.2, outPerM: 0.57 }); // 1.9x
    const app = createApp({ tiers: [cheap, big], log: () => {}, steps: { models: { cheap, strong: big } } });
    const chunks = sse(await (await post(app, body)).text());
    const sum = chunks.find((c) => c.attic?.summary).attic.summary;
    expect(cheap.calls.length).toBe(0);
    expect(big.calls.length).toBe(1);
    expect(big.calls[0]!.messages[0]!.content).toBe(body.messages[0]!.content); // request sent untouched: no stage instructions
    expect(sum.gate).toMatchObject({ pass: false });
    expect(sum.gate.reason).toContain("price gap is only 1.9x");
    expect(sum.steps).toHaveLength(1);
    expect(sum.steps[0].reason).toContain("single model, routing skipped");
    expect(sum.costUSD).toBeCloseTo(sum.baselineCostUSD, 12); // by design: never more than the single-model baseline
    expect(chunks.some((c) => c.attic?.event?.type === "gate" && c.attic.event.pass === false)).toBe(true);
  });

  test("a 4x price gap routes step by step, and the gate says so", async () => {
    const cheap = spy("small", "cheap model writes the long build step here", { inPerM: 0.1, outPerM: 0.5 });
    const big = spy("big", "strong model writes this stage of the answer", { inPerM: 0.2, outPerM: 2 });
    const app = createApp({ tiers: [cheap, big], log: () => {}, steps: { models: { cheap, strong: big } } });
    const sum = sse(await (await post(app, body)).text()).find((c) => c.attic?.summary).attic.summary;
    expect(sum.gate).toMatchObject({ pass: true });
    expect(sum.steps).toHaveLength(3);
    expect(cheap.calls.length).toBe(1);
  });

  test("the gate verdict is stored with the request", async () => {
    const cheap = spy("small", "cheap words here for the test", { inPerM: 0.1, outPerM: 0.3 });
    const big = spy("big", "strong words here for the test", { inPerM: 0.2, outPerM: 0.6 });
    const app = createApp({ tiers: [cheap, big], log: () => {}, steps: { models: { cheap, strong: big } } });
    await (await post(app, body)).text(); // read the stream to the end so the request is logged
    const rows = (await (await app.request("/api/requests")).json()) as any[];
    expect(rows[0].gate).toMatchObject({ pass: false });
  });
});
