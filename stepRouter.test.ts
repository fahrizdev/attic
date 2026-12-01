import { describe, expect, test } from "bun:test";
import { createApp, providersFromEnv, startupConfig, stepModels } from "./src/index.ts";
import { DEFAULT_SWITCH } from "./src/roles.ts";
import { MockProvider } from "./src/providers/mock.ts";
import { buildStepRequest, routeSteps, type StepConfig } from "./src/stepRouter.ts";
import { planRules } from "./src/planner.ts";
import { Telemetry } from "./src/telemetry.ts";
import { ProviderError, type ChatRequest, type Pricing, type Provider, type RouteEvent } from "./src/types.ts";

type Spy = Provider & { calls: ChatRequest[] };
/** Scripted provider: answers each call with the next script entry and reports usage (one token per word). */
function scripted(name: string, scripts: string[], pricing?: Pricing, opts: { failFirstAfter?: number } = {}): Spy {
  let n = 0;
  const calls: ChatRequest[] = [];
  return {
    name,
    model: name,
    pricing,
    calls,
    async *stream(req, { onUsage }) {
      calls.push(req);
      const text = scripts[Math.min(n, scripts.length - 1)]!;
      const first = n === 0;
      n++;
      const words = text.match(/\S+\s*/g) ?? [];
      const inTok = req.messages.map((m) => m.content).join(" ").split(/\s+/).length;
      let sent = 0;
      try {
        for (const w of words) {
          if (first && opts.failFirstAfter !== undefined && sent >= opts.failFirstAfter) throw new ProviderError("connection", "reset");
          sent++;
          yield w;
        }
      } finally {
        onUsage?.({ inputTokens: inTok, outputTokens: sent });
      }
    },
  };
}

const cheapPrice: Pricing = { inPerM: 0.1, outPerM: 0.5 };
const strongPrice: Pricing = { inPerM: 0.2, outPerM: 2 }; // 4x on output
const cfgOf = (cheap: Provider, strong: Provider, extra: Partial<StepConfig> = {}): StepConfig => ({
  models: { cheap, strong },
  escalation: ["strong"],
  switch: DEFAULT_SWITCH,
  minChars: 1, // these tests use tiny scripted answers
  gate: { enabled: false }, // mechanics tests: the gate has its own tests
  router: { stallMs: 800, firstTokenMs: 5000, log: () => {}, tiers: [cheap, strong] },
  ...extra,
});
const REQ = (text: string): ChatRequest => ({ messages: [{ role: "user", content: text }], stream: true });
const run = (req: ChatRequest, cfg: StepConfig, events?: RouteEvent[]) =>
  routeSteps(req, cfg, new AbortController().signal, () => {}, events ? (e) => events.push(e) : undefined);

describe("step router", () => {
  test("plan, build, review: models switch strong -> cheap -> strong, and every step is logged", async () => {
    const strong = scripted("big", ["The plan is three sections.", "The review found no problems."], strongPrice);
    const cheap = scripted("small", ["<html> long page body here </html>"], cheapPrice);
    const events: RouteEvent[] = [];
    const r = await run(REQ("Plan, build and review a small landing page"), cfgOf(cheap, strong), events);

    expect(r.error).toBeUndefined();
    expect(r.plan.planner).toBe("rules");
    expect(r.decisions.map((d) => [d.step, d.role, d.model, d.action])).toEqual([
      [0, "strong", "big", "start"],
      [1, "cheap", "small", "switch"],
      [2, "strong", "big", "switch"],
    ]);
    expect(r.text).toBe("The plan is three sections.\n\n<html> long page body here </html>\n\nThe review found no problems.");
    // events: plan, then step_start/step_end per step, one finish
    expect(events.filter((e) => e.type === "plan")).toHaveLength(1);
    expect(events.filter((e) => e.type === "step_start")).toHaveLength(3);
    expect(events.filter((e) => e.type === "step_end")).toHaveLength(3);
    expect(events.filter((e) => e.type === "finish")).toHaveLength(1);
    expect(events.at(-1)!.type).toBe("finish");
  });

  test("each step gets the task, a recap of older steps and the previous step's output (the diet), not the full transcript", async () => {
    const plan1 = "PLAN-TEXT " + Array.from({ length: 300 }, (_, i) => `step${i}`).join(" "); // long, no repeated sentences (the loop detector would fire)
    const strong = scripted("big", [plan1, "REVIEW-TEXT"], strongPrice);
    const cheap = scripted("small", ["BUILD-TEXT"], cheapPrice);
    await run(REQ("Plan, build and review a page"), cfgOf(cheap, strong));
    const build = cheap.calls[0]!.messages;
    expect(build).toHaveLength(1); // still one user message
    expect(build[0]!.content).toContain("Stage 2 of 3");
    expect(build[0]!.content).toContain("<previous>\nPLAN-TEXT"); // the previous step in full
    expect(build[0]!.content).not.toContain("Earlier stages"); // nothing older yet
    const review = strong.calls[1]!.messages[0]!.content;
    expect(review).toContain("Stage 3 of 3");
    expect(review).toContain("<previous>\nBUILD-TEXT"); // the previous step in full
    expect(review).toContain("Earlier stages, in brief");
    expect(review).toContain("Plan a page: PLAN-TEXT"); // older step: title plus a gist
    expect(review).not.toContain(plan1); // ...not its full text
    expect(strong.calls[0]!.messages[0]!.content).not.toContain("<previous>"); // first step has no prior work
  });

  test("context mode 'full' still sends every earlier output whole", async () => {
    const plan1 = "PLAN-TEXT " + Array.from({ length: 300 }, (_, i) => `step${i}`).join(" ");
    const strong = scripted("big", [plan1, "REVIEW-TEXT"], strongPrice);
    const cheap = scripted("small", ["BUILD-TEXT"], cheapPrice);
    await run(REQ("Plan, build and review a page"), cfgOf(cheap, strong, { context: { mode: "full" } }));
    const review = strong.calls[1]!.messages[0]!.content;
    expect(review).toContain("<done>");
    expect(review).toContain(plan1);
    expect(review).toContain("BUILD-TEXT");
  });

  test("the diet sends far fewer input tokens on later steps than the full transcript would (mock tokens = words)", async () => {
    const big = (tag: string) => Array.from({ length: 400 }, (_, i) => `${tag}${i}`).join(" ");
    const mkRun = async (mode: "diet" | "full") => {
      const strong = scripted("big", [big("p"), big("r")], strongPrice);
      const cheap = scripted("small", [big("b"), big("c")], cheapPrice);
      const r = await run(REQ("Plan, build, polish and review a page"), cfgOf(cheap, strong, { context: { mode } }));
      return r.decisions.map((d) => d.inputTokens!);
    };
    const diet = await mkRun("diet");
    const full = await mkRun("full");
    expect(diet[0]).toBe(full[0]); // step 1 is identical
    expect(diet[3]!).toBeLessThan(full[3]! * 0.6); // by step 4 the diet sends well under 60% of the full transcript
    expect(diet.reduce((a, b) => a + b, 0)).toBeLessThan(full.reduce((a, b) => a + b, 0));
  });

  test("each decision logs the context it sent and what the full transcript would have sent", async () => {
    const big = (tag: string) => Array.from({ length: 300 }, (_, i) => `${tag}${i}`).join(" ");
    const strong = scripted("big", [big("p"), big("r")], strongPrice);
    const cheap = scripted("small", [big("b"), big("c")], cheapPrice);
    const r = await run(REQ("Plan, build, polish and review a page"), cfgOf(cheap, strong));
    const [d0, d1, d2, d3] = r.decisions;
    expect(d0!.ctxSentTokens).toBe(d0!.ctxIfFullTokens); // nothing to save on step 1
    expect(d1!.ctxIfFullTokens!).toBeGreaterThanOrEqual(d1!.ctxSentTokens! - 40); // step 2: no saving yet, just the diet's small headers
    expect(d3!.ctxIfFullTokens!).toBeGreaterThan(d3!.ctxSentTokens! + 200); // later steps: the diet saves real tokens
    expect(d2!.ctxSentTokens).toBeGreaterThan(0);
  });

  test("a single step sends the request untouched", async () => {
    const cheap = scripted("small", ["answer"], cheapPrice);
    const strong = scripted("big", ["x"], strongPrice);
    const req = REQ("Explain how a hash map works");
    const r = await run(req, cfgOf(cheap, strong));
    expect(cheap.calls[0]).toBe(req);
    expect(r.decisions).toHaveLength(1);
    expect(r.decisions[0]).toMatchObject({ action: "start", role: "cheap", kind: "general" });
  });

  test("a cheap step stays on the strong model when staying costs less (cached context), and says why", async () => {
    // Same output price, and the strong model re-reads its context at a cached rate: moving can't save money.
    const strong = scripted("big", ["PLAN", "LIST"], { inPerM: 0.12, outPerM: 0.5, cachedInPerM: 0.01 });
    const cheap = scripted("small", ["never used"], cheapPrice);
    const r = await run(REQ("Plan the API, then list the pros and cons"), cfgOf(cheap, strong));
    expect(r.decisions.map((d) => [d.model, d.action])).toEqual([["big", "start"], ["big", "stay"]]);
    expect(r.decisions[1]!.reason).toContain("no saving");
    expect(cheap.calls).toHaveLength(0);
  });

  test("the same short step does switch when moving to the cheap model is cheaper, context re-read included", async () => {
    const strong = scripted("big", ["PLAN"], strongPrice); // 4x
    const cheap = scripted("small", ["LIST"], cheapPrice);
    const r = await run(REQ("Plan the API, then list the pros and cons"), cfgOf(cheap, strong));
    expect(r.decisions[1]).toMatchObject({ model: "small", action: "switch" });
    expect(r.decisions[1]!.reason).toContain("cheaper:");
  });

  test("decision rows carry provider-reported tokens and the cost computed from them", async () => {
    const strong = scripted("big", ["one two three"], strongPrice);
    const cheap = scripted("small", ["a b"], cheapPrice);
    const r = await run(REQ("Research three things, then review them"), cfgOf(cheap, strong));
    const [d0, d1] = r.decisions;
    expect(d0!.outputTokens).toBe(2); // cheap wrote "a b"
    expect(d0!.costUSD).toBeCloseTo((d0!.inputTokens! * 0.1 + 2 * 0.5) / 1e6, 12);
    expect(d1!.outputTokens).toBe(3);
    expect(d1!.costUSD).toBeCloseTo((d1!.inputTokens! * 0.2 + 3 * 2) / 1e6, 12);
    expect(d1!.inputTokens!).toBeGreaterThan(d0!.inputTokens!); // the second step re-read the first step's output
    expect(d1!.rereadCostUSD).toBeCloseTo(((d0!.inputTokens! + d0!.outputTokens!) * 0.2) / 1e6, 12);
    expect(d0!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(d0!.costComplete && d1!.costComplete).toBe(true);
  });

  test("a step whose model dies mid-stream is finished by the strong model, inside the same answer", async () => {
    const cheap = scripted("small", ["alpha beta gamma delta epsilon"], cheapPrice, { failFirstAfter: 2 });
    const strong = scripted("big", ["PLAN", "zeta eta theta"], strongPrice);
    const r = await run(REQ("Plan it, then research the market"), cfgOf(cheap, strong, { switch: { minOutputTokens: 100, minOutputPriceRatio: 3 } }));
    const d = r.decisions[1]!;
    expect(d).toMatchObject({ model: "small", finalModel: "big", escalated: true });
    expect(r.failures[0]).toMatchObject({ kind: "connection" });
    expect(r.handedOff).toBe(true);
    expect(r.text.startsWith("PLAN\n\nalpha beta")).toBe(true);
  });

  test("planner failure falls back to one step; an empty plan does too", async () => {
    const cheap = scripted("small", ["fine"], cheapPrice);
    const strong = scripted("big", ["x"], strongPrice);
    const boom = await run(REQ("Plan, build and review a page"), cfgOf(cheap, strong, { planner: () => { throw new Error("planner broke"); } }));
    expect(boom.plan.planner).toBe("fallback");
    expect(boom.decisions).toHaveLength(1);
    expect(boom.text).toBe("fine");
    const empty = await run(REQ("Plan, build and review a page"), cfgOf(cheap, strong, { planner: () => ({ steps: [], planner: "rules" }) }));
    expect(empty.plan.planner).toBe("fallback");
  });

  test("an async planner is awaited, and needsPrior:false prunes earlier output from that step", async () => {
    const cheap = scripted("small", ["SECRET_ALPHA output words here", "second step output here"], cheapPrice);
    const strong = scripted("big", ["x"], strongPrice);
    const plan = {
      planner: "llm" as const,
      steps: [
        { title: "First part", kind: "general" as const, role: "cheap" as const, expectedOutTokens: 50, needsPrior: false },
        { title: "Second part", kind: "general" as const, role: "cheap" as const, expectedOutTokens: 50, needsPrior: false },
      ],
    };
    const r = await run(REQ("Do first part then second part"), cfgOf(cheap, strong, { planner: async () => plan, gate: { enabled: false } as any }));
    expect(r.plan.planner).toBe("llm");
    expect(cheap.calls).toHaveLength(2);
    expect(cheap.calls[1]!.messages.map((m) => m.content).join("\n")).not.toContain("SECRET_ALPHA");
    const keep = scripted("small", ["SECRET_ALPHA output words here", "second step output here"], cheapPrice);
    await run(REQ("Do first part then second part"), cfgOf(keep, strong, { planner: async () => ({ ...plan, steps: plan.steps.map((s) => ({ ...s, needsPrior: true })) }), gate: { enabled: false } as any }));
    expect(keep.calls[1]!.messages.map((m) => m.content).join("\n")).toContain("SECRET_ALPHA");
  });

  test("an async planner that rejects falls back to one step", async () => {
    const cheap = scripted("small", ["fine"], cheapPrice);
    const strong = scripted("big", ["x"], strongPrice);
    const r = await run(REQ("Plan, build and review a page"), cfgOf(cheap, strong, { planner: async () => { throw new Error("nope"); } }));
    expect(r.plan.planner).toBe("fallback");
  });

  test("a step that fails everywhere stops the run and reports the error with the text so far", async () => {
    const dead: Provider = { name: "dead", model: "dead", pricing: cheapPrice, async *stream() { throw new ProviderError("http", "boom", 500); } };
    const strong = scripted("big", ["PLAN"], strongPrice);
    const r = await run(REQ("Plan it, then research it, then review it"), cfgOf(dead, strong, { escalation: [] }));
    expect(r.decisions.length).toBe(2);
    expect(r.error).toContain("dead failed");
    expect(r.text.startsWith("PLAN")).toBe(true);
  });

  test("buildStepRequest keeps system messages and earlier turns", () => {
    const plan = planRules("Plan it, then build it");
    const req: ChatRequest = { messages: [{ role: "system", content: "SYS" }, { role: "user", content: "hi" }, { role: "assistant", content: "yo" }, { role: "user", content: "Plan it, then build it" }] };
    const out = buildStepRequest(req, plan, 1, [{ title: "Plan it", text: "DONE" }]).messages;
    expect(out.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(out[3]!.content).toContain("DONE");
    expect(out[0]!.content).toBe("SYS");
  });
});

describe("step mode over HTTP", () => {
  const post = (app: ReturnType<typeof createApp>, body: object, headers: Record<string, string> = {}) =>
    app.request("http://localhost:3000/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const sse = (raw: string) => raw.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)));
  const mk = () => {
    const strong = scripted("big", ["PLAN PLAN PLAN PLAN", "REVIEW REVIEW REVIEW"], strongPrice);
    const cheap = scripted("small", ["BUILD BUILD BUILD BUILD"], cheapPrice);
    const telemetry = new Telemetry();
    const app = createApp({ tiers: [cheap, strong], telemetry, log: () => {}, steps: { models: { cheap, strong }, gate: { enabled: false } } });
    return { app, telemetry, cheap, strong };
  };
  const body = { messages: [{ role: "user", content: "Plan, build and review a page" }] };

  test("without the header nothing changes: no steps, no decision rows", async () => {
    const { app, strong } = mk();
    const res = await post(app, { ...body, stream: false });
    expect(res.status).toBe(200);
    expect(((await (await app.request("/api/decisions")).json()) as any[]).length).toBe(0);
    expect(strong.calls.length).toBe(0); // the cascade started on the cheap tier
  });

  test("x-attic-mode: steps streams one answer, tags chunks with step and model, and ends with a routing summary", async () => {
    const { app } = mk();
    const raw = await (await post(app, { ...body, stream: true }, { "x-attic-mode": "steps", "x-attic-events": "1" })).text();
    const chunks = sse(raw);
    const text = chunks.map((c) => c.choices[0].delta.content ?? "").join("");
    expect(text).toBe("PLAN PLAN PLAN PLAN\n\nBUILD BUILD BUILD BUILD\n\nREVIEW REVIEW REVIEW");
    const tagged = chunks.filter((c) => c.attic?.model && c.choices[0].delta.content);
    expect(new Set(tagged.map((c) => c.attic.model))).toEqual(new Set(["big", "small"]));
    expect(tagged.some((c) => c.attic.step === 1)).toBe(true);
    const sum = chunks.find((c) => c.attic?.summary).attic.summary;
    expect(sum.planner).toBe("rules");
    expect(sum.steps.map((s: any) => [s.model, s.action])).toEqual([["big", "start"], ["small", "switch"], ["big", "switch"]]);
    expect(sum.costComplete).toBe(true);
    expect(sum.baselineModel).toBe("big");
    expect(chunks.filter((c) => c.attic?.event?.type === "step_start")).toHaveLength(3);
  });

  test("every step lands in the decision log, as JSON and as JSONL, and the request row has real cost", async () => {
    const { app } = mk();
    await post(app, { ...body, stream: false }, { "x-attic-mode": "steps" });
    const rows = (await (await app.request("/api/decisions")).json()) as any[];
    expect(rows).toHaveLength(3);
    const ordered = [...rows].sort((a, b) => a.step_idx - b.step_idx);
    expect(ordered.map((r) => [r.step_idx, r.kind, r.chosen_model, r.action])).toEqual([[0, "architecture", "big", "start"], [1, "boilerplate", "small", "switch"], [2, "review", "big", "switch"]]);
    for (const r of rows) {
      expect(r.reason.length).toBeGreaterThan(0);
      expect(r.in_tokens).toBeGreaterThan(0);
      expect(r.out_tokens).toBeGreaterThan(0);
      expect(r.cost_usd).toBeGreaterThan(0);
      expect(r.latency_ms).toBeGreaterThanOrEqual(0);
      expect(r.request_id).toMatch(/^chatcmpl-/);
    }
    const jl = await (await app.request("/api/decisions?format=jsonl")).text();
    expect(jl.trim().split("\n").map((l) => JSON.parse(l).step_idx).sort()).toEqual([0, 1, 2]);
    const reqs = (await (await app.request("/api/requests")).json()) as any[];
    expect(reqs).toHaveLength(1);
    expect(reqs[0].cost_complete).toBe(1);
    const stepSum = rows.reduce((n, r) => n + r.cost_usd, 0);
    expect(reqs[0].cost_usd).toBeCloseTo(stepSum, 12); // the request's cost is the sum of its steps
  });

  test("public demo mode ignores the header and exposes no decisions", async () => {
    const strong = scripted("big", ["x"], strongPrice);
    const cheap = scripted("small", ["y"], cheapPrice);
    const demo = { perIpPerWindow: 5, windowMs: 60_000, dailyCap: 100, maxConcurrent: 2, maxPromptChars: 500, maxMessages: 4, maxTokens: 100, trustProxy: true };
    const app = createApp({ tiers: [cheap, strong], log: () => {}, demo });
    await post(app, { ...body, stream: false }, { "x-attic-mode": "steps", "x-forwarded-for": "10.0.0.1" });
    expect(strong.calls.length).toBe(0); // cascade started cheap, no step planning
    expect(await (await app.request("/api/decisions")).json()).toEqual([]);
  });
});

describe("step models come from the user's tiers", () => {
  const GROQ = { ATTIC_TIERS: "groq:openai/gpt-oss-20b,groq:openai/gpt-oss-120b", ATTIC_ALLOW_REAL: "1", GROQ_API_KEY: "k" };

  test("cheap = cheapest tier, strong = last tier", () => {
    const { tiers } = providersFromEnv({ ATTIC_TIERS: "ollama:qwen3:8b,ollama:mid,groq:openai/gpt-oss-120b", ATTIC_ALLOW_REAL: "1", GROQ_API_KEY: "k" });
    const m = stepModels(tiers, {});
    expect([m.cheap.name, m.cheap.model]).toEqual(["ollama", "qwen3:8b"]);
    expect([m.strong.name, m.strong.model]).toEqual(["groq", "openai/gpt-oss-120b"]);
    expect(() => stepModels([tiers[0]!], {})).toThrow(/at least 2/);
  });

  test("a roles file can't override the selected models: its legacy roles block is ignored with a warning", () => {
    const boot = startupConfig(GROQ, { roles: { cheap: "mock:a", strong: "gemini:x" }, gate: { minSavingsPct: 20 } });
    expect(boot.steps.models.cheap.model).toBe("openai/gpt-oss-20b");
    expect(boot.steps.models.strong.model).toBe("openai/gpt-oss-120b");
    expect(boot.steps.models.strong.pricing).toEqual({ inPerM: 0.15, outPerM: 0.6 }); // the verified price book
    expect(boot.steps.gate.minSavingsPct).toBe(20); // the rest of the file still applies
    expect(boot.warnings.some((w) => w.includes('"roles" is ignored'))).toBe(true);
  });

  test("no roles file: defaults, no warnings", () => {
    const boot = startupConfig(GROQ);
    expect(boot.warnings).toEqual([]);
    expect(boot.steps.switch).toEqual(DEFAULT_SWITCH);
  });

  test("ATTIC_MOCK_ROLES gives the demo pair on a mock ladder only; with real models it is ignored and says so", () => {
    expect(startupConfig({ ATTIC_MOCK_ROLES: "1" }).steps.models.cheap.name).toBe("mock:cheap");
    const real = startupConfig({ ...GROQ, ATTIC_MOCK_ROLES: "1" });
    expect(real.steps.models.cheap.name).toBe("groq");
    expect(real.warnings.some((w) => w.includes("ATTIC_MOCK_ROLES=1 is ignored"))).toBe(true);
    expect(stepModels([new MockProvider("a"), new MockProvider("b")], {}).cheap.name).toBe("a");
  });

  test("bad settings fail with one clear message, before anything starts", () => {
    expect(() => startupConfig({ ATTIC_TIERS: "groq:a,groq:b", GROQ_API_KEY: "k" })).toThrow(/ATTIC_ALLOW_REAL=1/);
    expect(() => startupConfig({ ATTIC_TIERS: "groq:a,groq:b", ATTIC_ALLOW_REAL: "1" })).toThrow("groq needs GROQ_API_KEY");
    expect(() => startupConfig({ ATTIC_TIERS: "openai:gpt-4o,groq:b", ATTIC_ALLOW_REAL: "1", GROQ_API_KEY: "k" })).toThrow(/"openai" isn't supported/);
    expect(() => startupConfig(GROQ, { switch: { minOutputPriceRatio: 0.5 } })).toThrow(/switch/);
  });
});
