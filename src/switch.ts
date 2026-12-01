import type { Role, SwitchConfig } from "./roles.ts";
import type { Pricing } from "./types.ts";
import type { PlanStep } from "./planner.ts";

export interface ModelRef {
  /** Stable id used to tell models apart (provider + model). */
  id: string;
  pricing?: Pricing;
}

export type SwitchAction = "start" | "switch" | "stay";

export interface SwitchDecision {
  /** The role whose model will run this step. */
  role: Role;
  action: SwitchAction;
  reason: string;
  /** Cost of re-sending the context to the chosen model at its listed input price, or null if unknown. */
  rereadCostUSD: number | null;
}

export interface SwitchInput {
  step: PlanStep;
  prev: ModelRef | null;
  models: Record<Role, ModelRef>;
  /** Tokens already in play (previous call's reported input + output), or null on the first step / when unreported. */
  contextTokens: number | null;
  cfg: SwitchConfig;
}

/** Float tolerance for ratio thresholds: 0.6 / 0.3 must count as 2x. */
export const RATIO_EPS = 1e-9;

/**
 * How many times more expensive `hi` is than `lo` per token. A free `lo` (e.g. a local Ollama model) against a
 * priced `hi` is Infinity; two free models are 1 (no gap). Never NaN.
 */
export function priceRatio(hi: number, lo: number): number {
  if (lo > 0) return hi / lo;
  return hi > 0 ? Infinity : 1;
}

export const fmtRatio = (r: number) => (Number.isFinite(r) ? `${r.toFixed(1)}x` : "free vs paid");
const fmtUSD = (n: number) => `$${n === 0 ? "0" : n < 0.01 ? n.toPrecision(2) : n.toFixed(4)}`;

/**
 * Which model runs this step, and why. Pure.
 *  - Strong-role steps (architecture, core logic, final review) always run on the strong model: quality beats cost.
 *  - Moving DOWN to the cheap model is decided on cost when prices and the context size are known. Every step
 *    re-sends its context, so compare (cheap input x context + cheap output x expected output) with staying on the
 *    current model (at its cached-input rate if one is listed, else its input rate). Switch only if strictly cheaper.
 *  - Prices known but context unreported: switch if the cheap model is >= minOutputPriceRatio cheaper per output token.
 *  - No prices: switch only for long outputs (> minOutputTokens), where output cost dominates any re-read.
 * The gate predicts with this same function, so its forecast and the router's decisions can't disagree.
 * Token counts used here are expectations for the decision only. Costs shown to users come from reported usage.
 */
export function decideSwitch(i: SwitchInput): SwitchDecision {
  const wanted = i.models[i.step.role];
  const reread = (m: ModelRef) => (m.pricing && i.contextTokens != null ? (i.contextTokens * m.pricing.inPerM) / 1e6 : null);

  if (!i.prev) {
    return { role: i.step.role, action: "start", reason: `first step: ${i.step.kind} runs on the ${i.step.role} model`, rereadCostUSD: null };
  }
  if (i.prev.id === wanted.id) {
    return { role: i.step.role, action: "stay", reason: `already on the ${i.step.role} model`, rereadCostUSD: 0 };
  }
  if (i.step.role === "strong") {
    return { role: "strong", action: "switch", reason: `quality: ${i.step.kind} always runs on the strong model`, rereadCostUSD: reread(wanted) };
  }
  // Downgrade: strong -> cheap. When staying, "strong" is the previous model.
  const outTok = i.step.expectedOutTokens;
  const down = (reason: string): SwitchDecision => ({ role: "cheap", action: "switch", reason, rereadCostUSD: reread(wanted) });
  const stay = (reason: string): SwitchDecision => ({ role: "strong", action: "stay", reason, rereadCostUSD: reread(wanted) });
  const pNew = wanted.pricing;
  const pPrev = i.prev.pricing;

  if (pNew && pPrev) {
    if (i.contextTokens != null) {
      const ctx = i.contextTokens;
      const moveUSD = (pNew.inPerM * ctx + pNew.outPerM * outTok) / 1e6;
      const stayUSD = ((pPrev.cachedInPerM ?? pPrev.inPerM) * ctx + pPrev.outPerM * outTok) / 1e6;
      if (moveUSD < stayUSD) {
        return down(`cheaper: ~${fmtUSD(moveUSD)} on ${wanted.id} vs ~${fmtUSD(stayUSD)} staying on ${i.prev.id} (re-reading ~${ctx} context tokens included)`);
      }
      return stay(`no saving: ~${fmtUSD(moveUSD)} on ${wanted.id} vs ~${fmtUSD(stayUSD)} staying on ${i.prev.id}`);
    }
    const r = priceRatio(pPrev.outPerM, pNew.outPerM);
    if (r + RATIO_EPS >= i.cfg.minOutputPriceRatio) return down(`${fmtRatio(r)} cheaper per output token (>= ${i.cfg.minOutputPriceRatio}x)`);
    return stay(`price gap only ${fmtRatio(r)} (needs ${i.cfg.minOutputPriceRatio}x) and context size unknown: staying on ${i.prev.id}`);
  }
  if (outTok > i.cfg.minOutputTokens) {
    return down(`long output (~${outTok} tokens > ${i.cfg.minOutputTokens}): the cheaper model saves more than re-reading the context costs`);
  }
  return stay(`short step (~${outTok} tokens) and no listed prices: staying on ${i.prev.id} avoids re-sending the context to ${wanted.id}`);
}
