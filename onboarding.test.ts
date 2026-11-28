import { describe, expect, test } from "bun:test";
import { createApp, type Probe } from "./src/index.ts";
import { MockProvider } from "./src/providers/mock.ts";
import { ProviderError } from "./src/types.ts";

const SECRET = "gsk_TEST_SECRET_abc123";
const mk = (probe?: Probe, extra: object = {}) => {
  const logs: string[] = [];
  const m = new MockProvider("mock");
  const app = createApp({ tiers: [m, m], log: (s: string) => logs.push(s), probe, ...extra } as never);
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    app.request("http://127.0.0.1/api/test-connection", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { post, logs };
};

describe("POST /api/test-connection", () => {
  test("mock is always ok and never calls the probe", async () => {
    let called = false;
    const { post } = mk(async () => { called = true; });
    const r = await post({ provider: "mock" });
    expect(await r.json()).toEqual({ ok: true, ms: 0 });
    expect(called).toBe(false);
  });

  test("live success passes provider and key to the probe, key not echoed", async () => {
    let seen: unknown;
    const { post, logs } = mk(async (i) => { seen = i; });
    const r = await post({ provider: "groq", key: ` ${SECRET} ` });
    const text = await r.text();
    expect(JSON.parse(text).ok).toBe(true);
    expect(seen).toMatchObject({ provider: "groq", key: SECRET });
    expect(text).not.toContain(SECRET);
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  test("a failing probe returns a readable error with the key scrubbed", async () => {
    const { post, logs } = mk(async () => { throw new Error(`bad request for ${SECRET} at upstream`); });
    const text = await (await post({ provider: "gemini", key: SECRET })).text();
    const j = JSON.parse(text);
    expect(j.ok).toBe(false);
    expect(text).not.toContain(SECRET);
    expect(j.error).toContain("[key]");
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  test("401 maps to a plain sentence", async () => {
    const { post } = mk(async () => { throw new ProviderError("http", "nope", 401); });
    const j = (await (await post({ provider: "anthropic", key: SECRET })).json()) as { ok: boolean; error: string };
    expect(j.ok).toBe(false);
    expect(j.error).toMatch(/rejected this key/);
  });

  test("missing key, unknown provider, bad JSON", async () => {
    const { post } = mk(async () => {});
    expect(((await (await post({ provider: "groq" })).json()) as { ok: boolean }).ok).toBe(false);
    expect((await post({ provider: "nope", key: "x" })).status).toBe(400);
    const app = createApp({ tiers: [new MockProvider("mock"), new MockProvider("mock")], log: () => {} } as never);
    const bad = await app.request("http://127.0.0.1/api/test-connection", { method: "POST", body: "not json" });
    expect(bad.status).toBe(400);
  });

  test("loopback and Origin guards apply", async () => {
    const { post } = mk(async () => {});
    expect((await post({ provider: "mock" }, { origin: "https://evil.example" })).status).toBe(403);
    const app = createApp({ tiers: [new MockProvider("mock"), new MockProvider("mock")], log: () => {} } as never);
    const r = await app.request("http://example.com/api/test-connection", { method: "POST", body: "{}" });
    expect(r.status).toBe(403);
  });

  test("disabled in demo mode", async () => {
    const { post } = mk(async () => {}, { demo: { perIpPerWindow: 5, windowMs: 60_000, dailyCap: 10, maxConcurrent: 2, maxPromptChars: 1000 } });
    expect((await post({ provider: "groq", key: SECRET })).status).toBe(403);
  });
});
