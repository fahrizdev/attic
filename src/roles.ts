import defaults from "../roles.json" with { type: "json" };

export type Role = "cheap" | "strong";
export const ROLES: readonly Role[] = ["cheap", "strong"];

/** Providers a role may use. OpenAI and xAI are deliberately not supported yet. */
export const ROLE_PROVIDERS = ["groq", "gemini", "cerebras", "anthropic", "mock"] as const;

export interface SwitchConfig {
  /** Moving to a cheaper model is worth it when the step's expected output is longer than this. */
  minOutputTokens: number;
  /** ...or when the target is at least this many times cheaper per output token. */
  minOutputPriceRatio: number;
}

/** "Worth routing?" gate: run the whole task on the strong model unless routing is predicted to save real money. */
export interface GateConfig {
  /** Off switch (tests, benchmarks that need to force routing). Default true. */
  enabled: boolean;
  /** The strong model's output price must be at least this many times the cheap model's. Default 3. */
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

export interface RolesConfig {
  /** "provider:model" per role. */
  roles: Record<Role, string>;
  /** Roles a step escalates to, in order, when its own model fails or its output is weak. */
  escalation: Role[];
  switch: SwitchConfig;
  gate: GateConfig;
  context: ContextConfig;
}

export const DEFAULT_GATE: GateConfig = { enabled: true, minPriceRatio: 3, minSavingsPct: 15 };
export const DEFAULT_CONTEXT: ContextConfig = { mode: "diet", prevMaxChars: 12_000, summaryChars: 240 };
export const DEFAULT_SWITCH: SwitchConfig = { minOutputTokens: 1500, minOutputPriceRatio: 3 };

export function splitSpec(spec: string): { kind: string; model: string } {
  const i = spec.indexOf(":");
  if (i <= 0 || i === spec.length - 1) throw new Error(`role model "${spec}" must look like provider:model`);
  return { kind: spec.slice(0, i), model: spec.slice(i + 1) };
}

/** Validates a parsed roles file. Throws with a message a person can act on. */
export function parseRoles(raw: unknown): RolesConfig {
  const r = raw as any;
  if (!r || typeof r !== "object" || !r.roles || typeof r.roles !== "object") throw new Error('roles file needs a "roles" object');
  const roles = {} as Record<Role, string>;
  for (const role of ROLES) {
    const spec = r.roles[role];
    if (typeof spec !== "string") throw new Error(`roles.${role} is missing`);
    const { kind } = splitSpec(spec);
    if (kind === "openai" || kind === "xai") throw new Error(`roles.${role}: ${kind} models aren't supported yet (use groq, gemini, cerebras or anthropic)`);
    if (!(ROLE_PROVIDERS as readonly string[]).includes(kind)) throw new Error(`roles.${role}: unknown provider "${kind}" (use groq, gemini, cerebras or anthropic)`);
    roles[role] = spec;
  }
  const escalation: Role[] = Array.isArray(r.escalation) ? r.escalation : ["strong"];
  if (!escalation.every((e) => (ROLES as readonly string[]).includes(e))) throw new Error('"escalation" may only list cheap and strong');
  const sw = { ...DEFAULT_SWITCH, ...(r.switch ?? {}) };
  if (!(sw.minOutputTokens >= 0) || !(sw.minOutputPriceRatio >= 1)) throw new Error('"switch" needs minOutputTokens >= 0 and minOutputPriceRatio >= 1');
  const gate = { ...DEFAULT_GATE, ...(r.gate ?? {}) };
  if (!(gate.minPriceRatio >= 1) || !(gate.minSavingsPct >= 0 && gate.minSavingsPct < 100)) throw new Error('"gate" needs minPriceRatio >= 1 and 0 <= minSavingsPct < 100');
  const context = { ...DEFAULT_CONTEXT, ...(r.context ?? {}) };
  if (!["diet", "full"].includes(context.mode) || !(context.prevMaxChars >= 500) || !(context.summaryChars >= 40)) throw new Error('"context" needs mode diet|full, prevMaxChars >= 500, summaryChars >= 40');
  return { roles, escalation, switch: sw, gate, context };
}

export const defaultRoles = (): RolesConfig => parseRoles(defaults);
