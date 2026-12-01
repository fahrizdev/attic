// Default cheap/strong tiers for first-run setup. Pure: no Electron, no network. Used by main.cjs, covered by onboarding tests.
const DEFAULTS = { // groq is the only supported hosted provider (ollama tiers come from the local model list)
  groq: ["openai/gpt-oss-20b", "openai/gpt-oss-120b"],
};

// "7b", "70B", "8x7b", "270m" -> parameter count in billions; null when the name says nothing.
function paramSize(name) {
  const m = /(?:(\d+)x)?(\d+(?:\.\d+)?)\s*([bm])\b/i.exec(String(name).replace(/[:\-_]/g, " "));
  if (!m) return null;
  return (m[1] ? Number(m[1]) : 1) * Number(m[2]) * (m[3].toLowerCase() === "m" ? 0.001 : 1);
}

/** models: [{name, size?}] from Ollama /api/tags. Smallest -> cheap, largest -> strong (bytes on disk, else name-parsed size). Needs 2 distinct models. */
function ollamaTiers(models) {
  const list = (Array.isArray(models) ? models : [])
    .filter((m) => m && typeof m.name === "string" && m.name && !/embed/i.test(m.name))
    .map((m) => ({ name: m.name, size: Number.isFinite(m.size) && m.size > 0 ? m.size : (paramSize(m.name) ?? 0) * 1e9 }))
    .sort((a, b) => a.size - b.size || a.name.localeCompare(b.name));
  if (list.length < 2) return null;
  return [{ provider: "ollama", model: list[0].name }, { provider: "ollama", model: list[list.length - 1].name }];
}

/** Tiers to assign after `provider` was set up. Never overrides existing tiers; null = nothing to assign. */
function defaultTiers(provider, existing, ollamaModels) {
  if (Array.isArray(existing) && existing.length > 0) return null;
  if (provider === "ollama") return ollamaTiers(ollamaModels);
  const d = DEFAULTS[provider];
  return d ? [{ provider, model: d[0] }, { provider, model: d[1] }] : null;
}

module.exports = { defaultTiers, ollamaTiers, DEFAULTS };
