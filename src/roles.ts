import defaults from "../roles.json" with { type: "json" };

export type Role = "cheap" | "strong";
export const ROLES: readonly Role[] = ["cheap", "strong"];

/**
 * The one price-gap threshold. The strong model's output price must be at least this many times the cheap model's
 * for routing to be considered (gate), and it is the switch rule's fallback when context size is unknown.
 * Groq's gpt-oss-20b / gpt-oss-120b pair is exactly 2x, so it qualifies; the predicted saving then decides.
 */
export const MIN_PRICE_RATIO = 2;

export interface SwitchConfig {
  /** With no listed prices, moving to the cheap model is worth it only when the step's expected output is longer than this. */
  minOutputTokens: number;
  /** With prices but no reported context size, switch down when the target is at least this many times cheaper per output token. */
  minOutputPriceRatio: number;
}

/** "Worth routing?" gate: run the whole task on the strong model unless routing is predicted to save real money. */
export interface GateConfig {
  /** Off switch (tests, benchmarks that need to force routing). Default true. */
  enabled: boolean;
  /** The strong model's output price must be at least this many times the cheap model's. Default MIN_PRICE_RATIO (2). */
  minPriceRatio: number;
  /** Predicted saving, after the cost of re-sending context, must be at least this percent. Default 15. */
  minSavingsPct: number;
}

/** How much earlier work each step sees. */
export interface ContextConfig {
  /** "diet": the task, a one-line recap of older steps, and the previous step's output. "full": everything written so far. */
  mode: "diet" | "full";
  /** Longest previous-step output sent whole; longer ones keep their start and end. Default 12000 characters. */
  prevMaxChars: number;
  /** Recap length per older step. Default 240 characters. */
  summaryChars: number;
}

/**
 * Step-mode tuning. It does NOT choose models: step mode always uses the user's selected tiers
 * (cheapest tier = cheap role, last tier = strong role).
 */
export interface RolesConfig {
  /** Roles a step escalates to, in order, when its own model fails or its output is weak. */
  escalation: Role[];
  switch: SwitchConfig;
  gate: GateConfig;
  context: ContextConfig;
}

export const DEFAULT_GATE: GateConfig = { enabled: true, minPriceRatio: MIN_PRICE_RATIO, minSavingsPct: 15 };
export const DEFAULT_CONTEXT: ContextConfig = { mode: "diet", prevMaxChars: 12_000, summaryChars: 240 };
export const DEFAULT_SWITCH: SwitchConfig = { minOutputTokens: 1500, minOutputPriceRatio: MIN_PRICE_RATIO };

/**
 * Validates a parsed roles file. Throws with a message a person can act on.
 * A legacy "roles" block (which used to pick models) is ignored with a warning: it must never override the
 * models the user selected, and it must never stop the app from starting.
 */
export function parseRoles(raw: unknown, warn: (msg: string) => void = () => {}): RolesConfig {
  const r = (raw ?? {}) as any;
  if (typeof r !== "object" || Array.isArray(r)) throw new Error("roles file must be a JSON object");
  if (r.roles !== undefined) warn('roles file: "roles" is ignored; step mode uses your selected tiers (cheapest = cheap, last = strong)');
  const escalation: Role[] = Array.isArray(r.escalation) ? r.escalation : ["strong"];
  if (!escalation.every((e) => (ROLES as readonly string[]).includes(e))) throw new Error('"escalation" may only list cheap and strong');
  const sw = { ...DEFAULT_SWITCH, ...(r.switch ?? {}) };
  if (!(sw.minOutputTokens >= 0) || !(sw.minOutputPriceRatio >= 1)) throw new Error('"switch" needs minOutputTokens >= 0 and minOutputPriceRatio >= 1');
  const gate = { ...DEFAULT_GATE, ...(r.gate ?? {}) };
  if (!(gate.minPriceRatio >= 1) || !(gate.minSavingsPct >= 0 && gate.minSavingsPct < 100)) throw new Error('"gate" needs minPriceRatio >= 1 and 0 <= minSavingsPct < 100');
  const context = { ...DEFAULT_CONTEXT, ...(r.context ?? {}) };
  if (!["diet", "full"].includes(context.mode) || !(context.prevMaxChars >= 500) || !(context.summaryChars >= 40)) throw new Error('"context" needs mode diet|full, prevMaxChars >= 500, summaryChars >= 40');
  return { escalation, switch: sw, gate, context };
}

export const defaultRoles = (): RolesConfig => parseRoles(defaults);
