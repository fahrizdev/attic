import { describe, expect, test } from "bun:test";
import { classify, expectedTokens, fallbackPlan, parsePlanJSON, planLLM, planRules } from "./src/planner.ts";
import type { Provider } from "./src/types.ts";
import { DEFAULT_SWITCH, MIN_PRICE_RATIO, defaultRoles, parseRoles } from "./src/roles.ts";
import rolesJson from "./roles.json" with { type: "json" };
import { decideSwitch, type ModelRef } from "./src/switch.ts";

const kinds = (t: string) => planRules(t).steps.map((s) => `${s.kind}/${s.role}`);

describe("planner rules", () => {
  test("a verb list shares one object: plan, build and review", () => {
    const p = planRules("Plan, build and review a small landing page for a coffee shop");
    expect(p.planner).toBe("rules");
    expect(kinds("Plan, build and review a small landing page for a coffee shop")).toEqual(["architecture/strong", "boilerplate/cheap", "review/strong"]);
    expect(p.steps.every((s) => s.title.includes("landing page"))).toBe(true);
  });
  test("connectors and commas split clauses that each start with a verb", () => {
    expect(kinds("Research three competitors of a note-taking app, write a one-page summary, then review it for mistakes.")).toEqual(["research/cheap", "draft/cheap", "review/strong"]);
    expect(kinds("Research three competitors of a note-taking app, then write a one-page summary")).toEqual(["research/cheap", "draft/cheap"]);
  });
  test("numbered lists become steps, and core-logic work goes to the strong model", () => {
    expect(kinds("1. list the pros and cons\n2. design the API\n3. implement the auth flow\n4. review everything")).toEqual([
      "research/cheap", "architecture/strong", "core_logic/strong", "review/strong",
    ]);
  });
  test("one task with no sequence is one step; a plain question is general and cheap", () => {
    expect(kinds("Explain how a hash map works")).toEqual(["general/cheap"]);
    expect(kinds("Write a Python script that renames files by date")).toEqual(["boilerplate/cheap"]);
    expect(kinds("Write a short email to my landlord")).toEqual(["draft/cheap"]);
  });
  test("security-sensitive wording upgrades a build step to core logic", () => {
    expect(classify("implement password hashing and login")).toBe("core_logic");
    expect(classify("build a landing page")).toBe("boilerplate");
  });
  test("expected output size: priors, 'one-page' halves it, 'N words' wins", () => {
    expect(expectedTokens("boilerplate", "build a page")).toBe(2200);
    expect(expectedTokens("draft", "write a one-page summary")).toBe(450);
    expect(expectedTokens("draft", "write a 500 word post")).toBe(700);
    expect(expectedTokens("review", "x")).toBeGreaterThanOrEqual(120);
  });
  test("never more than six steps, and empty input still yields a step", () => {
    const many = Array.from({ length: 9 }, (_, i) => `${i + 1}. research item ${i}`).join("\n");
    expect(planRules(many).steps.length).toBe(6);
    expect(planRules("").steps.length).toBe(1);
    expect(fallbackPlan("anything").planner).toBe("fallback");
  });
});

describe("roles config", () => {
  test("the shipped roles.json is valid, picks no models, and uses the single 2x price-gap threshold", () => {
    const warnings: string[] = [];
    const r = parseRoles(rolesJson, (m) => warnings.push(m));
    expect(warnings).toEqual([]);
    expect("roles" in rolesJson).toBe(false);
    expect(r).toEqual(defaultRoles());
    expect(r.switch).toEqual(DEFAULT_SWITCH);
    expect(r.gate.minPriceRatio).toBe(MIN_PRICE_RATIO);
    expect(r.switch.minOutputPriceRatio).toBe(MIN_PRICE_RATIO);
    expect(MIN_PRICE_RATIO).toBe(2);
  });
  test("a legacy roles block is ignored with a warning: it can never override the user's selected models", () => {
    const warnings: string[] = [];
    const r = parseRoles({ roles: { cheap: "openai:gpt-x", strong: "gemini:g" } }, (m) => warnings.push(m));
    expect("roles" in r).toBe(false);
    expect(warnings[0]).toContain("selected tiers");
  });
  test("nonsense values are rejected", () => {
    expect(() => parseRoles({ switch: { minOutputPriceRatio: 0.5 } })).toThrow(/switch/);
    expect(() => parseRoles([])).toThrow();
  });
});

describe("decideSwitch", () => {
  const cheap: ModelRef = { id: "g:20b", pricing: { inPerM: 0.1, outPerM: 0.5 } };
  const strong: ModelRef = { id: "g:120b", pricing: { inPerM: 0.2, outPerM: 1.5 } }; // 3x on output
  const models = { cheap, strong };
  const step = (role: "cheap" | "strong", kind: any, expectedOutTokens: number) => ({ title: "t", kind, role, expectedOutTokens });
  const run = (s: ReturnType<typeof step>, prev: ModelRef | null, extra: Partial<Parameters<typeof decideSwitch>[0]> = {}) =>
    decideSwitch({ step: s, prev, models, contextTokens: 2000, cfg: DEFAULT_SWITCH, ...extra });

  test("first step starts on its role's model", () => {
    expect(run(step("strong", "architecture", 500), null)).toMatchObject({ role: "strong", action: "start", rereadCostUSD: null });
    expect(run(step("cheap", "research", 700), null)).toMatchObject({ role: "cheap", action: "start" });
  });
  test("same model: stay, no re-read cost", () => {
    expect(run(step("cheap", "research", 700), cheap)).toMatchObject({ action: "stay", rereadCostUSD: 0 });
  });
  test("strong steps always switch up, whatever the size", () => {
    const d = run(step("strong", "review", 100), cheap);
    expect(d).toMatchObject({ role: "strong", action: "switch" });
    expect(d.rereadCostUSD).toBeCloseTo((2000 * 0.2) / 1e6, 12);
  });
  test("downgrade is decided on cost: cheap input x context + cheap output vs staying", () => {
    const d = run(step("cheap", "research", 700), strong);
    expect(d).toMatchObject({ role: "cheap", action: "switch" });
    // move = 0.1*2000 + 0.5*700 = 550 ; stay = 0.2*2000 + 1.5*700 = 1450 (per 1e6)
    expect(d.reason).toContain("cheaper: ~$0.00055");
    expect(d.reason).toContain("staying on g:120b");
    expect(d.rereadCostUSD).toBeCloseTo((2000 * 0.1) / 1e6, 12);
  });
  test("Groq's real 2x pair switches down on cost, even for a short step", () => {
    const g20: ModelRef = { id: "groq:openai/gpt-oss-20b", pricing: { inPerM: 0.075, outPerM: 0.3 } };
    const g120: ModelRef = { id: "groq:openai/gpt-oss-120b", pricing: { inPerM: 0.15, outPerM: 0.6 } };
    const d = run(step("cheap", "research", 200), g120, { models: { cheap: g20, strong: g120 } });
    expect(d).toMatchObject({ role: "cheap", action: "switch" });
  });
  test("a cheap cached-input rate on the current model can make staying cheaper: then it stays and says why", () => {
    const cachedStrong: ModelRef = { id: "s", pricing: { inPerM: 0.2, outPerM: 0.55, cachedInPerM: 0.01 } };
    const d = run(step("cheap", "research", 100), cachedStrong, { models: { cheap, strong: cachedStrong }, contextTokens: 50_000 });
    // move = 0.1*50000 + 0.5*100 = 5050 ; stay = 0.01*50000 + 0.55*100 = 555
    expect(d).toMatchObject({ role: "strong", action: "stay" });
    expect(d.reason).toContain("no saving");
  });
  test("prices known but context unknown: the 2x rule decides, and exactly 2x (0.6 / 0.3) counts", () => {
    const s2: ModelRef = { id: "s2", pricing: { inPerM: 0.15, outPerM: 0.6 } };
    const c2: ModelRef = { id: "c2", pricing: { inPerM: 0.075, outPerM: 0.3 } };
    expect(run(step("cheap", "research", 100), s2, { models: { cheap: c2, strong: s2 }, contextTokens: null })).toMatchObject({ action: "switch" });
    const s19: ModelRef = { id: "s19", pricing: { inPerM: 0.15, outPerM: 0.57 } }; // 1.9x
    const d = run(step("cheap", "research", 100), s19, { models: { cheap: c2, strong: s19 }, contextTokens: null });
    expect(d).toMatchObject({ role: "strong", action: "stay" });
    expect(d.reason).toContain("only 1.9x");
  });
  test("a free local cheap model under a paid strong one: switching down is always cheaper", () => {
    const local: ModelRef = { id: "ollama:qwen", pricing: { inPerM: 0, outPerM: 0 } };
    expect(run(step("cheap", "research", 50), strong, { models: { cheap: local, strong } })).toMatchObject({ role: "cheap", action: "switch" });
    expect(run(step("cheap", "research", 50), strong, { models: { cheap: local, strong }, contextTokens: null }).reason).toContain("free vs paid");
  });
  test("unknown prices: only the length rule can trigger a downgrade; re-read cost is null", () => {
    const bare = { id: "x:1" };
    const d = decideSwitch({ step: step("cheap", "research", 700), prev: strong, models: { cheap: bare, strong }, contextTokens: 500, cfg: DEFAULT_SWITCH });
    expect(d.action).toBe("stay");
    expect(d.reason).toContain("short step");
    expect(d.rereadCostUSD).toBeNull();
    const long = decideSwitch({ step: step("cheap", "boilerplate", 2200), prev: strong, models: { cheap: bare, strong }, contextTokens: 500, cfg: DEFAULT_SWITCH });
    expect(long).toMatchObject({ role: "cheap", action: "switch" });
  });
});

const fake = (reply: string | (() => AsyncIterable<string>), extra: Partial<Provider> = {}): Provider & { calls: number } => {
  const p: any = {
    name: "fake",
    model: "fake",
    calls: 0,
    stream(_req: unknown, opts: { signal: AbortSignal }) {
      p.calls++;
      if (typeof reply !== "string") return reply();
      return (async function* () { yield reply; })();
    },
    ...extra,
  };
  return p;
};
const SPLIT = '{"mode":"split","steps":[{"title":"Research competitors","difficulty":"easy","needs_prior":false},{"title":"Design the schema","difficulty":"hard","needs_prior":true},{"title":"Write the docs","difficulty":"easy","needs_prior":false}]}';

describe("LLM planner: parsePlanJSON", () => {
  test("split: ordered steps, easy -> cheap, hard -> strong, needs_prior kept (first step never needs prior)", () => {
    const p = parsePlanJSON(SPLIT, "x")!;
    expect(p.planner).toBe("llm");
    expect(p.steps.map((s) => [s.title, s.role, s.needsPrior])).toEqual([
      ["Research competitors", "cheap", false],
      ["Design the schema", "strong", true],
      ["Write the docs", "cheap", false],
    ]);
  });
  test("direct: one step, role from difficulty", () => {
    const e = parsePlanJSON('{"mode":"direct","difficulty":"easy"}', "What is a mutex?")!;
    expect(e.steps).toHaveLength(1);
    expect(e.steps[0]).toMatchObject({ role: "cheap", title: "What is a mutex?" });
    expect(parsePlanJSON('{"mode":"direct","difficulty":"hard"}', "Prove it")!.steps[0]!.role).toBe("strong");
  });
  test("tolerates code fences and surrounding prose", () => {
    expect(parsePlanJSON("Sure!\n```json\n" + SPLIT + "\n```", "x")!.steps).toHaveLength(3);
  });
  test("caps at 6 steps", () => {
    const steps = Array.from({ length: 9 }, (_, i) => ({ title: "Step " + i, difficulty: "easy" }));
    expect(parsePlanJSON(JSON.stringify({ mode: "split", steps }), "x")!.steps).toHaveLength(6);
  });
  test.each([
    ["", "empty"],
    ["no json here", "prose"],
    ["{not json}", "malformed"],
    ['{"mode":"maybe"}', "unknown mode"],
    ['{"mode":"direct"}', "direct without difficulty"],
    ['{"mode":"split","steps":[]}', "no steps"],
    ['{"mode":"split","steps":[{"title":"Only one","difficulty":"easy"}]}', "single-step split"],
    ['{"mode":"split","steps":[{"title":"A","difficulty":"easy"},{"title":"B","difficulty":"medium"}]}', "bad difficulty"],
    ['{"mode":"split","steps":[{"title":"A","difficulty":"easy"},{"difficulty":"hard"}]}', "missing title"],
  ])("rejects %j (%s)", (raw) => {
    expect(parsePlanJSON(raw, "x")).toBeNull();
  });
});

describe("LLM planner: planLLM", () => {
  const text = "Research competitors, design the schema, then write the docs";
  test("uses the model's plan", async () => {
    const p = await planLLM(text, fake(SPLIT));
    expect(p.planner).toBe("llm");
    expect(p.steps).toHaveLength(3);
  });
  test("mock provider: no call, rules plan", async () => {
    const m = fake(SPLIT, { handlesSimulatedFailure: true });
    const p = await planLLM(text, m);
    expect(p.planner).toBe("rules");
    expect(m.calls).toBe(0);
  });
  test("bad JSON falls back to rules", async () => {
    expect((await planLLM(text, fake("I think you should split this."))).planner).toBe("rules");
  });
  test("provider error falls back to rules", async () => {
    const boom = fake(() => (async function* () { throw new Error("429"); })());
    expect((await planLLM(text, boom)).planner).toBe("rules");
  });
  test("timeout falls back to rules even if the provider ignores the abort signal", async () => {
    const hang = fake(() => (async function* () { await new Promise(() => {}); yield "x"; })());
    const t0 = performance.now();
    expect((await planLLM(text, hang, { timeoutMs: 40 })).planner).toBe("rules");
    expect(performance.now() - t0).toBeLessThan(1000);
  });
  test("empty text: rules, no call", async () => {
    const f = fake(SPLIT);
    expect((await planLLM("  ", f)).planner).toBe("rules");
    expect(f.calls).toBe(0);
  });
});
