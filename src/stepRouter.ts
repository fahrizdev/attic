import { evaluateGate, type GateDecision } from "./gate.ts";
import { runCost } from "./pricing.ts";
import { fallbackPlan, planRules, type Plan, type PlanStep } from "./planner.ts";
import { route, type RouterConfig } from "./router.ts";
import { DEFAULT_CONTEXT, DEFAULT_GATE, type ContextConfig, type GateConfig, type Role, type SwitchConfig } from "./roles.ts";
import { decideSwitch, type ModelRef, type SwitchAction } from "./switch.ts";
import type { ChatMessage, ChatRequest, Provider, RouteEvent, RouteEventInput, RouteResult, TierUsage } from "./types.ts";

export interface StepConfig {
  models: Record<Role, Provider>;
  /** Roles tried after a step's own model fails or produces unusable output. */
  escalation: Role[];
  switch: SwitchConfig;
  /** Stall/first-token timeouts, detectors, log. `tiers` is ignored: each step builds its own. */
  router: RouterConfig;
  /** Replace the rules planner (tests, or the LLM planner). May be async; a throw or empty plan falls back to one step. */
  planner?: (userText: string, signal?: AbortSignal) => Plan | Promise<Plan>;
  /** Total time one request may spend waiting out rate limits, across all its calls. Default 90 s. */
  maxWaitMs?: number;
  /** Shortest output a step may have before it counts as weak. Default 15 characters. */
  minChars?: number;
  /** "Worth routing?" gate. Defaults to DEFAULT_GATE. */
  gate?: Partial<GateConfig>;
  /** What earlier work each step sees. Defaults to the context diet. */
  context?: Partial<ContextConfig>;
}

/** Tries per step: weak or empty output gets 3 (same model with a nudge, then another model), failures 2. */
export const MAX_WEAK_TRIES = 3;
export const MAX_ERROR_TRIES = 2;
const MIN_STEP_CHARS = 15;

/** Why a step's output is not usable, or null if it is fine. Cheap, deterministic checks only. */
export function weakReason(text: string, minChars = MIN_STEP_CHARS): string | null {
  const t = text.trim();
  if (!t) return "empty";
  if (t.length < minChars) return `too short (${t.length} characters)`;
  return null;
}

/** One routing decision and what came of it. This is the row written to the decision log. */
export interface DecisionRecord {
  step: number;
  of: number;
  title: string;
  kind: string;
  role: Role;
  planner: Plan["planner"];
  prevModel: string | null;
  /** The model the router chose for this step. */
  model: string;
  /** The model that actually finished the step (differs from `model` after an escalation). */
  finalModel: string | null;
  action: SwitchAction;
  reason: string;
  expectedOutTokens: number;
  rereadCostUSD: number | null;
  /** Provider-reported. null if the step reported no usage. */
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  costUSD: number | null;
  costComplete: boolean;
  latencyMs: number;
  ttftMs: number | null;
  escalated: boolean;
  /** Calls made for this step (1 = no retry). */
  attempts: number;
  /** Why the step was retried, if it was. */
  retryReason: string | null;
  /** Time spent waiting out rate limits for this step. */
  waitedMs: number;
  /** Reported input tokens of this step's first call: what the context diet actually sent. */
  ctxSentTokens: number | null;
  /** The same call if every earlier step's full output had been sent (counterfactual, from reported tokens). */
  ctxIfFullTokens: number | null;
}

export interface StepsResult extends RouteResult {
  plan: Plan;
  decisions: DecisionRecord[];
  /** Why this ran step by step or on one model. null when the request was a single step anyway. */
  gate: GateDecision | null;
}

const label = (p: Provider) => p.model ?? p.name;
const idOf = (p: Provider) => `${p.name}:${p.model ?? ""}`;
const ref = (p: Provider): ModelRef => ({ id: idOf(p), pricing: p.pricing });

export function lastUserText(messages: ChatMessage[]): string {
  return [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
}

export interface PriorStep {
  title: string;
  text: string;
}

const flat = (t: string) => t.replace(/\s+/g, " ").trim();

/** A one-line recap of a finished step. Extractive (no model call): the start of its text, or a note for code. */
export function gist(text: string, max: number): string {
  const t = text.trim();
  if (t.startsWith("```")) {
    const lang = /^```(\w+)?/.exec(t)?.[1];
    return `${lang ?? "code"} block, ${t.split("\n").length} lines`;
  }
  const f = flat(t.replace(/[#*_`>|]/g, " "));
  if (f.length <= max) return f;
  const cut = f.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), max * 0.6)) + "…";
}

/** Keeps the start and end of a long text and drops the middle. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  return text.slice(0, head) + "\n[… middle omitted to keep the context small …]\n" + text.slice(text.length - (max - head));
}

/** The "what was already written" part of a step prompt, in diet or full mode. `squeeze` > 1 shrinks it (after a 413). */
export function priorBlock(prior: PriorStep[], ctx: ContextConfig, squeeze = 1): string {
  if (!prior.length) return "";
  if (ctx.mode === "full") {
    return `\nAlready written (do not repeat, quote or summarize it):\n<done>\n${prior.map((p) => p.text).join("\n\n")}\n</done>\n`;
  }
  const older = prior.slice(0, -1);
  const prev = prior[prior.length - 1]!;
  const recap =
    older.length && squeeze < 2
      ? `\nEarlier stages, in brief (already written, do not repeat):\n${older.map((p) => `- ${p.title}: ${gist(p.text, ctx.summaryChars)}`).join("\n")}\n`
      : "";
  return `${recap}\nPrevious stage "${prev.title}", already written (do not repeat or quote it):\n<previous>\n${clip(prev.text, Math.max(500, Math.floor(ctx.prevMaxChars / squeeze)))}\n</previous>\n`;
}

/**
 * The request one step sends: the conversation, with the stage instruction appended to the last user turn.
 * Context diet (default): the task, a recap of older steps, and the previous step's output. Not the whole transcript.
 */
export function buildStepRequest(
  req: ChatRequest,
  plan: Plan,
  i: number,
  prior: PriorStep[],
  ctx: ContextConfig = DEFAULT_CONTEXT,
  retry?: { partial?: string; nudge?: string; squeeze?: number },
): ChatRequest {
  const n = plan.steps.length;
  if (n === 1 && !retry) return req; // single step, first try: send the request untouched
  const step = plan.steps[i]!;
  const retryText =
    (retry?.partial ? `\nThis stage was started but cut off. Text written so far:\n<partial>\n${retry.partial}\n</partial>\nContinue from exactly where it stops; do not repeat it.\n` : "") +
    (retry?.nudge ? `\n${retry.nudge}\n` : "");
  const instruction =
    n === 1
      ? `\n\n---\n${retryText}`
      : `\n\n---\nYou are writing one continuous answer in ${n} stages. The request above is the whole task.\n` +
        priorBlock(step.needsPrior === false ? [] : prior, ctx, retry?.squeeze) +
        `\nStage ${i + 1} of ${n}: ${step.title}\n` +
        retryText +
        `\nWrite only this stage's content, continuing the answer naturally. No preamble, do not name or announce the stage, no closing remarks about the stages.`;
  const msgs = [...req.messages];
  const last = msgs.length - 1;
  if (last >= 0 && msgs[last]!.role === "user") msgs[last] = { ...msgs[last]!, content: msgs[last]!.content + instruction };
  else msgs.push({ role: "user", content: instruction.trimStart() });
  return { ...req, messages: msgs };
}

/**
 * One prompt, one answer, several models. Plans the request into steps, picks a model for each with `decideSwitch`,
 * runs each step through the normal `route()` (so failure handoff inside a step still works), streams everything as
 * one continuous answer, and returns a RouteResult-shaped object plus one DecisionRecord per step.
 * `tier` numbers in `emit` and in the usage rows index `[models.cheap, models.strong]`.
 */
export async function routeSteps(
  req: ChatRequest,
  cfg: StepConfig,
  clientSignal: AbortSignal,
  emit: (delta: string, tier: number, step: number) => void,
  onEvent?: (e: RouteEvent) => void,
): Promise<StepsResult> {
  const modelList = [cfg.models.cheap, cfg.models.strong];
  const idx = (p: Provider) => Math.max(0, modelList.indexOf(p));
  const startedAt = performance.now();
  const now = () => Math.round((performance.now() - startedAt) * 10) / 10;
  const result: StepsResult = {
    text: "",
    provider: label(cfg.models.cheap),
    handedOff: false,
    timing: { startedAt, interTokenMs: [] },
    tierUsage: [],
    failures: [],
    events: [],
    plan: { steps: [], planner: "rules" },
    decisions: [],
    gate: null,
  };
  const push = (e: RouteEvent) => {
    result.events.push(e);
    onEvent?.(e);
  };
  const ev = (e: RouteEventInput, tier?: number) => push({ ...e, t: now(), ...(tier !== undefined && { tier }) } as RouteEvent);

  const userText = lastUserText(req.messages);
  let plan: Plan;
  try {
    // Structured (JSON) output is verified as a whole, so it is never split into steps.
    plan = req.response_format ? fallbackPlan(userText, "rules") : await (cfg.planner ?? planRules)(userText, clientSignal);
    if (!plan.steps.length) plan = fallbackPlan(userText);
  } catch {
    plan = fallbackPlan(userText);
  }
  const ctx: ContextConfig = { ...DEFAULT_CONTEXT, ...(cfg.context ?? {}) };
  ev({ type: "plan", planner: plan.planner, steps: plan.steps.map((s) => ({ title: s.title, kind: s.kind, role: s.role })) });

  // "Worth routing?": if switching can't pay for re-sending context, run the whole task on the strong model and say why.
  // That is exactly the single-model baseline, so Attic never costs more than it by design.
  let gateNote: string | null = null;
  if (plan.steps.length > 1) {
    const g = evaluateGate(plan, { cheap: ref(cfg.models.cheap), strong: ref(cfg.models.strong) }, req.messages.reduce((n, m) => n + m.content.length, 0), cfg.switch, ctx, { ...DEFAULT_GATE, ...(cfg.gate ?? {}) });
    result.gate = g;
    const { reason: gr, pass: gp, ...gnums } = g;
    ev({ type: "gate", pass: gp, reason: gr, ...gnums });
    cfg.router.log?.(`[gate] ${gp ? "routing" : "single model"}: ${gr}`);
    if (!gp) {
      gateNote = `single model, routing skipped: ${gr}`;
      plan = {
        planner: plan.planner,
        steps: [{ title: "Answer the whole request", kind: "general", role: "strong", expectedOutTokens: plan.steps.reduce((n, s) => n + s.expectedOutTokens, 0) }],
      };
    }
  }
  result.plan = plan;

  let acc = "";
  const priors: PriorStep[] = [];
  let firstInput: number | null = null; // reported input of step 1's first call: task + instruction
  let visibleSoFar = 0; // tokens of earlier steps' visible text (reported output minus reasoning)
  let visibleKnown = true;
  let prev: Provider | null = null;
  let contextTokens: number | null = null;
  // One shared wait budget for the whole request, so a long run of rate limits cannot hang it for minutes.
  const retryCfg = { ...(cfg.router.retry ?? {}), budget: { remainingMs: cfg.maxWaitMs ?? 90_000 } };
  const routerCfg: RouterConfig = { ...cfg.router, retry: retryCfg, primary: undefined, fallback: undefined };

  for (let i = 0; i < plan.steps.length; i++) {
    if (clientSignal.aborted) break;
    const step: PlanStep = plan.steps[i]!;
    const d = decideSwitch({ step, prev: prev ? ref(prev) : null, models: { cheap: ref(cfg.models.cheap), strong: ref(cfg.models.strong) }, contextTokens, cfg: cfg.switch });
    if (gateNote && i === 0) d.reason = gateNote;
    const chosen = cfg.models[d.role];
    const baseTiers = [chosen, ...cfg.escalation.map((r) => cfg.models[r]).filter((p) => p !== chosen)];
    ev({ type: "step_start", step: i, of: plan.steps.length, title: step.title, kind: step.kind, role: d.role, model: label(chosen), action: d.action, reason: d.reason });

    const accBefore = acc;
    // Blank line between stages, sent just before this step's first text (never for a step that writes nothing).
    const sep = i === 0 ? "" : accBefore.endsWith("\n\n") ? "" : accBefore.endsWith("\n") ? "\n" : "\n\n";
    let stepText = "";
    const stepStart = performance.now();
    const usage: TierUsage[] = [];
    let attempts = 0;
    let retryReason: string | null = null;
    let failedReason: string | null = null;
    let waited = 0;
    let finalProvider: Provider = chosen;
    let escalated = false;
    let lastR: RouteResult | undefined;
    let nudge: string | undefined;
    let squeeze = 1;
    let tiers = baseTiers;

    for (;;) {
      attempts++;
      const stepReq = buildStepRequest(req, plan, i, priors, ctx, attempts > 1 ? { partial: stepText || undefined, nudge, squeeze } : undefined);
      const attemptStart = performance.now();
      const r = await route(
        stepReq,
        { ...routerCfg, tiers },
        clientSignal,
        (delta, t) => {
          if (!delta) return;
          if (result.timing.ttftMs === undefined) result.timing.ttftMs = performance.now() - startedAt;
          if (!stepText && sep) {
            acc += sep;
            emit(sep, idx(tiers[t]!), i);
          }
          stepText += delta;
          acc += delta;
          result.text = acc;
          emit(delta, idx(tiers[t]!), i);
        },
        (e) => {
          if (e.type === "finish") return; // one finish for the whole request, below
          const remap = (n: number) => idx(tiers[n]!);
          const e2: RouteEvent = { ...e, t: Math.round((attemptStart - startedAt + e.t) * 10) / 10 };
          if (e2.tier !== undefined) e2.tier = remap(e2.tier);
          if (e2.type === "handoff") {
            e2.from = remap(e2.from);
            e2.to = remap(e2.to);
          }
          if (e2.type === "retry") waited += e2.waitMs;
          push(e2);
        },
      );
      lastR = r;
      usage.push(...r.tierUsage.map((u) => ({ ...u, tier: idx(tiers[u.tier]!) })));
      result.failures.push(...r.failures);
      if (r.handedOff) escalated = true;
      finalProvider = tiers[r.tierUsage.at(-1)?.tier ?? 0] ?? chosen;
      if (r.aborted || clientSignal.aborted) {
        result.aborted = true;
        break;
      }
      // "The model answered with nothing" surfaces from route() as an error; here it is weak output, not a failure.
      const emptyOnly = !!r.error && r.failures.at(-1)?.kind === "empty" && !stepText.trim();
      const failed = r.error && !emptyOnly ? r.error : null;
      const weak = failed ? null : weakReason(stepText, cfg.minChars);
      if (!failed && !weak) break; // good output
      const reason = failed ?? `weak output: ${weak}`;
      const maxTries = failed ? MAX_ERROR_TRIES : MAX_WEAK_TRIES;
      if (attempts >= maxTries) {
        failedReason = reason;
        break;
      }
      retryReason = reason;
      // "Request too large" (HTTP 413): the context itself is the problem, so the next try sends less of it.
      if (failed && r.failures.some((f) => /\b413\b|too large/i.test(f.message))) squeeze = Math.min(squeeze * 2, 4);
      ev({ type: "step_retry", step: i, attempt: attempts + 1, reason }, undefined);
      cfg.router.log?.(`[step ${i + 1}] retrying (${reason})`);
      nudge = weak ? "Your previous reply for this stage was empty or unusable. Write the stage's content now; it must not be empty." : undefined;
      // Third try on weak output: switch to a different model than the one that just failed.
      const others = [cfg.models.cheap, cfg.models.strong].filter((p) => p !== finalProvider);
      tiers = attempts + 1 >= 3 && others.length ? [...others, finalProvider] : baseTiers;
    }

    if (failedReason) {
      result.error = `Step ${i + 1} ("${step.title}") failed after ${attempts} ${attempts === 1 ? "try" : "tries"}: ${failedReason}`;
    }
    result.tierUsage.push(...usage);
    if (escalated) result.handedOff = true;
    result.provider = finalProvider.name;

    const rc = runCost(usage, modelList.map((p) => p.pricing));
    const reported = usage.some((u) => u.reported);
    const sent = usage[0]?.reported?.inputTokens ?? null;
    if (i === 0 && sent != null) firstInput = sent;
    const ifFull = firstInput != null && visibleKnown && sent != null ? firstInput + visibleSoFar : null;
    result.decisions.push({
      step: i,
      of: plan.steps.length,
      title: step.title,
      kind: step.kind,
      role: d.role,
      planner: plan.planner,
      prevModel: prev ? label(prev) : null,
      model: label(chosen),
      finalModel: usage.length ? label(finalProvider) : null,
      action: d.action,
      reason: d.reason,
      expectedOutTokens: step.expectedOutTokens,
      rereadCostUSD: d.rereadCostUSD,
      inputTokens: reported ? rc.inputTokens : null,
      outputTokens: reported ? rc.outputTokens : null,
      reasoningTokens: reported ? rc.reasoningTokens : null,
      costUSD: rc.costUSD,
      costComplete: rc.complete,
      latencyMs: Math.round(performance.now() - stepStart),
      ttftMs: lastR?.timing.ttftMs != null ? Math.round(lastR.timing.ttftMs) : null,
      escalated,
      attempts,
      retryReason,
      waitedMs: waited,
      ctxSentTokens: sent,
      ctxIfFullTokens: ifFull,
    });
    ev({ type: "step_end", step: i, of: plan.steps.length, model: label(finalProvider), inputTokens: reported ? rc.inputTokens : null, outputTokens: reported ? rc.outputTokens : null, costUSD: rc.costUSD, ms: Math.round(performance.now() - stepStart) });

    // What the next step's switching decision sees: the context this step actually used, from reported tokens.
    contextTokens = reported && rc.complete ? rc.inputTokens + rc.outputTokens : null;
    if (!failedReason && stepText.trim()) priors.push({ title: step.title, text: stepText });
    if (usage.length && usage.every((u) => u.reported)) visibleSoFar += rc.outputTokens - rc.reasoningTokens;
    else visibleKnown = false;
    prev = finalProvider;
    if (result.aborted || result.error) break;
  }

  result.timing.totalMs = performance.now() - startedAt;
  if (clientSignal.aborted) result.aborted = true;
  ev({ type: "finish", status: result.aborted ? "aborted" : result.error ? "error" : "ok", chars: acc.length });
  result.failure = result.failures[0];
  return result;
}
