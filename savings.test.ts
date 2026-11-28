import { describe, expect, test } from "bun:test";

// Load the real savingsOf/totalSavings from chat.html (no copy, so the test can't drift from the UI).
const html = await Bun.file(new URL("./src/chat.html", import.meta.url)).text();
const block = html.match(/\/\/ <savings>([\s\S]*?)\/\/ <\/savings>/)![1]!;
const usd = (n: number | null) => (n == null ? "" : n === 0 ? "$0" : n < 0.01 ? "$" + n.toFixed(5) : "$" + n.toFixed(3));
const short = (m: unknown) => String(m || "model").replace(/^[^/]+\//, "");
const trBlock = html.match(/\/\/ <trace>([\s\S]*?)\/\/ <\/trace>/)![1]!;
const { savingsOf, totalSavings, traceReduce, receiptOf } = new Function("usd", "short", block + trBlock + "; return { savingsOf, totalSavings, traceReduce, receiptOf };")(usd, short);

const routed = { gate: { pass: true }, costUSD: 0.002, costComplete: true, baselineCostUSD: 0.01, baselineModel: "groq/big" };

describe("savings counter", () => {
  test("routed answer: saving = baseline - cost, labeled estimated", () => {
    const v = savingsOf(routed);
    expect(v.kind).toBe("saved");
    expect(v.usd).toBeCloseTo(0.008);
    expect(v.pct).toBe(80);
    expect(v.text).toContain("estimated");
  });
  test("gate chose one model: $0 and the exact sentence when the price gap is the reason", () => {
    const v = savingsOf({ ...routed, gate: { pass: false, priceRatio: 2, predictedSavingsPct: null }, baselineCostUSD: 0.002 });
    expect(v.usd).toBe(0);
    expect(v.text).toBe("Ran on one model: price gap too small to save");
  });
  test("gate with no price never claims a saving", () => {
    const v = savingsOf({ gate: { pass: false, priceRatio: null, predictedSavingsPct: null } });
    expect(v.usd).toBe(0);
    expect(v.text).toContain("no listed price");
  });
  test("missing price, usage, or an incomplete cost gives no number", () => {
    expect(savingsOf({ gate: { pass: true }, costUSD: null, baselineCostUSD: 0.01 }).usd).toBeNull();
    expect(savingsOf({ gate: { pass: true }, costUSD: 0.01, costComplete: true, baselineCostUSD: null }).kind).toBe("unknown");
    expect(savingsOf({ ...routed, costComplete: false }).kind).toBe("unknown");
    expect(savingsOf(undefined)).toBeNull();
  });
  test("a routed answer that cost more shows it, not a fake saving", () => {
    const v = savingsOf({ ...routed, costUSD: 0.012 });
    expect(v.usd).toBeLessThan(0);
    expect(v.text).toContain("more than");
  });
  test("running total counts real figures and gate $0, skips unknowns", () => {
    const msgs = [
      { role: "user" },
      { role: "assistant", meta: routed },
      { role: "assistant", meta: { gate: { pass: false, priceRatio: 2, predictedSavingsPct: null } } },
      { role: "assistant", meta: { gate: { pass: true }, costUSD: null, baselineCostUSD: null } },
      { role: "assistant" },
    ];
    const t = totalSavings(msgs);
    expect(t.counted).toBe(2);
    expect(t.unknown).toBe(1);
    expect(t.usd).toBeCloseTo(0.008);
  });
});

const fold = (evs: any[]) => evs.reduce((t, e) => traceReduce(t, e), undefined as any);
const ev3 = [
  { type: "gate", pass: true, reason: "ok" },
  { type: "plan", steps: [{ title: "Design" }, { title: "Build" }, { title: "Review" }] },
];

describe("live trace reducer", () => {
  test("plan makes waiting rows; start/end move a row to running then done", () => {
    let t = fold(ev3);
    expect(t.rows.map((r: any) => r.state)).toEqual(["wait", "wait", "wait"]);
    t = traceReduce(t, { type: "step_start", step: 0, title: "Design", model: "mock:strong" });
    expect(t.rows[0].state).toBe("run");
    expect(t.rows[0].model).toBe("mock:strong");
    t = traceReduce(t, { type: "step_end", step: 0, model: "mock:strong", inputTokens: 10, outputTokens: 20, costUSD: 0.001, ms: 120 });
    expect(t.rows[0]).toMatchObject({ state: "done", inTok: 10, outTok: 20, costUSD: 0.001, ms: 120 });
    expect(t.rows[1].state).toBe("wait");
  });
  test("retry counts attempts and does not mutate earlier state", () => {
    const t0 = fold(ev3);
    const t1 = traceReduce(t0, { type: "step_retry", step: 1, attempt: 2 });
    expect(t1.rows[1]).toMatchObject({ state: "retry", retries: 1 });
    expect(t0.rows[1].retries).toBe(0);
  });
  test("gate off clears the plan rows; unknown events are ignored", () => {
    const t = fold([{ type: "plan", steps: [{ title: "A" }, { title: "B" }] }, { type: "gate", pass: false }]);
    expect(t.rows).toEqual([]);
    expect(traceReduce(t, { type: "finish" })).toBe(t);
  });
  test("unreported tokens and cost stay null, never 0", () => {
    let t = fold(ev3);
    t = traceReduce(t, { type: "step_end", step: 2, inputTokens: null, outputTokens: null, costUSD: null, ms: 5 });
    expect(t.rows[2].costUSD).toBeNull();
    expect(t.rows[2].outTok).toBeNull();
  });
});

describe("receipt", () => {
  const meta = {
    gate: { pass: true }, costUSD: 0.002, costComplete: true, baselineCostUSD: 0.01, baselineModel: "mock:strong", totalMs: 900,
    steps: [
      { step: 0, title: "Design", model: "mock:strong", outputTokens: 20, costUSD: 0.0005, latencyMs: 100 },
      { step: 1, title: "Build", model: "mock:cheap", outputTokens: 200, costUSD: 0.001, latencyMs: 600 },
    ],
  };
  test("math, per-step rows, estimate basis and mock label", () => {
    const t = fold([{ type: "step_end", step: 0, inputTokens: 7 }]);
    const r = receiptOf(meta, t);
    expect(r.savedUSD).toBeCloseTo(0.008);
    expect(r.savedPct).toBe(80);
    expect(r.totalMs).toBe(900);
    expect(r.steps).toHaveLength(2);
    expect(r.steps[0].inTok).toBe(7);
    expect(r.pricesIllustrative).toBe(true);
  });
  test("real models are not labeled illustrative", () => {
    const r = receiptOf({ ...meta, baselineModel: "claude-opus-5-5", steps: meta.steps.map((s) => ({ ...s, model: "claude-haiku-5-5" })) }, undefined);
    expect(r.pricesIllustrative).toBe(false);
  });
  test("cost above baseline shows a negative saving; unknown cost shows none", () => {
    expect(receiptOf({ ...meta, costUSD: 0.02 }, undefined).savedUSD).toBeLessThan(0);
    const u = receiptOf({ ...meta, costUSD: null }, undefined);
    expect(u.savedUSD).toBeNull();
    expect(u.costUSD).toBeNull();
  });
  test("single-model or gate-off runs produce no receipt", () => {
    expect(receiptOf({ ...meta, gate: { pass: false } }, undefined)).toBeNull();
    expect(receiptOf({ ...meta, steps: [meta.steps[0]] }, undefined)).toBeNull();
    expect(receiptOf(null, undefined)).toBeNull();
  });
});
