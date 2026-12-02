// Desktop config rules, kept pure (no Electron, network only through an injected fetch) so they are unit-tested
// (config.test.ts). main.cjs owns the side effects: reading/writing config.json, safeStorage, the proxy process.

/** Providers the app lets you pick. Must match SUPPORTED_PROVIDERS in src/index.ts. */
const PROVIDERS = ["groq", "ollama"];
/** Providers that need an API key, and the env var the proxy reads it from. */
const KEY_ENV = { groq: "GROQ_API_KEY" };
const OLLAMA_DEFAULT_HOST = "http://127.0.0.1:11434";
const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";

/** Mirror of normalizeOllamaHost in src/ollama.ts (parity-tested): the Ollama server root, no trailing slash or /v1. */
function normalizeOllamaHost(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return OLLAMA_DEFAULT_HOST;
  const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  if (!hadScheme) s = `http://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`OLLAMA_HOST "${raw}" is not a valid host (example: 127.0.0.1:11434)`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`OLLAMA_HOST "${raw}" must use http or https`);
  if (u.hostname === "0.0.0.0") u.hostname = "127.0.0.1";
  if (!hadScheme && !u.port) u.port = "11434";
  const p = u.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${u.protocol}//${u.host}${p}`;
}

/** The host the app should use: the one saved in setup, else the environment's, else the default. Throws if invalid. */
function effectiveOllamaHost(cfg, env) {
  return cfg && cfg.ollamaHost ? normalizeOllamaHost(cfg.ollamaHost) : ollamaHostFromEnv(env);
}

/** OLLAMA_HOST, else the deprecated OLLAMA_URL, else the default. Same precedence as the proxy. */
function ollamaHostFromEnv(env) {
  return normalizeOllamaHost(env.OLLAMA_HOST || env.OLLAMA_URL || "");
}

/**
 * Config as stored on disk -> config the app can use, plus notes on anything dropped. Tiers or keys for providers
 * this build doesn't support (e.g. from an older version) are removed; a lone surviving tier is dropped too, since
 * routing needs two.
 */
function sanitizeConfig(raw) {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const notes = [];
  const rawTiers = Array.isArray(c.tiers) ? c.tiers : [];
  let tiers = rawTiers
    .filter((t) => t && PROVIDERS.includes(t.provider) && typeof t.model === "string" && t.model.trim())
    .map((t) => ({ provider: t.provider, model: t.model.trim() }));
  const gone = rawTiers.filter((t) => !(t && PROVIDERS.includes(t.provider))).map((t) => String(t?.provider ?? "?"));
  if (gone.length) notes.push(`Removed tiers for unsupported providers: ${[...new Set(gone)].join(", ")}. This build supports Groq and Ollama.`);
  if (tiers.length === 1) {
    notes.push("Only one usable tier was left, so the app is in demo mode until you add two (cheapest first).");
    tiers = [];
  }
  const keys = {};
  const rawKeys = c.keys && typeof c.keys === "object" && !Array.isArray(c.keys) ? c.keys : {};
  for (const [prov, val] of Object.entries(rawKeys)) {
    if (KEY_ENV[prov] && typeof val === "string" && val) keys[prov] = val;
  }
  const cfg = { tiers, keys, onboarded: c.onboarded === true };
  // Optional Ollama server chosen during setup. Kept only if valid; otherwise the env/default host is used.
  if (typeof c.ollamaHost === "string" && c.ollamaHost.trim()) {
    try {
      cfg.ollamaHost = normalizeOllamaHost(c.ollamaHost);
    } catch {
      notes.push(`Ignored the saved Ollama host "${c.ollamaHost}" (not a valid host); using ${OLLAMA_DEFAULT_HOST} or OLLAMA_HOST.`);
    }
  }
  return { cfg, notes };
}

/** What a brand-new install looks like on disk. The dev-only "Reset onboarding" writes exactly this (no keys, no tiers, no Ollama host). */
function freshConfig() {
  return { tiers: [], keys: {}, onboarded: false };
}

/** Validates tiers from the settings form. Returns clean tiers or an error sentence. Nothing is saved here. */
function validateTiers(input) {
  const tiers = Array.isArray(input) ? input : [];
  for (const t of tiers) {
    if (!t || !PROVIDERS.includes(t.provider)) {
      return { error: `Provider "${String(t?.provider ?? "")}" isn't supported. Use Groq or Ollama.` };
    }
    if (typeof t.model !== "string" || !t.model.trim() || t.model.length > 200) return { error: "Each tier needs a model name." };
  }
  if (tiers.length === 1) return { error: "Add at least 2 tiers (cheapest first), or remove all to use demo mode." };
  return { tiers: tiers.map((t) => ({ provider: t.provider, model: t.model.trim() })) };
}

/** Providers used by these tiers that need a key but don't have one saved. */
function missingKeys(tiers, keys) {
  return [...new Set(tiers.filter((t) => KEY_ENV[t.provider] && !keys[t.provider]).map((t) => t.provider))];
}

/**
 * Environment for the proxy process. Never throws: a config that can't run (bad tiers, a key that won't decrypt,
 * a bad OLLAMA_HOST) falls back to keyless mock mode, and `problems` says why so the app can tell the user.
 * opts: { baseEnv, decrypt(b64) -> string|null, port, dbPath, safe } — safe=true forces mock mode (used after
 * the proxy failed to start with the saved settings).
 */
function buildEnv(cfg, opts) {
  const env = { ...opts.baseEnv, PORT: String(opts.port), ATTIC_HOST: "127.0.0.1", ATTIC_DB: opts.dbPath };
  const problems = [];
  const mockMode = () => {
    delete env.ATTIC_TIERS;
    env.ATTIC_PRIMARY = "mock";
    env.ATTIC_FALLBACK = "mock";
    delete env.ATTIC_ALLOW_REAL;
    return { env, problems, mode: "mock" };
  };
  if (cfg.ollamaHost) env.OLLAMA_HOST = cfg.ollamaHost; // saved in setup: wins over the inherited environment
  if (env.OLLAMA_HOST || env.OLLAMA_URL) {
    try {
      env.OLLAMA_HOST = ollamaHostFromEnv(env);
      delete env.OLLAMA_URL;
    } catch (e) {
      problems.push(`${e.message}; using ${OLLAMA_DEFAULT_HOST}`);
      env.OLLAMA_HOST = OLLAMA_DEFAULT_HOST;
      delete env.OLLAMA_URL;
    }
  }
  if (opts.safe) return mockMode();
  const v = validateTiers(cfg.tiers);
  if (v.error) {
    problems.push(v.error);
    return mockMode();
  }
  if (v.tiers.length === 0) return { env, problems, mode: "default" }; // no saved tiers: demo mode (or the dev's own env)
  for (const prov of new Set(v.tiers.map((t) => t.provider))) {
    if (!KEY_ENV[prov]) continue;
    const key = cfg.keys[prov] ? opts.decrypt(cfg.keys[prov]) : null;
    if (!key) {
      problems.push(cfg.keys[prov] ? `The saved ${prov} key couldn't be decrypted; save it again in Settings.` : `Missing API key for ${prov}.`);
      return mockMode();
    }
    env[KEY_ENV[prov]] = key;
  }
  env.ATTIC_TIERS = v.tiers.map((t) => `${t.provider}:${t.model}`).join(",");
  if (v.tiers.some((t) => t.provider === "groq")) env.ATTIC_ALLOW_REAL = "1";
  else delete env.ATTIC_ALLOW_REAL;
  return { env, problems, mode: "tiers" };
}

/** True if Ollama's /api/tags list has this model ("llama3" matches "llama3:latest"). */
function ollamaHas(names, model) {
  return names.includes(model) || (!model.includes(":") && names.includes(`${model}:latest`));
}

/**
 * Confirms every tier's model really exists before settings are saved, so setup can't report a false success.
 * Ollama: the model must be installed (GET /api/tags). Groq: the key must be accepted and the model listed
 * (GET /openai/v1/models). opts: { fetch, ollamaHost, groqKey, timeoutMs }. Returns { ok: true } or { ok: false, error }.
 */
async function checkModels(tiers, opts) {
  const f = opts.fetch;
  const timeout = () => AbortSignal.timeout(opts.timeoutMs ?? 6000);
  const ollama = tiers.filter((t) => t.provider === "ollama").map((t) => t.model);
  const groq = tiers.filter((t) => t.provider === "groq").map((t) => t.model);
  if (ollama.length) {
    let names;
    try {
      const r = await f(`${opts.ollamaHost}/api/tags`, { signal: timeout() });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      names = ((await r.json()).models ?? []).map((m) => m && m.name).filter((n) => typeof n === "string");
    } catch {
      return { ok: false, error: `Couldn't reach Ollama at ${opts.ollamaHost}. Is it running?` };
    }
    const absent = [...new Set(ollama.filter((m) => !ollamaHas(names, m)))];
    if (absent.length) return { ok: false, error: `Not installed in Ollama: ${absent.join(", ")}. Run: ollama pull ${absent[0]}` };
  }
  if (groq.length) {
    if (!opts.groqKey) return { ok: false, error: "Missing API key for groq." };
    let r;
    try {
      r = await f(GROQ_MODELS_URL, { headers: { authorization: `Bearer ${opts.groqKey}` }, signal: timeout() });
    } catch {
      return { ok: false, error: "Couldn't reach Groq to check the models. Check your connection and try again." };
    }
    if (r.status === 401 || r.status === 403) return { ok: false, error: "Groq rejected this key. Check it and paste it again." };
    if (!r.ok) return { ok: false, error: `Groq answered HTTP ${r.status} while checking the models. Try again.` };
    let ids;
    try {
      ids = ((await r.json()).data ?? []).map((m) => m && m.id).filter((n) => typeof n === "string");
    } catch {
      return { ok: false, error: "Groq sent an unexpected model list. Try again." };
    }
    const absent = [...new Set(groq.filter((m) => !ids.includes(m)))];
    if (absent.length) return { ok: false, error: `Groq doesn't offer: ${absent.join(", ")}.` };
  }
  return { ok: true };
}

/**
 * Saves new settings so a bad one can never stick: write, restart the proxy, and if it doesn't come up healthy,
 * put the previous settings back and restart again. { prev, next, write(cfg), restart() } -> { ok, error? }.
 */
async function commitSettings({ prev, next, write, restart }) {
  write(next);
  try {
    await restart();
    return { ok: true };
  } catch (err) {
    const why = String((err && err.message) || err);
    write(prev);
    try {
      await restart();
    } catch (err2) {
      return { ok: false, error: `${why}\nThe previous settings were restored, but the proxy still didn't start: ${String((err2 && err2.message) || err2)}` };
    }
    return { ok: false, error: `${why}\nNothing was changed: your previous settings are still in use.` };
  }
}

module.exports = {
  PROVIDERS,
  KEY_ENV,
  OLLAMA_DEFAULT_HOST,
  GROQ_MODELS_URL,
  normalizeOllamaHost,
  ollamaHostFromEnv,
  effectiveOllamaHost,
  sanitizeConfig,
  freshConfig,
  validateTiers,
  missingKeys,
  buildEnv,
  checkModels,
  commitSettings,
};
