export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  /** Reasoning-model hint (e.g. gpt-oss on Groq). Providers send it only to models that accept it. */
  reasoning_effort?: "low" | "medium" | "high";
  /** OpenAI-style structured output request. json_object / json_schema turn on buffered verification. */
  response_format?: { type: string; json_schema?: { schema?: any } };
  /** Attic debug option: make the primary fail after N tokens. */
  simulateFailAfterTokens?: number;
  /** Attic demo option: inject a specific failure into the cheapest tier (works on any provider). */
  simulateFailure?: { type: InjectedFailure; afterTokens?: number };
}

export const INJECTED_FAILURES = ["stall", "drop", "loop", "garble", "invalid_json"] as const;
export type InjectedFailure = (typeof INJECTED_FAILURES)[number];

/** One step in a request's life, for the live timeline. `t` is ms since the request started. */
export type RouteEvent = { t: number; tier?: number } & (
  | { type: "tier_start"; provider: string; model?: string; mode: "stream" | "continue" | "json" }
  | { type: "inject"; failure: InjectedFailure; afterTokens: number }
  | { type: "first_token" }
  | { type: "failure"; kind: ErrorKind; message: string; injected?: boolean }
  | { type: "handoff"; from: number; to: number; chars: number; discarded: boolean }
  | { type: "resumed" }
  | { type: "finish"; status: "ok" | "error" | "aborted"; chars: number }
  | { type: "retry"; attempt: number; waitMs: number; reason: string }
  | { type: "gate"; pass: boolean; reason: string; predictedRoutedUSD: number | null; predictedSingleUSD: number | null; predictedSavingsPct: number | null; priceRatio: number | null }
  | { type: "step_retry"; step: number; attempt: number; reason: string }
  | { type: "plan"; planner: string; steps: { title: string; kind: string; role: string }[] }
  | { type: "step_start"; step: number; of: number; title: string; kind: string; role: string; model: string; action: "start" | "switch" | "stay"; reason: string }
  | { type: "step_end"; step: number; of: number; model: string; inputTokens: number | null; outputTokens: number | null; costUSD: number | null; ms: number }
);
export type RouteEventInput = RouteEvent extends infer E ? (E extends unknown ? Omit<E, "t"> : never) : never;

export type ErrorKind = "http" | "connection" | "stall" | "interrupted" | "timeout" | "degraded" | "truncated" | "invalid_output" | "empty";

export class ProviderError extends Error {
  constructor(
    public kind: ErrorKind,
    message: string,
    public status?: number,
    /** How long the provider asked us to wait before retrying (Retry-After header or "try again in 19s" in the body). */
    public retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/** Token counts as REPORTED by the provider (never estimated). Fields a provider doesn't report stay undefined. */
export interface Usage {
  /** TOTAL input tokens, including cachedReadTokens and cacheWriteTokens (adapters normalize this). */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache (billed at the cached rate). */
  cachedReadTokens?: number;
  /** Input tokens written to the cache (Anthropic bills these at a premium). */
  cacheWriteTokens?: number;
  /** Reasoning/thinking tokens, when reported separately (usually already inside outputTokens). */
  reasoningTokens?: number;
}

export interface StreamOptions {
  signal: AbortSignal;
  /** Called with the provider's cumulative usage whenever it reports it (latest call wins). */
  onUsage?: (u: Usage) => void;
  /** Text already delivered to the client; the provider must continue after it. */
  continuation?: string;
  /** Debug: fail after N tokens (mock providers only). */
  failAfterTokens?: number;
}

/** USD per million tokens. Estimates only: verify against the provider's price page. */
export interface Pricing {
  inPerM: number;
  outPerM: number;
  /** Rate for input tokens served from the prompt cache. Omit only if the provider has no cache discount. */
  cachedInPerM?: number;
  /** Rate for tokens written to the cache (Anthropic charges a premium). Omit if not charged separately. */
  cacheWritePerM?: number;
  /** These rates only apply up to this many total input tokens; above it the provider bills a different tier. */
  validUpToInputTokens?: number;
}

export interface Provider {
  name: string;
  /** Model id, shown in the dashboard and used for cost estimates. */
  model?: string;
  pricing?: Pricing;
  /** True if the provider itself honors StreamOptions.failAfterTokens (mocks). */
  handlesSimulatedFailure?: boolean;
  /** Yields text deltas. Must throw ProviderError on failure and stop on abort. */
  stream(req: ChatRequest, opts: StreamOptions): AsyncIterable<string>;
}

export interface Timing {
  startedAt: number;
  ttftMs?: number;
  interTokenMs: number[];
  totalMs?: number;
  /** Time from last good token (or start) to failure being detected. */
  failoverDetectionMs?: number;
  /** Time from failure detected to first fallback token. */
  recoveryMs?: number;
}

/**
 * Messages for a provider that must continue text another provider started.
 * Best effort: models cannot resume another model's internal state, so we ask
 * them to pick up after the delivered text. No assistant prefill (not supported
 * on newer Claude models).
 */
export function continuationMessages(req: ChatRequest, continuation: string): ChatMessage[] {
  return [
    ...req.messages,
    {
      role: "user",
      content:
        "Your previous reply was cut off. Here is the text delivered so far:\n\n" +
        `<delivered>${continuation}</delivered>\n\n` +
        "Continue exactly where it stops, mid-sentence if needed. Output only the continuation: " +
        "no preamble, no apology, no repeating any delivered text.",
    },
  ];
}

export interface TierUsage {
  tier: number;
  provider: string;
  model?: string;
  /** Chars this tier generated (before seam trimming). */
  outChars: number;
  /** Provider-reported token usage for this tier's call. Absent if the provider reported none (e.g. aborted early). */
  reported?: Usage;
  /** False if this tier's output was thrown away (JSON mode retry): billed, but it never reached the user. */
  delivered?: boolean;
}

export interface RouteResult {
  text: string;
  /** Every tier that ran, in order. */
  tierUsage: TierUsage[];
  /** Every failure that caused an escalation (first one is also in `failure`). */
  failures: { provider: string; kind: ErrorKind; message: string }[];
  provider: string;
  handedOff: boolean;
  /** Client disconnected before the stream finished. */
  aborted?: boolean;
  failure?: { provider: string; kind: ErrorKind; message: string };
  error?: string;
  timing: Timing;
  /** Everything that happened, in order (feeds the live timeline and the request log). */
  events: RouteEvent[];
}
