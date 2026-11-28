import { describe, expect, test } from "bun:test";
import { createApp, rolesProviders } from "./src/index.ts";
import { defaultRoles } from "./src/roles.ts";
import { MOCK_PRICES } from "./src/pricing.ts";
import { MockProvider } from "./src/providers/mock.ts";

const PROMPT = "Design the architecture for a todo app, then write the boilerplate and docs for it, then review the core logic for bugs.";

async function run(env: Record<string, string>) {
  const rp = rolesProviders(defaultRoles(), env);
  if ("error" in rp) throw new Error(rp.error);
  const m = new MockProvider("mock");
  const app = createApp({ tiers: [m, m], steps: { models: rp.models }, log: () => {} } as never);
  const res = await app.request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-attic-mode": "steps", "x-attic-events": "1" },
    body: JSON.stringify({ model: "attic", stream: true, messages: [{ role: "user", content: PROMPT }] }),
  });
  const raw = await res.text();
  const events: any[] = [];
  let summary: any;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
    const j = JSON.parse(line.slice(6));
    if (j.attic?.event) events.push(j.attic.event);
    if (j.attic?.summary) summary = j.attic.summary;
  }
  return { raw, events, summary };
}

describe("ATTIC_MOCK_ROLES=1", () => {
  test("builds two distinct mock models with distinct illustrative prices", () => {
    const rp = rolesProviders(defaultRoles(), { ATTIC_MOCK_ROLES: "1" });
    if ("error" in rp) throw new Error(rp.error);
    expect(rp.models.cheap.name).toBe("mock:cheap");
    expect(rp.models.strong.name).toBe("mock:strong");
    expect(rp.models.cheap.pricing).toEqual(MOCK_PRICES.cheap);
    expect(rp.models.strong.pricing).toEqual(MOCK_PRICES.strong);
    expect(MOCK_PRICES.illustrative).toBe(true);
    expect(MOCK_PRICES.strong.outPerM / MOCK_PRICES.cheap.outPerM).toBeGreaterThanOrEqual(3);
  });

  test("a 3-part prompt is split, passes the gate, uses both models and saves money vs strongest-alone", async () => {
    const { raw, events, summary } = await run({ ATTIC_MOCK_ROLES: "1" });
    const gate = events.find((e) => e.type === "gate");
    expect(gate?.pass).toBe(true);
    const ends = events.filter((e) => e.type === "step_end");
    expect(ends.length).toBeGreaterThanOrEqual(2);
    expect(ends.length).toBeLessThanOrEqual(3);
    expect(new Set(ends.map((e) => e.model)).size).toBe(2);
    for (const e of ends) expect(e.costUSD).toBeGreaterThan(0);
    expect(summary).toBeDefined();
    expect(summary.baselineCostUSD).toBeGreaterThan(summary.costUSD);
    expect(raw.length).toBeGreaterThan(200);
  }, 30000);
});
