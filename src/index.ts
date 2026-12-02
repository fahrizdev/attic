// Embedded into the compiled binary (`bun build --compile`); a plain path string when run from source.
import chatPath from "./chat.html" with { type: "file" };
import dashboardPath from "./dashboard.html" with { type: "file" };
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { DemoGuard, demoOptionsFromEnv, type DemoOptions } from "./demo.ts";
import { MockProvider } from "./providers/mock.ts";
import { OpenAICompatProvider } from "./providers/openaiCompat.ts";
import { DEFAULT_CONTEXT, DEFAULT_GATE, DEFAULT_SWITCH, defaultRoles, parseRoles, type ContextConfig, type GateConfig, type Role, type RolesConfig, type SwitchConfig } from "./roles.ts";
import { ollamaHostFromEnv } from "./ollama.ts";
import { route, tiersOf, type RouterConfig } from "./router.ts";
import { planLLM } from "./planner.ts";
import { runSetupCheck, type SetupCheckBody } from "./setup.ts";
import { routeSteps, type StepConfig, type StepsResult } from "./stepRouter.ts";
import { DEFAULT_FIRST_TOKEN_MS, DEFAULT_STALL_MS } from "./streamMonitor.ts";
import { MOCK_PRICES, baselineCostUSD, priceTable, runCost } from "./pricing.ts";
import { Telemetry } from "./telemetry.ts";
import { INJECTED_FAILURES, type ChatMessage, type ChatRequest, type Pricing, type Provider, type RouteEvent } from "./types.ts";

export type AppConfig = Omit<RouterConfig, "stallMs" | "firstTokenMs"> &
  Partial<Pick<RouterConfig, "stallMs" | "firstTokenMs">>;

type Env = Record<string, string | undefined>;

/** Providers this build supports and tests. Anything else is rejected up front with a clear message. */
export const SUPPORTED_PROVIDERS = ["groq", "ollama"] as const;
/** Hosted (billed) providers: need ATTIC_ALLOW_REAL=1 plus a key. */
const PAID_CAPABLE = new Set(["groq"]);
const unsupported = (kind: string) =>
  `provider "${kind}" isn't supported in this build; use groq or ollama (or mock for keyless testing)`;

function buildProvider(kind: string, env: Env, modelOverride?: string, warn: (msg: string) => void = () => {}): Provider {
  const need = (...keys: string[]) => {
    const missing = keys.filter((k) => !env[k]);
    if (missing.length) {
      const hint = kind === "groq" ? ` (get a key at https://console.groq.com/keys and start with GROQ_API_KEY=gsk_..., or use an all-ollama ATTIC_TIERS)` : "";
      throw new Error(`${kind} needs ${missing.join(", ")}${hint}`);
    }
  };
  const modelFor = (envKey: string) => {
    const m = modelOverride ?? env[envKey];
    if (!m) throw new Error(`${kind} needs a model (${envKey} or "${kind}:<model>" in ATTIC_TIERS)`);
    return m;
  };
  switch (kind) {
    case "ollama":
      return new OpenAICompatProvider({
        name: "ollama",
        baseUrl: `${ollamaHostFromEnv(env, warn)}/v1`,
        model: modelFor("OLLAMA_MODEL"),
      });
    case "groq":
      need("GROQ_API_KEY");
      return new OpenAICompatProvider({
        name: "groq",
        baseUrl: "https://api.groq.com/openai/v1",
        model: modelFor("GROQ_MODEL"),
        apiKey: env.GROQ_API_KEY,
      });
    default:
      throw new Error(unsupported(kind));
  }
}

/** Listed price for the model. A local Ollama model with no listed price costs nothing per token. */
function withPricing(p: Provider, table: Record<string, Pricing>): Provider {
  if (p.model && table[p.model]) p.pricing = table[p.model];
  else if (p.name === "ollama") p.pricing = { inPerM: 0, outPerM: 0 };
  return p;
}

/**
 * Providers from env, cheapest tier first. Mock by default.
 *  - ATTIC_TIERS="groq:openai/gpt-oss-20b,groq:openai/gpt-oss-120b"  (any number of tiers, "kind:model")
 *  - or ATTIC_PRIMARY / ATTIC_FALLBACK = mock | ollama | groq
 * Ollama is local and needs no flag (server: OLLAMA_HOST); Groq needs ATTIC_ALLOW_REAL=1 plus GROQ_API_KEY.
 * Every tier is checked before anything is built, so a bad setting fails with one clear message.
 */
export function providersFromEnv(env: Env = process.env, warn: (msg: string) => void = (m) => console.warn(`warning: ${m}`)): {
  primary: Provider;
  fallback: Provider;
  tiers: Provider[];
} {
  const mockPrimary = new MockProvider("mock-primary", { firstTokenDelayMs: 40, tokenDelayMs: 15, jitterMs: 10 });
  const mockFallback = new MockProvider("mock-fallback", { firstTokenDelayMs: 60, tokenDelayMs: 20, jitterMs: 10 });
  const specs: { kind: string; model?: string }[] = env.ATTIC_TIERS
    ? env.ATTIC_TIERS.split(",")
        .map((t) => t.trim())
        .filter(Boolean)
        .map((t) => {
          const i = t.indexOf(":");
          return i < 0 ? { kind: t } : { kind: t.slice(0, i), model: t.slice(i + 1) };
        })
    : [{ kind: env.ATTIC_PRIMARY ?? "mock" }, { kind: env.ATTIC_FALLBACK ?? "mock" }];
  if (specs.length < 2) throw new Error("ATTIC_TIERS needs at least 2 tiers (cheapest first)");
  const bad = specs.find((s) => s.kind !== "mock" && !(SUPPORTED_PROVIDERS as readonly string[]).includes(s.kind));
  if (bad) throw new Error(unsupported(bad.kind));
  if (specs.some((s) => PAID_CAPABLE.has(s.kind)) && env.ATTIC_ALLOW_REAL !== "1") {
    throw new Error("Hosted providers requested but ATTIC_ALLOW_REAL=1 is not set. Refusing (they can cost money). Add ATTIC_ALLOW_REAL=1 to opt in, or use only ollama tiers.");
  }
  const table = priceTable(env);
  let warned = false; // one OLLAMA_URL warning per startup, not one per tier
  const warnOnce = (m: string) => {
    if (!warned) warn(m);
    warned = true;
  };
  const tiers = specs.map((s, i) =>
    s.kind === "mock" ? (i === 0 ? mockPrimary : mockFallback) : withPricing(buildProvider(s.kind, env, s.model, warnOnce), table),
  );
  return { primary: tiers[0]!, fallback: tiers[tiers.length - 1]!, tiers };
}

/**
 * The cheap and strong models for step mode: the ends of the user's own tier ladder (cheapest = cheap,
 * last = strong). Step mode never swaps in other models behind the user's back.
 * Exception: ATTIC_MOCK_ROLES=1 on an all-mock ladder gives the keyless demo pair (two mocks with illustrative
 * prices). On a ladder with any real model it is ignored, so real keys never meet fake prices.
 */
export function stepModels(tiers: Provider[], env: Env = process.env): Record<Role, Provider> {
  if (tiers.length < 2) throw new Error("step mode needs at least 2 tiers (cheapest first)");
  const mockLadder = tiers.every((t) => t instanceof MockProvider);
  if (mockLadder && env.ATTIC_MOCK_ROLES === "1") {
    return {
      cheap: new MockProvider("mock:cheap", { firstTokenDelayMs: 40, tokenDelayMs: 8, jitterMs: 6, pricing: MOCK_PRICES.cheap, stepStyle: "cheap" }),
      strong: new MockProvider("mock:strong", { firstTokenDelayMs: 90, tokenDelayMs: 14, jitterMs: 8, pricing: MOCK_PRICES.strong, stepStyle: "strong" }),
    };
  }
  return { cheap: tiers[0]!, strong: tiers[tiers.length - 1]! };
}

export interface StartupConfig {
  tiers: Provider[];
  steps: { models: Record<Role, Provider>; escalation: Role[]; switch: SwitchConfig; gate: GateConfig; context: ContextConfig };
  /** Non-fatal problems to print at startup. */
  warnings: string[];
}

/**
 * Everything the proxy needs at startup, from env plus the (optional) parsed roles file. Throws one clear error on
 * a bad setting. The roles file tunes switching, the gate and context only; models always come from the tiers.
 */
export function startupConfig(env: Env, rolesRaw?: unknown): StartupConfig {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  const roles: RolesConfig = rolesRaw === undefined ? defaultRoles() : parseRoles(rolesRaw, warn);
  const { tiers } = providersFromEnv(env, warn);
  if (env.ATTIC_MOCK_ROLES === "1" && !tiers.every((t) => t instanceof MockProvider)) {
    warn("ATTIC_MOCK_ROLES=1 is ignored: the tier ladder has real models, and real keys never get mock prices");
  }
  return {
    tiers,
    steps: { models: stepModels(tiers, env), escalation: roles.escalation, switch: roles.switch, gate: roles.gate, context: roles.context },
    warnings,
  };
}

function validate(body: unknown): ChatRequest | string {
  const b = body as Partial<ChatRequest> | null;
  if (!b || typeof b !== "object") return "body must be a JSON object";
  if (!Array.isArray(b.messages) || b.messages.length === 0) return "messages must be a non-empty array";
  for (const m of b.messages as ChatMessage[]) {
    if (!m || !["system", "user", "assistant"].includes(m.role) || typeof m.content !== "string") {
      return "each message needs role (system|user|assistant) and string content";
    }
  }
  if (b.simulateFailAfterTokens !== undefined && !(Number.isInteger(b.simulateFailAfterTokens) && b.simulateFailAfterTokens >= 0)) {
    return "simulateFailAfterTokens must be a non-negative integer";
  }
  if (b.response_format !== undefined && (typeof b.response_format !== "object" || b.response_format === null || typeof (b.response_format as any).type !== "string")) {
    return "response_format must be an object with a string type";
  }
  const sf = b.simulateFailure;
  if (sf !== undefined) {
    if (!sf || typeof sf !== "object" || !(INJECTED_FAILURES as readonly string[]).includes(sf.type)) {
      return `simulateFailure.type must be one of: ${INJECTED_FAILURES.join(", ")}`;
    }
    if (sf.afterTokens !== undefined && !(Number.isInteger(sf.afterTokens) && sf.afterTokens >= 0 && sf.afterTokens <= 500)) {
      return "simulateFailure.afterTokens must be an integer from 0 to 500";
    }
    const json = b.response_format?.type === "json_object" || b.response_format?.type === "json_schema";
    if (sf.type === "invalid_json" && !json) return "simulateFailure invalid_json needs response_format json_object or json_schema";
  }
  return b as ChatRequest;
}

/** Cheap model per keyed provider, used only for the 1-token connection check (Ollama needs no key). */
const TEST_MODELS: Record<string, string> = { groq: "openai/gpt-oss-20b" };
const TEST_KEY_ENV: Record<string, string> = { groq: "GROQ_API_KEY" };
const TEST_PROVIDERS = new Set(["mock", ...Object.keys(TEST_KEY_ENV)]);

export type ProbeInput = { provider: string; key: string; model?: string };
/** Sends one 1-token completion. Resolves on success, throws on failure. */
export type Probe = (input: ProbeInput, signal: AbortSignal) => Promise<void>;

const liveProbe: Probe = async ({ provider, key, model }, signal) => {
  const p = buildProvider(provider, { [TEST_KEY_ENV[provider]!]: key }, model ?? TEST_MODELS[provider]);
  const req: ChatRequest = { model: "attic", messages: [{ role: "user", content: "Reply with: ok" }], max_tokens: 1 } as ChatRequest;
  for await (const _ of p.stream(req, { signal })) break;
};

/** Plain-language failure, with the key scrubbed in case a provider echoes it. */
function describeProbeError(e: unknown, key: string): { error: string; code: ProbeFailure } {
  const status = (e as { status?: number }).status;
  let msg = e instanceof Error ? e.message : String(e);
  if (key) msg = msg.split(key).join("[key]");
  if (status === 401 || status === 403) return { error: "The provider rejected this key (unauthorized).", code: "rejected" };
  if (status === 429) return { error: "Key accepted but rate limited; try again in a moment.", code: "rate_limited" };
  if ((e as Error)?.name === "AbortError") return { error: "Timed out after 10 s.", code: "timeout" };
  if ((e as { kind?: string }).kind === "connection" && status === undefined) return { error: "Couldn't reach the provider. Check your internet connection.", code: "offline" };
  return { error: msg.slice(0, 200), code: "other" };
}
/** Why a connection check failed, so the setup screen can say what to do next without parsing sentences. */
export type ProbeFailure = "rejected" | "rate_limited" | "timeout" | "offline" | "other";

export type AppOptions = AppConfig & {
  /** Connection check used by POST /api/test-connection. Injectable so tests never touch the network. */
  probe?: Probe;
  /** Where requests are logged. Defaults to an in-memory DB. */
  telemetry?: Telemetry;
  /** Public "try it" mode: strangers may call this server, so cap everything. Off by default. */
  demo?: DemoOptions;
  /** Models for step mode (x-attic-mode: steps). Defaults to the ends of the tier ladder. */
  /** Guided setup (POST /api/setup-check): network and env are injectable so tests never touch the network. */
  setup?: { fetch?: (input: string, init?: RequestInit) => Promise<Response>; env?: Record<string, string | undefined> };
  steps?: { models: Record<Role, Provider>; escalation?: Role[]; switch?: SwitchConfig; gate?: Partial<GateConfig>; context?: Partial<ContextConfig>; planner?: StepConfig["planner"] };
};

export function createApp(config: AppOptions) {
  const { telemetry = new Telemetry(), demo: demoOpts, steps: stepsOpt, probe = liveProbe, setup: setupOpt, ...routerConfig } = config;
  const demo = demoOpts ? new DemoGuard(demoOpts) : undefined;
  const cfg: RouterConfig = {
    stallMs: DEFAULT_STALL_MS,
    firstTokenMs: DEFAULT_FIRST_TOKEN_MS,
    log: (m) => console.log(m),
    ...routerConfig,
  };
  const tiers = tiersOf(cfg);
  const stepModelsCfg = stepsOpt?.models ?? { cheap: tiers[0]!, strong: tiers[tiers.length - 1]! };
  const stepCfg = {
    models: stepModelsCfg,
    escalation: stepsOpt?.escalation ?? (["strong"] as Role[]),
    switch: stepsOpt?.switch ?? DEFAULT_SWITCH,
    gate: { ...DEFAULT_GATE, ...(stepsOpt?.gate ?? {}) },
    context: { ...DEFAULT_CONTEXT, ...(stepsOpt?.context ?? {}) },
    // LLM planning on the real cheap tier; callers that inject their own step models get the rules planner unless they pass one.
    planner: stepsOpt?.planner ?? (stepsOpt?.models ? undefined : (t: string, signal?: AbortSignal) => planLLM(t, stepModelsCfg.cheap, { signal })),
  };
  const stepModels = [stepCfg.models.cheap, stepCfg.models.strong];
  const app = new Hono();

  // The proxy holds the user's API keys, so only the local machine and our own pages may use it:
  //  - Host must be loopback (blocks DNS-rebinding), and
  //  - a browser Origin, if sent, must match Host (blocks other websites calling localhost).
  // Non-browser clients (SDKs, curl) send no Origin and are unaffected.
  const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    if (!demo && !LOOPBACK.has(url.hostname)) return c.json({ error: { message: "forbidden host", type: "forbidden" } }, 403);
    const origin = c.req.header("origin");
    if (origin) {
      let ok = false;
      try {
        ok = new URL(origin).host === url.host;
      } catch {}
      if (!ok) return c.json({ error: { message: "cross-origin requests are not allowed", type: "forbidden" } }, 403);
    }
    await next();
  });

  // bun-types types html imports as HTMLBundle; with {type:"file"} it is a path
  const chat = Bun.file(chatPath as unknown as string);
  const dashboard = Bun.file(dashboardPath as unknown as string);
  const html = (f: ReturnType<typeof Bun.file>) => new Response(f, { headers: { "content-type": "text/html; charset=utf-8" } });

  app.get("/", () => html(chat)); // the chat is the main window
  app.get("/inspector", () => html(dashboard)); // live timeline, failure injection, request log, settings
  // First-run "Test connection". The key arrives in the body, is used once, and is never stored, logged or echoed.
  app.post("/api/test-connection", async (c) => {
    if (demo) return c.json({ error: { message: "disabled in demo mode", type: "forbidden" } }, 403);
    const b = (await c.req.json().catch(() => null)) as { provider?: unknown; key?: unknown; model?: unknown } | null;
    const provider = typeof b?.provider === "string" ? b.provider : "";
    const key = typeof b?.key === "string" ? b.key.trim() : "";
    const model = typeof b?.model === "string" && b.model ? b.model : undefined;
    if (provider === "ollama") return c.json({ error: { message: "Ollama is local and needs no key; use Connect Ollama instead", type: "invalid_request_error" } }, 400);
    if (!TEST_PROVIDERS.has(provider)) {
      return c.json({ error: { message: provider ? unsupported(provider) : "provider is required", type: "invalid_request_error" } }, 400);
    }
    if (provider === "mock") return c.json({ ok: true, ms: 0 });
    if (!key) return c.json({ ok: false, ms: 0, error: "Paste a key first.", code: "empty" });
    const t0 = performance.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    try {
      await probe({ provider, key, model }, ac.signal);
      return c.json({ ok: true, ms: Math.round(performance.now() - t0) });
    } catch (e) {
      return c.json({ ok: false, ms: Math.round(performance.now() - t0), ...describeProbeError(e, key) });
    } finally {
      clearTimeout(timer);
    }
  });

  // Guided setup: is Ollama reachable with the model installed, does Groq accept the key and offer the model?
  // Off in the public demo (it would let strangers make this server fetch arbitrary hosts). Keys are never echoed.
  app.post("/api/setup-check", async (c) => {
    if (demo) return c.json({ error: { message: "disabled in demo mode", type: "forbidden" } }, 403);
    const b = (await c.req.json().catch(() => null)) as SetupCheckBody | null;
    if (!b || typeof b !== "object" || (!b.ollama && !b.groq)) {
      return c.json({ error: { message: 'send {"ollama": {...}} and/or {"groq": {...}}', type: "invalid_request_error" } }, 400);
    }
    const res = await runSetupCheck(b, { fetch: setupOpt?.fetch ?? ((u, i) => fetch(u, i)), env: setupOpt?.env ?? process.env });
    return c.json(res);
  });

  app.get("/health", (c) =>
    c.json({
      ok: true,
      primary: tiers[0]!.name,
      fallback: tiers[tiers.length - 1]!.name,
      tiers: tiers.map((t) => ({ provider: t.name, model: t.model ?? null, pricing: t.pricing ?? null })),
      roles: {
        cheap: { provider: stepCfg.models.cheap.name, model: stepCfg.models.cheap.model ?? null },
        strong: { provider: stepCfg.models.strong.name, model: stepCfg.models.strong.model ?? null },
      },
      demo: demo?.describe() ?? null,
    }),
  );
  const top = stepCfg.models.strong; // the baseline: the strongest model on the user's keys
  app.get("/api/stats", (c) =>
    c.json({
      ...telemetry.stats(),
      allTiersPriced: tiers.every((t) => !!t.pricing),
      // The baseline is never run, so it is always an estimate: the strongest model on these keys at its listed price.
      baseline: { model: top.model ?? top.name, pricing: top.pricing ?? null, estimated: true },
      demo: demo?.describe() ?? null,
      tiers: tiers.map((t) => ({ provider: t.name, model: t.model ?? null })),
    }),
  );
  app.get("/api/requests", (c) => {
    if (demo) return c.json([]); // a public visitor must never see other visitors' prompts
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 500);
    return c.json(telemetry.recent(limit).map((r) => ({ ...r, tiers: JSON.parse(r.tiers), events: r.events ? JSON.parse(r.events) : [], gate: r.gate_json ? JSON.parse(r.gate_json) : null })));
  });

  app.get("/api/decisions", (c) => {
    if (demo) return c.json([]);
    const rows = telemetry.decisions(Math.min(Number(c.req.query("limit") ?? 200) || 200, 5000));
    if (c.req.query("format") === "jsonl") {
      return new Response(rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), { headers: { "content-type": "application/x-ndjson" } });
    }
    return c.json(rows);
  });

  const log = (id: string, req: ChatRequest, result: Awaited<ReturnType<typeof route>>, topP: Provider, decisions?: StepsResult["decisions"], tierModels: Provider[] = tiers) => {
    const promptText = req.messages.map((m) => m.content).join(" ");
    try {
      telemetry.record({
        id,
        prompt: [...req.messages].reverse().find((m) => m.role === "user")?.content ?? promptText,
        promptChars: promptText.length,
        result,
        tierPricing: tierModels.map((t) => t.pricing),
        topPricing: topP.pricing,
        topModel: topP.model ?? topP.name,
        decisions,
        gate: (result as StepsResult).gate ?? undefined,
      });
    } catch (e) {
      console.error("telemetry error:", e);
    }
  };

  app.post("/v1/chat/completions", async (c) => {
    const body = await c.req.json().catch(() => null);
    const req = validate(body);
    if (typeof req === "string") {
      return c.json({ error: { message: req, type: "invalid_request_error" } }, 400);
    }
    const header = c.req.header("x-attic-simulate-fail-after");
    if (header !== undefined && req.simulateFailAfterTokens === undefined && /^\d+$/.test(header)) {
      req.simulateFailAfterTokens = Number(header);
    }

    if (demo) {
      const tooBig = demo.constrain(req);
      if (tooBig) return c.json({ error: { message: tooBig, type: "invalid_request_error" } }, 400);
    }

    // Demo controls (headers, so plain OpenAI clients are unaffected):
    //  x-attic-events: 1       stream the request's timeline events inside the SSE stream
    //  x-attic-pin-tier: top|N run on that one tier only, no failover, not logged (used for the "always the big model" comparison)
    const wantEvents = c.req.header("x-attic-events") === "1";
    const pinHeader = c.req.header("x-attic-pin-tier");
    let active = tiers;
    let rcfg = cfg;
    const pinned = pinHeader !== undefined;
    // x-attic-mode: steps = plan the request into steps and pick a model per step. Plain OpenAI clients never send it.
    // Off in public demo mode: a step request makes several model calls.
    const stepsMode = !demo && !pinned && c.req.header("x-attic-mode") === "steps";
    if (pinned) {
      const idx = pinHeader === "top" ? tiers.length - 1 : /^\d+$/.test(pinHeader) ? Number(pinHeader) : -1;
      if (idx < 0 || idx >= tiers.length) {
        return c.json({ error: { message: `x-attic-pin-tier must be "top" or a tier number from 0 to ${tiers.length - 1}`, type: "invalid_request_error" } }, 400);
      }
      if (req.simulateFailure || req.simulateFailAfterTokens !== undefined) {
        return c.json({ error: { message: "failure injection can't be combined with x-attic-pin-tier", type: "invalid_request_error" } }, 400);
      }
      active = [tiers[idx]!];
      rcfg = { ...cfg, tiers: active };
    }

    if (stepsMode) active = stepModels;

    let release = () => {};
    if (demo) {
      const ip = demo.clientIp(c.req.raw.headers, (c.env as any)?.requestIP?.(c.req.raw)?.address);
      const adm = demo.admit(ip);
      if (!adm.ok) return c.json({ error: { message: adm.message, type: "rate_limit_error" } }, 429, { "retry-after": String(adm.retryAfterSec) });
      release = adm.release;
    }

    const id = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const model = req.model ?? "attic";
    // `attic` is an extra field OpenAI clients ignore; the dashboard uses it to show which tier wrote what.
    const chunk = (delta: object, finish_reason: string | null = null, tier?: number, extra?: object, step?: number) =>
      JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason }],
        ...(tier !== undefined && { attic: { tier, model: active[tier]?.model ?? active[tier]?.name, ...(step !== undefined && { step }) } }),
        ...(extra && { attic: extra }),
      });

    // Per-request money. costUSD is real (provider-reported tokens x listed price); baselineCostUSD is an
    // ESTIMATE of the strongest model answering alone. Neither is ever derived from character counts.
    const topP = stepsMode ? top : tiers[tiers.length - 1]!;
    const summarize = (result: Awaited<ReturnType<typeof route>>) => {
      const rc = runCost(result.tierUsage, active.map((t) => t.pricing));
      const sr = stepsMode ? (result as StepsResult) : undefined;
      return {
        ...(sr && {
          planner: sr.plan.planner,
          gate: sr.gate,
          contextSavedTokens: sr.decisions.reduce((n, d) => (d.ctxSentTokens != null && d.ctxIfFullTokens != null ? n + (d.ctxIfFullTokens - d.ctxSentTokens) : n), 0),
          steps: sr.decisions.map((d) => ({ step: d.step, of: d.of, title: d.title, kind: d.kind, role: d.role, model: d.finalModel ?? d.model, chosen: d.model, action: d.action, reason: d.reason, outputTokens: d.outputTokens, costUSD: d.costUSD, latencyMs: d.latencyMs, escalated: d.escalated })),
        }),
        pinned,
        totalMs: result.timing.totalMs ?? null,
        ttftMs: result.timing.ttftMs ?? null,
        handedOff: result.handedOff,
        costUSD: rc.costUSD,
        costComplete: rc.complete,
        inputTokens: rc.inputTokens,
        outputTokens: rc.outputTokens,
        reasoningTokens: rc.reasoningTokens,
        baselineCostUSD: baselineCostUSD(topP.pricing, result.tierUsage),
        baselineModel: topP.model ?? topP.name,
        baselineEstimated: true,
      };
    };

    if (!req.stream) {
      const ac = new AbortController();
      const result = stepsMode
        ? await routeSteps(req, { ...stepCfg, router: rcfg }, ac.signal, () => {}).finally(release)
        : await route(req, rcfg, ac.signal, () => {}).finally(release);
      if (!pinned) log(id, req, result, topP, stepsMode ? (result as StepsResult).decisions : undefined, active);
      if (result.error && !result.text) {
        return c.json({ error: { message: result.error, type: "upstream_error" } }, 502);
      }
      return c.json({
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: result.text },
            finish_reason: result.error ? "length" : "stop",
          },
        ],
      });
    }

    return streamSSE(c, async (stream) => {
      const ac = new AbortController();
      stream.onAbort(() => ac.abort());
      await stream.writeSSE({ data: chunk({ role: "assistant", content: "" }) });
      // Serialize writes so deltas stay ordered; emit is sync so chain promises.
      let chain: Promise<unknown> = Promise.resolve();
      const write = (data: string) => {
        chain = chain.then(() => (ac.signal.aborted ? undefined : stream.writeSSE({ data })));
      };
      const emit = (delta: string, tier: number, step?: number) => write(chunk({ content: delta }, null, tier, undefined, step));
      const onEvent = wantEvents ? (e: RouteEvent) => write(chunk({}, null, undefined, { event: e })) : undefined;
      const result = stepsMode
        ? await routeSteps(req, { ...stepCfg, router: rcfg }, ac.signal, emit, onEvent).finally(release)
        : await route(req, rcfg, ac.signal, emit, onEvent).finally(release);
      if (!pinned) log(id, req, result, topP, stepsMode ? (result as StepsResult).decisions : undefined, active);
      if (wantEvents) write(chunk({}, null, undefined, { summary: summarize(result) }));
      await chain;
      if (ac.signal.aborted) return;
      if (result.error) {
        await stream.writeSSE({
          data: JSON.stringify({ error: { message: result.error, type: "upstream_error" } }),
        });
      } else {
        await stream.writeSSE({ data: chunk({}, "stop") });
      }
      await stream.writeSSE({ data: "[DONE]" });
    });
  });

  return app;
}

/** One plain sentence for a failed listen, with the fix (the busy-port case is the common one). */
export function listenError(e: unknown, hostname: string, port: number): string {
  const code = (e as { code?: string })?.code;
  const msg = e instanceof Error ? e.message : String(e);
  if (code === "EADDRINUSE" || /in use/i.test(msg)) {
    return `port ${port} is already in use (another Attic, or another dev server). Stop it, or pick another port: PORT=${port === 3000 ? 3001 : port + 1} bun start`;
  }
  if (code === "EACCES") return `no permission to listen on ${hostname}:${port}. Use a port above 1024, for example PORT=3001.`;
  if (code === "EADDRNOTAVAIL") return `${hostname} isn't an address on this machine (ATTIC_HOST). Leave ATTIC_HOST unset for 127.0.0.1.`;
  return `couldn't listen on ${hostname}:${port}: ${msg}`;
}

if (import.meta.main) {
  // Models come from the tier ladder (ATTIC_TIERS). The roles file (roles.json, or ATTIC_ROLES_FILE) only tunes
  // switching, the gate and context. Any bad setting stops startup with one plain message, not a stack trace.
  let boot: StartupConfig;
  try {
    let rolesRaw: unknown;
    if (process.env.ATTIC_ROLES_FILE) {
      const path = process.env.ATTIC_ROLES_FILE;
      rolesRaw = await Bun.file(path)
        .json()
        .catch((e: Error) => {
          throw new Error(`roles file ${path}: ${e.message}`);
        });
    }
    boot = startupConfig(process.env, rolesRaw);
  } catch (e) {
    console.error(`Attic can't start: ${(e as Error).message}`);
    process.exit(1);
  }
  for (const w of boot.warnings) console.warn(`warning: ${w}`);
  const { tiers } = boot;
  const isDemo = process.env.ATTIC_DEMO === "1";
  const app = createApp({
    tiers,
    steps: boot.steps,
    // A public demo never writes visitors' prompts to disk.
    telemetry: new Telemetry(isDemo ? ":memory:" : (process.env.ATTIC_DB ?? "attic.db")),
    ...(isDemo && { demo: demoOptionsFromEnv() }),
  });
  const port = Number(process.env.PORT ?? 3000);
  const hostname = process.env.ATTIC_HOST ?? (isDemo ? "0.0.0.0" : "127.0.0.1");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Attic can't start: PORT "${process.env.PORT}" is not a port number (0-65535).`);
    process.exit(1);
  }
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({ hostname, port, fetch: app.fetch, idleTimeout: 120 });
  } catch (e) {
    console.error(`Attic can't start: ${listenError(e, hostname, port)}`);
    process.exit(1);
  }
  // Print the address actually bound (PORT=0 picks a free one). localhost works too unless ATTIC_HOST says otherwise.
  const shown = hostname === "0.0.0.0" || hostname === "::" ? "localhost" : hostname.includes(":") ? `[${hostname}]` : hostname;
  console.log(
    `Attic listening on http://${shown}:${server.port}  (chat: /  inspector: /inspector  API: /v1)  tiers: ` +
      tiers.map((t) => `${t.name}${t.model ? `(${t.model})` : ""}`).join(" -> "),
  );
}
