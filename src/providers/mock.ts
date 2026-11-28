import {
  ProviderError,
  type ChatRequest,
  type Pricing,
  type Provider,
  type StreamOptions,
} from "../types.ts";

export const DEFAULT_SCRIPT =
  "The future of artificial intelligence is changing how software is developed and deployed. " +
  "Models are becoming cheaper and faster, which means teams can route simple requests to small models " +
  "and reserve larger models for hard problems. Reliability matters just as much as raw capability, " +
  "because an application that stalls halfway through an answer feels broken no matter how smart the model is. " +
  "A good routing layer hides provider outages from users and keeps the conversation flowing.";

/** What the mocks "generate" when the client asked for JSON (so demo mode can show JSON mode working). */
export const DEFAULT_JSON_SCRIPT = JSON.stringify({
  name: "database index",
  purpose: "lets the database find rows without scanning the whole table",
  example: "an index on users.email makes lookups by email fast",
});

export type MockFailure =
  | { kind: "http"; status: number }
  | { kind: "connection"; afterTokens: number }
  | { kind: "interrupted"; afterTokens: number }
  | { kind: "stall"; afterTokens: number; stallMs: number };

/**
 * Step-appropriate scripted text for demo mode. Reads "Stage i of n: title" out of the step prompt and writes
 * a block that fits the title (plan / build / review). Tokens are words, so size controls the mock "bill".
 */
export function stepScript(prompt: string, style: "cheap" | "strong"): string | undefined {
  const m = /Stage (\d+) of (\d+): ([^\n]+)/.exec(prompt);
  if (!m) return undefined;
  const title = m[3]!.trim();
  const sentence = (s: string) => s.replace(/\s+/g, " ").trim();
  if (style === "strong") {
    return sentence(
      `Decision for "${title}": keep the design small and explicit. Define the inputs, the outputs and the one rule that must never be broken, ` +
        `then list the checks that would prove it holds. Risks: unclear ownership of state, silent failures, and edge cases at the boundaries. ` +
        `Mitigation: validate early, fail loudly, and keep each piece testable on its own. This is the part where a mistake is expensive, so it is reasoned through carefully.`,
    ) + "\n\n";
  }
  const line = (n: number) => `- ${title}, item ${n}: a routine, easy-to-check piece of the work, written out in plain terms with the obvious details filled in.`;
  return Array.from({ length: 10 }, (_, i) => line(i + 1)).join("\n") + "\n\n";
}

export interface MockOptions {
  /** Illustrative price for the mock (never a real model's price). Shown as "mock prices, not real". */
  pricing?: Pricing;
  /** Write text that fits the stage named in a step prompt (cheap = long routine text, strong = short careful text). */
  stepStyle?: "cheap" | "strong";
  /** Text the mock "generates". Fallback mocks continue from the right spot in it. */
  script?: string;
  firstTokenDelayMs?: number;
  tokenDelayMs?: number;
  jitterMs?: number;
  failure?: MockFailure;
  /** When continuing, repeat the last N words of the continuation (simulates sloppy resume). */
  repeatWordsOnContinue?: number;
  /** When continuing, start with filler like "Sure, continuing: ". */
  fillerOnContinue?: string;
  /** Failure kind used for the simulateFailAfterTokens debug option. */
  simulatedFailureKind?: "connection" | "interrupted" | "stall";
}

export function tokenize(text: string): string[] {
  return text.match(/\S+\s*/g) ?? [];
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      signal.removeEventListener("abort", done);
      clearTimeout(t);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export class MockProvider implements Provider {
  handlesSimulatedFailure = true;
  pricing?: Pricing;
  constructor(
    public name: string,
    private opts: MockOptions = {},
  ) {
    if (opts.pricing) this.pricing = opts.pricing;
  }

  async *stream(req: ChatRequest, { signal, continuation, failAfterTokens, onUsage }: StreamOptions) {
    const o = this.opts;
    const wantsJson = req.response_format?.type === "json_object" || req.response_format?.type === "json_schema";
    const stepText = o.stepStyle && !wantsJson ? stepScript(req.messages.map((m) => m.content).join("\n"), o.stepStyle) : undefined;
    const script = o.script ?? stepText ?? (wantsJson ? DEFAULT_JSON_SCRIPT : DEFAULT_SCRIPT);

    let failure = o.failure;
    if (failAfterTokens !== undefined) {
      const kind = o.simulatedFailureKind ?? "connection";
      failure =
        kind === "stall"
          ? { kind, afterTokens: failAfterTokens, stallMs: 5000 }
          : { kind, afterTokens: failAfterTokens };
    }

    if (failure?.kind === "http") {
      await sleep(o.firstTokenDelayMs ?? 0, signal);
      throw new ProviderError("http", `mock ${this.name} HTTP ${failure.status}`, failure.status);
    }

    let remaining = script;
    let prefix = "";
    if (continuation) {
      if (script.startsWith(continuation)) {
        remaining = script.slice(continuation.length);
      } else {
        // Best effort: locate the tail of what was said.
        const tail = continuation.slice(-24);
        const idx = script.indexOf(tail);
        remaining = idx >= 0 ? script.slice(idx + tail.length) : script;
      }
      const words = continuation.trimEnd().split(/\s+/);
      if (o.repeatWordsOnContinue) {
        prefix += words.slice(-o.repeatWordsOnContinue).join(" ") + " ";
      }
      if (o.fillerOnContinue) prefix = o.fillerOnContinue + prefix;
      remaining = prefix + remaining.trimStart();
    }

    const tokens = tokenize(remaining);
    await sleep(o.firstTokenDelayMs ?? 0, signal);

    let sent = 0;
    // Mocks "bill" in their own tokens (one per word) so the cost path can be tested end to end. Not real tokens.
    const inputTokens = tokenize(req.messages.map((m) => m.content).join(" ") + (continuation ?? "")).length;
    try {
      for (const tok of tokens) {
        if (signal.aborted) return;
        if (failure && sent >= failure.afterTokens) {
          if (failure.kind === "connection") {
            throw new ProviderError("connection", `mock ${this.name} connection reset`);
          }
          if (failure.kind === "interrupted") {
            throw new ProviderError("interrupted", `mock ${this.name} stream ended without completion`);
          }
          await sleep(failure.stallMs, signal);
          if (signal.aborted) return;
        }
        const delay = (o.tokenDelayMs ?? 0) + (o.jitterMs ? Math.random() * o.jitterMs : 0);
        if (sent > 0 && delay > 0) await sleep(delay, signal);
        if (signal.aborted) return;
        sent++;
        yield tok;
      }
    } finally {
      onUsage?.({ inputTokens, outputTokens: sent });
    }

    // Failure scheduled beyond the end of the script still counts as a clean finish.
  }
}
