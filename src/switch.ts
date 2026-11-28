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

/**
 * Which model runs this step, and why. Pure.
 *  - Strong-role steps (architecture, core logic, final review) always run on the strong model: quality beats cost.
 *  - Moving DOWN to a cheaper model is gated, because the new model must re-read the whole context at full price
 *    (no prompt cache carries across models). It is worth it only when the step's expected output is long, or the
 *    cheaper model is far cheaper per output token. Otherwise stay on the current model.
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
  // Downgrade: strong -> cheap.
  const outTok = i.step.expectedOutTokens;
  if (outTok > i.cfg.minOutputTokens) {
    return { role: "cheap", action: "switch", reason: `long output (~${outTok} tokens > ${i.cfg.minOutputTokens}): the cheaper model saves more than re-reading the context costs`, rereadCostUSD: reread(wanted) };
  }
  const pPrev = i.prev.pricing?.outPerM;
  const pNew = wanted.pricing?.outPerM;
  if (pPrev && pNew && pPrev / pNew >= i.cfg.minOutputPriceRatio) {
    return { role: "cheap", action: "switch", reason: `${(pPrev / pNew).toFixed(1)}x cheaper per output token (>= ${i.cfg.minOutputPriceRatio}x)`, rereadCostUSD: reread(wanted) };
  }
  return {
    role: "strong", // the previous model, which is the strong one when we get here
    action: "stay",
    reason: `short step (~${outTok} tokens): staying on ${i.prev.id} avoids re-sending the context to ${wanted.id}`,
    rereadCostUSD: reread(wanted),
  };
}
