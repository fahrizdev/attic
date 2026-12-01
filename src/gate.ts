import type { Plan } from "./planner.ts";
import type { ContextConfig, GateConfig, Role, SwitchConfig } from "./roles.ts";
import { RATIO_EPS, decideSwitch, fmtRatio, priceRatio, type ModelRef } from "./switch.ts";

export interface GateDecision {
  /** true = run the plan step by step. false = run the whole task on the strong model. */
  pass: boolean;
  /** Plain-language reason, shown to the user and logged. */
  reason: string;
  /** Predicted cost of routing / of one strong-model call, USD. null if a price is missing. */
  predictedRoutedUSD: number | null;
  predictedSingleUSD: number | null;
  /** Predicted saving percent (can be negative). null if not computed. */
  predictedSavingsPct: number | null;
  /** strong output price / cheap output price, or null if unknown. */
  priceRatio: number | null;
}

/** Tokens a step instruction and each older-step recap line add. Rough constants; this is a prediction, never a cost. */
const OVERHEAD_TOKENS = 90;
const RECAP_TOKENS = 60;

/**
 * Predicts what a plan would cost routed step by step versus one call to the strong model, using the same
 * switching rule the router will use and the context each step will actually be sent. PREDICTION ONLY: prompt size
 * is estimated from characters and step output from the planner's priors. Real costs always come from reported tokens.
 */
export function predictRouting(
  plan: Plan,
  models: Record<Role, ModelRef>,
  promptChars: number,
  switchCfg: SwitchConfig,
  context: ContextConfig,
): { routedUSD: number | null; singleUSD: number | null } {
  const { cheap, strong } = models;
  if (!cheap.pricing || !strong.pricing) return { routedUSD: null, singleUSD: null };
  const promptTok = Math.ceil(promptChars / 4);
  const totalOut = plan.steps.reduce((n, s) => n + s.expectedOutTokens, 0);
  const singleUSD = (strong.pricing.inPerM * promptTok + strong.pricing.outPerM * totalOut) / 1e6;

  let routed = 0;
  let prev: ModelRef | null = null;
  let prevOut = 0;
  let written = 0; // all output so far, for "full" mode
  plan.steps.forEach((step, i) => {
    const d = decideSwitch({ step, prev, models, contextTokens: i === 0 ? null : promptTok + prevOut, cfg: switchCfg });
    const m = models[d.role];
    const carried = context.mode === "full" ? written : prevOut + Math.max(0, i - 1) * RECAP_TOKENS;
    const input = promptTok + (plan.steps.length > 1 ? OVERHEAD_TOKENS : 0) + carried;
    routed += (m.pricing!.inPerM * input + m.pricing!.outPerM * step.expectedOutTokens) / 1e6;
    prev = m;
    prevOut = step.expectedOutTokens;
    written += step.expectedOutTokens;
  });
  return { routedUSD: routed, singleUSD };
}

/** Decides whether a multi-step plan is worth running step by step. Cheap, deterministic, logged. */
export function evaluateGate(
  plan: Plan,
  models: Record<Role, ModelRef>,
  promptChars: number,
  switchCfg: SwitchConfig,
  context: ContextConfig,
  gate: GateConfig,
): GateDecision {
  const none = { predictedRoutedUSD: null, predictedSingleUSD: null, predictedSavingsPct: null, priceRatio: null };
  if (!gate.enabled) return { pass: true, reason: "gate disabled", ...none };
  if (plan.steps.length < 2) return { pass: true, reason: "single-step request", ...none };
  const { cheap, strong } = models;
  if (!cheap.pricing || !strong.pricing) {
    const who = !cheap.pricing ? cheap.id : strong.id;
    return { pass: false, reason: `no listed price for ${who}, so a saving can't be predicted: using ${strong.id} alone`, ...none };
  }
  const ratio = priceRatio(strong.pricing.outPerM, cheap.pricing.outPerM);
  // Infinity (free cheap model, paid strong one) is not JSON-safe: record null; the reason says "free vs paid".
  const shownRatio = Number.isFinite(ratio) ? ratio : null;
  if (strong.pricing.inPerM === 0 && strong.pricing.outPerM === 0) {
    return { pass: false, reason: `${strong.id} costs nothing per token (local), so routing can't save money: it runs the whole task`, ...none, priceRatio: shownRatio };
  }
  if (ratio + RATIO_EPS < gate.minPriceRatio) {
    return {
      pass: false,
      reason: `the price gap is only ${fmtRatio(ratio)} (needs ${gate.minPriceRatio}x): switching models can't pay for re-sending the context, so ${strong.id} runs the whole task`,
      ...none,
      priceRatio: shownRatio,
    };
  }
  const { routedUSD, singleUSD } = predictRouting(plan, models, promptChars, switchCfg, context);
  const pct = singleUSD! > 0 ? (1 - routedUSD! / singleUSD!) * 100 : 0;
  const base = { predictedRoutedUSD: routedUSD, predictedSingleUSD: singleUSD, predictedSavingsPct: Math.round(pct * 10) / 10, priceRatio: shownRatio };
  if (pct < gate.minSavingsPct) {
    return { pass: false, reason: `predicted saving is only ${pct.toFixed(0)}% after re-sending context (needs ${gate.minSavingsPct}%): ${strong.id} runs the whole task`, ...base };
  }
  return { pass: true, reason: `predicted saving ${pct.toFixed(0)}% at a ${fmtRatio(ratio)} price gap`, ...base };
}
