import { describe, expect, test } from "bun:test";
import { normalizeOllamaHost as normalizeTs } from "./src/ollama.ts";
const cfgMod = require("./app/config.cjs");
const { sanitizeConfig, freshConfig, validateTiers, missingKeys, buildEnv, checkModels, commitSettings, normalizeOllamaHost, ollamaHostFromEnv, GROQ_MODELS_URL } = cfgMod;

const OPTS = { baseEnv: {}, decrypt: (b: string) => (b === "enc-good" ? "gsk_live" : null), port: 3999, dbPath: "/tmp/a.db", safe: false };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("desktop config: only Groq and Ollama", () => {
  test("old configs lose unsupported providers, with a note", () => {
    const { cfg, notes } = sanitizeConfig({
      tiers: [{ provider: "openai", model: "gpt-4o-mini" }, { provider: "groq", model: "openai/gpt-oss-20b" }, { provider: "ollama", model: "llama3" }],
      keys: { groq: "enc-good", openai: "enc-x", gemini: "enc-y" },
      onboarded: true,
    });
    expect(cfg.tiers).toEqual([{ provider: "groq", model: "openai/gpt-oss-20b" }, { provider: "ollama", model: "llama3" }]);
    expect(cfg.keys).toEqual({ groq: "enc-good" });
    expect(cfg.onboarded).toBe(true);
    expect(notes.join(" ")).toContain("openai");
  });

  test("a lone surviving tier is dropped (routing needs two)", () => {
    const { cfg, notes } = sanitizeConfig({ tiers: [{ provider: "gemini", model: "g" }, { provider: "groq", model: "x" }] });
    expect(cfg.tiers).toEqual([]);
    expect(notes.some((n: string) => n.includes("demo mode"))).toBe(true);
  });

  test("garbage on disk becomes an empty config", () => {
    for (const raw of [null, 7, "x", [], { tiers: "no", keys: [] }]) {
      expect(sanitizeConfig(raw).cfg).toEqual({ tiers: [], keys: {}, onboarded: false });
    }
  });

  test("validateTiers rejects unsupported providers, blank models and a single tier", () => {
    expect(validateTiers([{ provider: "openai", model: "gpt-4o" }, { provider: "groq", model: "x" }]).error).toContain("isn't supported");
    expect(validateTiers([{ provider: "gemini", model: "g" }]).error).toContain("isn't supported");
    expect(validateTiers([{ provider: "groq", model: " " }, { provider: "groq", model: "y" }]).error).toContain("model name");
    expect(validateTiers([{ provider: "groq", model: "x" }]).error).toContain("at least 2");
    expect(validateTiers([])).toEqual({ tiers: [] });
    expect(validateTiers([{ provider: "ollama", model: " a:1 " }, { provider: "groq", model: "b" }])).toEqual({
      tiers: [{ provider: "ollama", model: "a:1" }, { provider: "groq", model: "b" }],
    });
  });

  test("missingKeys: groq needs a key, ollama never does", () => {
    const tiers = [{ provider: "ollama", model: "a" }, { provider: "groq", model: "b" }];
    expect(missingKeys(tiers, {})).toEqual(["groq"]);
    expect(missingKeys(tiers, { groq: "enc" })).toEqual([]);
  });
});

describe("buildEnv: a bad config can't stop the proxy from starting", () => {
  const groqCfg = { tiers: [{ provider: "groq", model: "openai/gpt-oss-20b" }, { provider: "groq", model: "openai/gpt-oss-120b" }], keys: { groq: "enc-good" } };

  test("valid groq tiers: tiers, key and ALLOW_REAL are set", () => {
    const r = buildEnv(groqCfg, OPTS);
    expect(r.mode).toBe("tiers");
    expect(r.env.ATTIC_TIERS).toBe("groq:openai/gpt-oss-20b,groq:openai/gpt-oss-120b");
    expect(r.env.GROQ_API_KEY).toBe("gsk_live");
    expect(r.env.ATTIC_ALLOW_REAL).toBe("1");
    expect(r.problems).toEqual([]);
  });

  test("all-ollama tiers don't enable hosted providers (even if the shell did)", () => {
    const r = buildEnv({ tiers: [{ provider: "ollama", model: "a" }, { provider: "ollama", model: "b" }], keys: {} }, { ...OPTS, baseEnv: { ATTIC_ALLOW_REAL: "1" } });
    expect(r.mode).toBe("tiers");
    expect(r.env.ATTIC_ALLOW_REAL).toBeUndefined();
  });

  test("a key that won't decrypt falls back to mock mode and says why", () => {
    const r = buildEnv({ ...groqCfg, keys: { groq: "enc-bad" } }, { ...OPTS, baseEnv: { ATTIC_TIERS: "groq:x,groq:y", ATTIC_ALLOW_REAL: "1" } });
    expect(r.mode).toBe("mock");
    expect(r.env.ATTIC_TIERS).toBeUndefined();
    expect(r.env.ATTIC_ALLOW_REAL).toBeUndefined();
    expect(r.env.ATTIC_PRIMARY).toBe("mock");
    expect(r.problems[0]).toContain("couldn't be decrypted");
  });

  test("invalid tiers and safe mode both fall back to mock", () => {
    expect(buildEnv({ tiers: [{ provider: "openai", model: "x" }, { provider: "groq", model: "y" }], keys: {} }, OPTS).mode).toBe("mock");
    expect(buildEnv(groqCfg, { ...OPTS, safe: true }).mode).toBe("mock");
  });

  test("no saved tiers keeps the default (demo) env", () => {
    expect(buildEnv({ tiers: [], keys: {} }, OPTS).mode).toBe("default");
  });

  test("OLLAMA_URL is translated to a normalized OLLAMA_HOST; a bad host is reported, not fatal", () => {
    const a = buildEnv({ tiers: [], keys: {} }, { ...OPTS, baseEnv: { OLLAMA_URL: "http://localhost:11434/v1/" } });
    expect(a.env.OLLAMA_HOST).toBe("http://localhost:11434");
    expect(a.env.OLLAMA_URL).toBeUndefined();
    const b = buildEnv({ tiers: [], keys: {} }, { ...OPTS, baseEnv: { OLLAMA_HOST: "ftp://box" } });
    expect(b.env.OLLAMA_HOST).toBe("http://127.0.0.1:11434");
    expect(b.problems[0]).toContain("http or https");
  });
});

describe("checkModels: setup never reports a false success", () => {
  const ollamaTags = (names: string[]) => async (url: string) => {
    expect(url).toBe("http://h:1/api/tags");
    return json({ models: names.map((name) => ({ name })) });
  };
  const ol = (m: string) => ({ provider: "ollama", model: m });
  const gq = (m: string) => ({ provider: "groq", model: m });

  test("installed Ollama models pass; llama3 matches llama3:latest", async () => {
    expect(await checkModels([ol("llama3"), ol("qwen:7b")], { fetch: ollamaTags(["llama3:latest", "qwen:7b"]), ollamaHost: "http://h:1" })).toEqual({ ok: true });
  });

  test("a missing Ollama model fails with the pull command", async () => {
    const r = await checkModels([ol("llama3"), ol("big:70b")], { fetch: ollamaTags(["llama3:latest"]), ollamaHost: "http://h:1" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("ollama pull big:70b");
  });

  test("Ollama not running fails and names the host", async () => {
    const r = await checkModels([ol("a"), ol("b")], { fetch: async () => { throw new Error("ECONNREFUSED"); }, ollamaHost: "http://h:1" });
    expect(r.error).toBe("Couldn't reach Ollama at http://h:1. Is it running?");
  });

  test("Groq: rejected key, unknown model, missing key, and success", async () => {
    const groq = (status: number, ids: string[] = []) => async (url: string, init: { headers: Record<string, string> }) => {
      expect(url).toBe(GROQ_MODELS_URL);
      expect(init.headers.authorization).toBe("Bearer gsk_k");
      return json({ data: ids.map((id) => ({ id })) }, status);
    };
    const tiers = [gq("openai/gpt-oss-20b"), gq("openai/gpt-oss-120b")];
    expect((await checkModels(tiers, { fetch: groq(401), groqKey: "gsk_k" })).error).toContain("rejected this key");
    expect((await checkModels(tiers, { fetch: groq(200, ["openai/gpt-oss-20b"]), groqKey: "gsk_k" })).error).toBe("Groq doesn't offer: openai/gpt-oss-120b.");
    expect((await checkModels(tiers, { fetch: groq(200), groqKey: null })).error).toContain("Missing API key");
    expect(await checkModels(tiers, { fetch: groq(200, ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]), groqKey: "gsk_k" })).toEqual({ ok: true });
  });
});

describe("commitSettings: invalid settings never persist", () => {
  test("success writes the new settings once", async () => {
    const writes: string[] = [];
    const r = await commitSettings({ prev: "old", next: "new", write: (c: string) => writes.push(c), restart: async () => {} });
    expect(r).toEqual({ ok: true });
    expect(writes).toEqual(["new"]);
  });

  test("a proxy that won't start rolls back to the previous settings", async () => {
    const writes: string[] = [];
    let n = 0;
    const r = await commitSettings({
      prev: "old",
      next: "new",
      write: (c: string) => writes.push(c),
      restart: async () => { if (n++ === 0) throw new Error("proxy exited: groq needs GROQ_API_KEY"); },
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("groq needs GROQ_API_KEY");
    expect(r.error).toContain("Nothing was changed");
    expect(writes).toEqual(["new", "old"]); // disk ends on the previous settings
  });

  test("if even the previous settings won't start, the error says so", async () => {
    const r = await commitSettings({ prev: "old", next: "new", write: () => {}, restart: async () => { throw new Error("boom"); } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("still didn't start");
  });
});

describe("OLLAMA_HOST normalization matches the proxy", () => {
  const cases = ["", "127.0.0.1", "localhost:11434", "0.0.0.0", "0.0.0.0:9999", "http://box:11434/", "http://box:11434/v1", "https://ollama.example/", "box.lan/v1/", " 10.0.0.2 "];
  for (const c of cases) {
    test(JSON.stringify(c), () => expect(normalizeOllamaHost(c)).toBe(normalizeTs(c)));
  }
  for (const bad of ["ftp://box", "http://"]) {
    test(`${bad} throws in both`, () => {
      expect(() => normalizeTs(bad)).toThrow();
      expect(() => normalizeOllamaHost(bad)).toThrow();
    });
  }
  test("OLLAMA_HOST wins over OLLAMA_URL", () => {
    expect(ollamaHostFromEnv({ OLLAMA_HOST: "a:1", OLLAMA_URL: "http://b:2" })).toBe("http://a:1");
    expect(ollamaHostFromEnv({ OLLAMA_URL: "http://b:2/v1" })).toBe("http://b:2");
    expect(ollamaHostFromEnv({})).toBe("http://127.0.0.1:11434");
  });
});

describe("Ollama host chosen in guided setup", () => {
  const { effectiveOllamaHost } = cfgMod;
  test("a valid saved host is kept (normalized); an invalid one is dropped with a note", () => {
    expect(sanitizeConfig({ ollamaHost: "192.168.1.20" }).cfg.ollamaHost).toBe("http://192.168.1.20:11434");
    const bad = sanitizeConfig({ ollamaHost: "ftp://nope" });
    expect(bad.cfg.ollamaHost).toBeUndefined();
    expect(bad.notes.join(" ")).toContain("Ignored the saved Ollama host");
    expect(sanitizeConfig({ ollamaHost: "  " }).cfg.ollamaHost).toBeUndefined();
  });
  test("the saved host wins over the inherited OLLAMA_HOST in the proxy env", () => {
    const cfg = { tiers: [{ provider: "ollama", model: "a" }, { provider: "ollama", model: "b" }], keys: {}, ollamaHost: "http://10.0.0.2:11434" };
    const r = buildEnv(cfg, { ...OPTS, baseEnv: { OLLAMA_HOST: "127.0.0.1:9999", OLLAMA_URL: "http://x:1" } });
    expect(r.env.OLLAMA_HOST).toBe("http://10.0.0.2:11434");
    expect(r.env.OLLAMA_URL).toBeUndefined();
  });
  test("effectiveOllamaHost: saved, else env, else default", () => {
    expect(effectiveOllamaHost({ ollamaHost: "10.0.0.2" }, { OLLAMA_HOST: "a:1" })).toBe("http://10.0.0.2:11434");
    expect(effectiveOllamaHost({}, { OLLAMA_HOST: "a:1" })).toBe("http://a:1");
    expect(effectiveOllamaHost(null, {})).toBe("http://127.0.0.1:11434");
  });
});

describe("dev reset: back to a first launch", () => {
  test("freshConfig is exactly what a new install reads: nothing saved, not onboarded", () => {
    expect(freshConfig()).toEqual({ tiers: [], keys: {}, onboarded: false });
    expect(sanitizeConfig(freshConfig()).cfg).toEqual(freshConfig());
    expect(freshConfig()).not.toBe(freshConfig()); // a new object each time, so callers can't share state
  });
  test("a fresh config starts keyless demo mode with no problems reported", () => {
    const r = buildEnv(freshConfig(), OPTS);
    expect(r.mode).toBe("default");
    expect(r.problems).toEqual([]);
    expect(r.env.GROQ_API_KEY).toBeUndefined();
  });
  test("the reset menu exists only for dev builds, and nothing in the page can call it", async () => {
    const main = await Bun.file(new URL("./app/main.cjs", import.meta.url)).text();
    const preload = await Bun.file(new URL("./app/preload.cjs", import.meta.url)).text();
    expect(main).toContain('const DEV_TOOLS = !app.isPackaged || process.env.ATTIC_DEV === "1"');
    expect(main).toContain("...(DEV_TOOLS ? [{ label: \"Developer\"");
    expect(main).not.toContain('ipcMain.handle("attic:reset');
    expect(preload.toLowerCase()).not.toContain("reset");
  });
});
