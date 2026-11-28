import { describe, expect, test } from "bun:test";
import { classify, expectedTokens, fallbackPlan, parsePlanJSON, planLLM, planRules } from "./src/planner.ts";
import type { Provider } from "./src/types.ts";
import { DEFAULT_SWITCH, defaultRoles, parseRoles } from "./src/roles.ts";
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
  test("the shipped roles.json is valid and uses Groq's two models", () => {
    const r = defaultRoles();
    expect(r.roles.cheap).toBe("groq:openai/gpt-oss-20b");
    expect(r.roles.strong).toBe("groq:openai/gpt-oss-120b");
    expect(r.switch).toEqual(DEFAULT_SWITCH);
  });
  test("OpenAI and xAI are refused with a clear message; unknown providers too", () => {
    expect(() => parseRoles({ roles: { cheap: "openai:gpt-x", strong: "groq:m" } })).toThrow(/openai models aren't supported/);
    expect(() => parseRoles({ roles: { cheap: "xai:grok", strong: "groq:m" } })).toThrow(/xai models aren't supported/);
    expect(() => parseRoles({ roles: { cheap: "nope:m", strong: "groq:m" } })).toThrow(/unknown provider/);
    expect(() => parseRoles({ roles: { cheap: "groq", strong: "groq:m" } })).toThrow(/provider:model/);
    expect(() => parseRoles({ roles: { cheap: "gemini:g", strong: "anthropic:a" }, switch: { minOutputPriceRatio: 0.5 } })).toThrow(/switch/);
  });
  test("cerebras, gemini and anthropic are accepted", () => {
    expect(parseRoles({ roles: { cheap: "cerebras:llama", strong: "anthropic:claude-sonnet-5-5" } }).roles.cheap).toBe("cerebras:llama");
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
  test("downgrade needs a long output...", () => {
    expect(run(step("cheap", "boilerplate", 2200), strong, { models: { cheap, strong: { ...strong, pricing: { inPerM: 0.2, outPerM: 0.6 } } } })).toMatchObject({ role: "cheap", action: "switch" });
  });
  test("...or a 3x cheaper output price...", () => {
    expect(run(step("cheap", "research", 700), strong)).toMatchObject({ role: "cheap", action: "switch" }); // 1.5 / 0.5 = 3x
  });
  test("...otherwise it stays on the strong model and says why", () => {
    const strong2 = { id: "g:120b", pricing: { inPerM: 0.2, outPerM: 1.0 } }; // only 2x
    const d = run(step("cheap", "research", 700), strong2, { models: { cheap, strong: strong2 } });
    expect(d).toMatchObject({ role: "strong", action: "stay" });
    expect(d.reason).toContain("short step");
  });
  test("unknown prices: only the length rule can trigger a downgrade; re-read cost is null", () => {
    const bare = { id: "x:1" };
    const d = decideSwitch({ step: step("cheap", "research", 700), prev: strong, models: { cheap: bare, strong }, contextTokens: 500, cfg: DEFAULT_SWITCH });
    expect(d.action).toBe("stay");
    expect(d.rereadCostUSD).toBeNull();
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
