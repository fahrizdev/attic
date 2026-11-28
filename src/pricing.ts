import type { Pricing, TierUsage, Usage } from "./types.ts";

export interface PriceEntry {
  pricing: Pricing;
  /** Official page the numbers came from. */
  source: string;
  /** Date the page was read (YYYY-MM-DD). */
  accessed: string;
  /**
   * "summarized": read through a summarizing fetch, not spot-checked against the raw page.
   * "verified": a human or a raw-page read confirmed it. Savings CLAIMS must only use "verified" entries.
   */
  status: "summarized" | "verified";
  /** Last day (YYYY-MM-DD, UTC) these numbers apply. After it the entry is dropped from KNOWN_PRICES (cost becomes "no price", not a wrong number). */
  validThrough?: string;
  note?: string;
}

const GROQ = "https://console.groq.com/docs/models";
const GEMINI = "https://aistudio.google.com/docs/pricing";
const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const D = "2026-11-20";

/**
 * USD per million tokens, Standard tier, text. Every entry cites its page and access date.
 * "verified" = the numbers were read out of the provider's RAW page text (downloaded, tags stripped, searched),
 * not a summary. Entries with a price tier carry `validUpToInputTokens`: above it, reportedCostUSD returns null
 * rather than a wrong number. Override per run with ATTIC_PRICES="model=in/out,..." (override entries have no
 * source and are never claim-grade).
 * Not included on purpose, because they could not be verified from the raw page on 2026-11-20:
 *  - OpenAI: the page's tables have short/long-context columns that didn't parse reliably; the old gpt-5-nano
 *    entry was NOT on the page at all and was removed.
 *  - xAI: the old grok-4.3 entry was not on the models page (it lists grok-4.7); long-context tier unchecked.
 *  - DeepSeek (peak/off-peak pricing by UTC hour, not modeled yet).
 */
export const PRICE_BOOK: Record<string, PriceEntry> = {
  "openai/gpt-oss-20b": { pricing: { inPerM: 0.075, outPerM: 0.3 }, source: GROQ, accessed: D, status: "verified", note: "Groq. Cached-input rate not found (unknown, not zero)." },
  "openai/gpt-oss-120b": { pricing: { inPerM: 0.15, outPerM: 0.6 }, source: GROQ, accessed: D, status: "verified", note: "Groq. Cached-input rate not found." },
  "gemini-3.5-flash-lite": { pricing: { inPerM: 0.3, outPerM: 2.5, cachedInPerM: 0.03 }, source: GEMINI, accessed: D, status: "verified", note: "Free tier exists; free-tier content is used to improve Google products. Cache storage billed separately per hour." },
  "gemini-3.8-flash": { pricing: { inPerM: 0.75, outPerM: 3.75, cachedInPerM: 0.075 }, source: GEMINI, accessed: D, status: "verified", validThrough: "2026-12-31", note: "Rate valid through 2026-12-31; doubles on 2027-01-01 (1.50/7.50, cached 0.15)." },
  "claude-haiku-5-5": { pricing: { inPerM: 0.1, outPerM: 0.5, cachedInPerM: 0.01, cacheWritePerM: 0.125, validUpToInputTokens: 100_000 }, source: ANTHROPIC, accessed: D, status: "verified", note: "Prompts over 100k tokens bill 0.50/2.50 (not modeled). Cache write shown is the 5-minute rate." },
  "claude-sonnet-5-5": { pricing: { inPerM: 2, outPerM: 10, cachedInPerM: 0.1, cacheWritePerM: 2.5 }, source: ANTHROPIC, accessed: D, status: "verified", note: "Cache write shown is the 5-minute rate (1-hour: 4.00)." },
  "claude-opus-5-5": { pricing: { inPerM: 4, outPerM: 20, cachedInPerM: 0.2, cacheWritePerM: 5 }, source: ANTHROPIC, accessed: D, status: "verified", note: "Cache write shown is the 5-minute rate (1-hour: 8.00)." },
  "claude-fable-5-2": { pricing: { inPerM: 8, outPerM: 40, cachedInPerM: 0.2, cacheWritePerM: 10 }, source: ANTHROPIC, accessed: D, status: "verified", note: "Cache write shown is the 5-minute rate (1-hour: 16.00)." },
};

/**
 * Illustrative prices for the keyless demo pair (`mock:cheap` / `mock:strong`, ATTIC_MOCK_ROLES=1). NOT any real
 * model's price. Anything costed from these must be labeled "mock prices, not real" and is never claim-grade.
 */
export const MOCK_PRICES = {
  illustrative: true as const,
  cheap: { inPerM: 0.1, outPerM: 0.4 } satisfies Pricing,
  strong: { inPerM: 3, outPerM: 15 } satisfies Pricing,
};

/** Flat view for the router and dashboard. */
export function activePrices(now: Date = new Date()): Record<string, Pricing> {
  const today = now.toISOString().slice(0, 10);
  return Object.fromEntries(
    Object.entries(PRICE_BOOK)
      .filter(([, e]) => !e.validThrough || today <= e.validThrough)
      .map(([model, e]) => [model, e.pricing]),
  );
}
export const KNOWN_PRICES: Record<string, Pricing> = activePrices();

export function parsePricing(spec: string): Pricing | undefined {
  const m = /^\s*([\d.]+)\s*\/\s*([\d.]+)\s*$/.exec(spec);
  return m ? { inPerM: Number(m[1]), outPerM: Number(m[2]) } : undefined;
}

export function priceTable(env: Record<string, string | undefined>): Record<string, Pricing> {
  const table = { ...KNOWN_PRICES };
  for (const part of (env.ATTIC_PRICES ?? "").split(",")) {
    const i = part.lastIndexOf("=");
    if (i < 0) continue;
    const p = parsePricing(part.slice(i + 1));
    if (p) table[part.slice(0, i).trim()] = p;
  }
  return table;
}

/**
 * Cost from provider-REPORTED usage (not estimated). Cached reads and cache writes use their own rates
 * when the price entry has them. Output includes reasoning tokens (providers bill them as output;
 * adapters normalize this, see Usage).
 * Returns null if there is no price or no reported usage, so callers can't turn a missing number into fake savings.
 */
export function reportedCostUSD(p: Pricing | undefined, u: Usage | undefined): number | null {
  if (!p || !u) return null;
  if (p.validUpToInputTokens !== undefined && u.inputTokens > p.validUpToInputTokens) return null; // other price tier
  const cachedRead = u.cachedReadTokens ?? 0;
  const cacheWrite = u.cacheWriteTokens ?? 0;
  const fresh = Math.max(0, u.inputTokens - cachedRead - cacheWrite);
  return (
    (fresh * p.inPerM +
      cachedRead * (p.cachedInPerM ?? p.inPerM) +
      cacheWrite * (p.cacheWritePerM ?? p.inPerM) +
      u.outputTokens * p.outPerM) /
    1e6
  );
}

export interface RunCost {
  /** Sum over the tiers that have both a price and reported usage. null if no tier could be costed. */
  costUSD: number | null;
  /** True only if EVERY tier that ran was costed. When false, costUSD is a lower bound (a tier that failed
   *  mid-stream often reports no usage, but the provider still bills it). */
  complete: boolean;
  uncostedTiers: number;
  /** Provider-reported sums over all tiers that reported. */
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

/** What one routed request actually cost, from reported tokens at each tier's own price. */
export function runCost(tierUsage: TierUsage[], tierPricing: (Pricing | undefined)[]): RunCost {
  let cost = 0;
  let costed = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  for (const u of tierUsage) {
    if (u.reported) {
      inputTokens += u.reported.inputTokens;
      outputTokens += u.reported.outputTokens;
      reasoningTokens += u.reported.reasoningTokens ?? 0;
    }
    const c = reportedCostUSD(tierPricing[u.tier], u.reported);
    if (c !== null) {
      cost += c;
      costed++;
    }
  }
  return {
    costUSD: costed ? cost : null,
    complete: tierUsage.length > 0 && costed === tierUsage.length,
    uncostedTiers: tierUsage.length - costed,
    inputTokens,
    outputTokens,
    reasoningTokens,
  };
}

/**
 * ESTIMATED cost had the strongest model answered alone, at its listed price. We did not run it, so:
 *  - input tokens = what the first tier reported for the prompt (another tokenizer may count differently),
 *  - output tokens = what the tiers whose text reached the user reported (the strongest model might write
 *    more or fewer, and reason more or less),
 *  - cache discounts are ignored.
 * null if the top model has no price or any needed usage is missing.
 */
export function baselineCostUSD(top: Pricing | undefined, tierUsage: TierUsage[]): number | null {
  const first = tierUsage[0]?.reported;
  if (!top || !first) return null;
  let output = 0;
  for (const u of tierUsage) {
    if (u.delivered === false) continue; // discarded (e.g. invalid JSON): never reached the user
    if (!u.reported) return null;
    output += u.reported.outputTokens;
  }
  return reportedCostUSD(top, { inputTokens: first.inputTokens, outputTokens: output });
}
