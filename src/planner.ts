import type { Role } from "./roles.ts";
import type { Provider } from "./types.ts";

export type StepKind = "research" | "summarize" | "draft" | "boilerplate" | "polish" | "architecture" | "core_logic" | "review" | "general";

export interface PlanStep {
  /** Short human title, shown in the UI and logged. */
  title: string;
  kind: StepKind;
  role: Role;
  /** What this step is expected to write, in tokens. Used only by the switching rule and logged; never shown as a cost. */
  expectedOutTokens: number;
  /** false: this step does not need earlier steps' output, so none is sent (context pruning). Default true. */
  needsPrior?: boolean;
}

export interface Plan {
  steps: PlanStep[];
  planner: "rules" | "llm" | "fallback";
}

/** Which role runs each kind of work. Cheap: low-risk, easy to check. Strong: high-stakes. */
export const ROLE_OF_KIND: Record<StepKind, Role> = {
  research: "cheap",
  summarize: "cheap",
  draft: "cheap",
  boilerplate: "cheap",
  polish: "cheap",
  general: "cheap",
  architecture: "strong",
  core_logic: "strong",
  review: "strong",
};

/** Typical output size per kind (tokens). Priors for the switching rule; the benchmark should recalibrate them. */
const EXPECTED_TOKENS: Record<StepKind, number> = {
  research: 700,
  summarize: 600,
  draft: 900,
  boilerplate: 2200,
  polish: 800,
  architecture: 500,
  core_logic: 1500,
  review: 450,
  general: 800,
};

const VERB_KIND: Record<string, StepKind> = {
  research: "research", investigate: "research", find: "research", gather: "research", compare: "research", list: "research",
  brainstorm: "research", explore: "research", survey: "research", identify: "research", analyze: "research", analyse: "research",
  summarize: "summarize", summarise: "summarize", condense: "summarize", recap: "summarize",
  plan: "architecture", design: "architecture", architect: "architecture", outline: "architecture", structure: "architecture",
  build: "boilerplate", create: "boilerplate", implement: "boilerplate", code: "boilerplate", develop: "boilerplate", make: "boilerplate",
  scaffold: "boilerplate", generate: "boilerplate",
  write: "draft", draft: "draft", compose: "draft", produce: "draft",
  review: "review", audit: "review", critique: "review", verify: "review", evaluate: "review",
  polish: "polish", refine: "polish", edit: "polish", rewrite: "polish", proofread: "polish", format: "polish", tidy: "polish", improve: "polish",
};
const VERBS = Object.keys(VERB_KIND).sort((a, b) => b.length - a.length).join("|");
const CORE = /\b(algorithm|authentication|authorization|auth|oauth|login|payments?|billing|security|encryption|crypto|concurrency|race condition|business logic|core logic|database schema|migrations?)\b/i;
const CODE_OBJ = /\b(html|css|javascript|typescript|python|code|script|function|component|landing page|website|web ?page|page|app|api|class|module|ui|layout|template)\b/i;
const MAX_STEPS = 6;

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const clean = (s: string) => s.replace(/\s+/g, " ").replace(/^[\s,;:.\-–—]+|[\s,;:.]+$/g, "").trim();
const POLITE = /^(?:(?:please|kindly)\s+|(?:can|could|would) you\s+|i (?:need|want) you to\s+|help me\s+(?:to\s+)?|let's\s+|first(?:ly)?,?\s+)+/i;

/** The kind of work a piece of text asks for. Order matters: the first verb wins, then the object can refine it. */
export function classify(text: string): StepKind {
  const m = new RegExp(`\\b(${VERBS})\\b`, "i").exec(text);
  let kind: StepKind = m ? VERB_KIND[m[1]!.toLowerCase()]! : "general";
  if ((kind === "boilerplate" || kind === "draft" || kind === "general") && CORE.test(text)) kind = "core_logic";
  else if (kind === "draft" && CODE_OBJ.test(text) && !/\b(summary|essay|report|email|post|article|memo)\b/i.test(text)) kind = "boilerplate";
  return kind;
}

/** Rough size of what a step will write. Hints in the text scale the prior. */
export function expectedTokens(kind: StepKind, text: string): number {
  const words = /(\d{2,4})[- ]?words?\b/i.exec(text);
  if (words) return Math.round(Number(words[1]) * 1.4);
  let n = EXPECTED_TOKENS[kind];
  if (/\b(one[- ]page|short|brief|quick|concise|tl;?dr|few (?:sentences|bullets|lines)|in (?:one|two|three|a few) sentences?)\b/i.test(text)) n *= 0.5;
  if (/\b(full|complete|detailed|comprehensive|entire|whole|thorough)\b/i.test(text)) n *= 1.6;
  return Math.max(120, Math.round(n));
}

const stepOf = (text: string, kind?: StepKind): PlanStep => {
  const t = clean(text);
  const k = kind ?? classify(t);
  return { title: cap(t.length > 90 ? t.slice(0, 87).trimEnd() + "…" : t), kind: k, role: ROLE_OF_KIND[k], expectedOutTokens: expectedTokens(k, t) };
};

/** "1. research X\n2. write Y" */
function splitList(t: string): PlanStep[] | null {
  const items = [...t.matchAll(/^\s*(?:\d+[.)]|[-*•])\s+(.+?)\s*$/gm)].map((m) => m[1]!);
  return items.length >= 2 ? items.map((x) => stepOf(x)) : null;
}

/** "plan, build and review a small landing page" -> three steps sharing one object. */
function splitVerbList(t: string): PlanStep[] | null {
  const first = (t.split(/\n/)[0] ?? "").replace(POLITE, "");
  const re = new RegExp(`^((?:${VERBS})(?:\\s*(?:,\\s*(?:and then|and|then|&)?|and then|and|then|&)\\s*(?:${VERBS}))+)\\b\\s*(.*)$`, "i");
  const m = re.exec(first);
  if (!m) return null;
  const verbs = m[1]!.match(new RegExp(`\\b(${VERBS})\\b`, "gi")) ?? [];
  if (verbs.length < 2) return null;
  const object = clean(m[2] ?? "");
  return verbs.map((v) => {
    let kind = VERB_KIND[v.toLowerCase()]!;
    if ((kind === "boilerplate" || kind === "draft") && CORE.test(object)) kind = "core_logic";
    else if (kind === "draft" && CODE_OBJ.test(object)) kind = "boilerplate";
    return stepOf(`${v} ${object}`, kind);
  });
}

/** "research X, write Y, then review it" */
function splitConnectors(t: string): PlanStep[] | null {
  const flat = t.replace(/\s*\n+\s*/g, " ").replace(POLITE, "");
  const parts = flat
    .split(new RegExp(`(?:,\\s*)?\\b(?:and then|then|after that|afterwards|next|finally|lastly|followed by)\\b,?\\s*|;\\s*|,\\s*(?=(?:and\\s+)?(?:${VERBS})\\b)|\\.\\s+(?=[A-Z])`, "i"))
    .map(clean)
    .filter(Boolean);
  const merged: string[] = [];
  for (const p of parts) {
    const hasVerb = new RegExp(`\\b(${VERBS})\\b`, "i").test(p);
    if (!hasVerb && merged.length) merged[merged.length - 1] += " " + p; // glue object-only fragments to the previous step
    else merged.push(p.replace(/^and\s+/i, ""));
  }
  return merged.length >= 2 ? merged.map((x) => stepOf(x)) : null;
}

/** Splits one request into ordered steps with a rule per kind. Deterministic, free, and never throws. */
export function planRules(text: string): Plan {
  const t = (text ?? "").trim();
  let steps = splitList(t) ?? splitVerbList(t) ?? splitConnectors(t);
  if (!steps) steps = [stepOf(t.split(/\n/)[0] || "Answer")];
  if (steps.length > MAX_STEPS) {
    const head = steps.slice(0, MAX_STEPS - 1);
    const tail = steps.slice(MAX_STEPS - 1);
    head.push({ ...tail[tail.length - 1]!, title: tail[tail.length - 1]!.title });
    steps = head;
  }
  return { steps, planner: "rules" };
}

/** Used when planning itself fails: one step, so the request still gets answered exactly as before. */
export function fallbackPlan(text: string, planner: Plan["planner"] = "fallback"): Plan {
  const t = clean((text ?? "").split(/\n/)[0] || "Answer");
  return { steps: [{ title: cap(t.length > 90 ? t.slice(0, 87).trimEnd() + "…" : t), kind: "general", role: "cheap", expectedOutTokens: EXPECTED_TOKENS.general }], planner };
}

// ---------- LLM planner ----------

const PLANNER_TIMEOUT_MS = 4000;
const PLANNER_MAX_INPUT_CHARS = 4000;
const PLANNER_SYSTEM =
  "You plan how to answer a user request. Reply with ONLY compact JSON, no prose, no code fences:\n" +
  '{"mode":"direct"|"split","difficulty":"easy"|"hard","steps":[{"title":"<=8 words","difficulty":"easy"|"hard","needs_prior":true|false}]}\n' +
  'Use "direct" (one model call) for anything a single answer handles well: questions, short tasks, chat. ' +
  'Use "split" only when the request clearly has 2+ separate pieces of work in order; at most ' + MAX_STEPS + " steps. " +
  '"hard" = subtle reasoning, security, core logic, architecture or review; "easy" = research, summaries, drafting, boilerplate, formatting. ' +
  '"needs_prior" is false when a step can be done without reading earlier steps\' output. For "direct", omit steps and set difficulty.';

const isDifficulty = (v: unknown): v is "easy" | "hard" => v === "easy" || v === "hard";

function llmStep(title: string, hard: boolean, needsPrior: boolean): PlanStep {
  const base = stepOf(title);
  // The model decides the role; the verb rules only supply a kind label and a size prior.
  const kind: StepKind = hard ? (ROLE_OF_KIND[base.kind] === "strong" ? base.kind : "core_logic") : ROLE_OF_KIND[base.kind] === "cheap" ? base.kind : "general";
  return { ...base, kind, role: hard ? "strong" : "cheap", expectedOutTokens: expectedTokens(kind, title), needsPrior };
}

/** Parses the planner model's reply. Tolerates code fences and surrounding text; returns null for anything unusable. */
export function parsePlanJSON(raw: string, userText: string): Plan | null {
  const m = /\{[\s\S]*\}/.exec(String(raw ?? "").replace(/```(?:json)?/gi, ""));
  if (!m) return null;
  let j: any;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;
  if (j.mode === "direct") {
    if (!isDifficulty(j.difficulty)) return null;
    const hard = j.difficulty === "hard";
    const t = clean((userText ?? "").split(/\n/)[0] || "Answer");
    const step = llmStep(t, hard, false);
    return { steps: [{ ...step, kind: hard ? step.kind : "general", expectedOutTokens: EXPECTED_TOKENS[hard ? step.kind : "general"] }], planner: "llm" };
  }
  if (j.mode !== "split" || !Array.isArray(j.steps)) return null;
  const steps: PlanStep[] = [];
  for (const s of j.steps) {
    if (!s || typeof s.title !== "string" || !clean(s.title) || !isDifficulty(s.difficulty)) return null;
    steps.push(llmStep(clean(s.title), s.difficulty === "hard", s.needs_prior !== false));
  }
  if (steps.length < 2) return null; // "split" into one piece is just direct; let the rules decide
  steps[0]!.needsPrior = false;
  return { steps: steps.slice(0, MAX_STEPS), planner: "llm" };
}

/**
 * Asks the cheap model to plan. Never throws: on timeout, error or unusable JSON it returns the rules plan.
 * The planner call's tokens are small (<= 400 out) and are not part of the per-step cost trace.
 */
export async function planLLM(text: string, cheap: Provider, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Plan> {
  const t = (text ?? "").trim();
  if (!t || cheap.handlesSimulatedFailure) return planRules(t);
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? PLANNER_TIMEOUT_MS);
  try {
    let out = "";
    const run = (async () => {
      for await (const d of cheap.stream(
        { messages: [{ role: "system", content: PLANNER_SYSTEM }, { role: "user", content: t.slice(0, PLANNER_MAX_INPUT_CHARS) }], max_tokens: 512, temperature: 0, reasoning_effort: "low", stream: true },
        { signal: ac.signal },
      )) {
        out += d;
        if (out.length > 4000) break;
      }
    })();
    // Race the abort too: a provider that ignores the signal must not hold the request up.
    await Promise.race([run, new Promise<never>((_, rej) => ac.signal.addEventListener("abort", () => rej(new Error("planner timeout")), { once: true }))]);
    return parsePlanJSON(out, t) ?? planRules(t);
  } catch {
    return planRules(t);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
