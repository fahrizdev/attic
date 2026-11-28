import { describe, expect, test } from "bun:test";
// @ts-ignore CommonJS module shared with the Electron main process
import { defaultTiers, ollamaTiers } from "./app/tiers.cjs";

describe("onboarding default tiers", () => {
  test("groq key -> llama 8b cheap, 70b strong", () => {
    expect(defaultTiers("groq", [])).toEqual([
      { provider: "groq", model: "openai/gpt-oss-20b" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
    ]);
  });
  test("anthropic key -> two anthropic tiers, cheapest first", () => {
    const t = defaultTiers("anthropic", []);
    expect(t).toHaveLength(2);
    expect(t![0]?.provider).toBe("anthropic");
  });
  test("never overrides configured tiers", () => {
    expect(defaultTiers("groq", [{ provider: "groq", model: "x" }, { provider: "groq", model: "y" }])).toBeNull();
  });
  test("unknown provider -> null", () => {
    expect(defaultTiers("gemini", [])).toBeNull();
  });
  test("ollama: smallest by size is cheap, largest is strong; embedding models ignored", () => {
    const models = [
      { name: "llama3.1:70b", size: 40e9 },
      { name: "nomic-embed-text", size: 1e8 },
      { name: "qwen2.5:7b", size: 4e9 },
      { name: "gemma2:27b", size: 16e9 },
    ];
    expect(defaultTiers("ollama", [], models)).toEqual([
      { provider: "ollama", model: "qwen2.5:7b" },
      { provider: "ollama", model: "llama3.1:70b" },
    ]);
  });
  test("ollama: falls back to parameter count in the name when size is missing", () => {
    expect(ollamaTiers([{ name: "a:70b" }, { name: "b:3b" }, { name: "c:8b" }])).toEqual([
      { provider: "ollama", model: "b:3b" },
      { provider: "ollama", model: "a:70b" },
    ]);
  });
  test("ollama: fewer than two usable models -> null", () => {
    expect(defaultTiers("ollama", [], [{ name: "only:7b", size: 1 }])).toBeNull();
    expect(defaultTiers("ollama", [], [])).toBeNull();
  });
});
