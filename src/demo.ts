import type { ChatRequest } from "./types.ts";

/**
 * Public "try it" mode (ATTIC_DEMO=1). The server holds real provider keys, so anything a stranger
 * can send is capped: prompt size, output size, requests per IP, requests per day, and requests in flight.
 * Nothing here is a security boundary for the keys themselves (visitors never see them); it limits cost and abuse.
 */
export interface DemoOptions {
  /** Requests one IP may make per window. The "also time the top tier" comparison counts as a second request. */
  perIpPerWindow: number;
  windowMs: number;
  /** Requests across all visitors per UTC day. */
  dailyCap: number;
  /** Requests being routed at the same moment. */
  maxConcurrent: number;
  maxPromptChars: number;
  maxMessages: number;
  /** Hard ceiling on output tokens, applied to every request. */
  maxTokens: number;
  /** Read the client IP from X-Forwarded-For (only when a trusted proxy sets it). */
  trustProxy: boolean;
}

export const DEMO_DEFAULTS: DemoOptions = {
  perIpPerWindow: 20,
  windowMs: 10 * 60_000,
  dailyCap: 400,
  maxConcurrent: 4,
  maxPromptChars: 600,
  maxMessages: 3,
  maxTokens: 400,
  trustProxy: false,
};

export function demoOptionsFromEnv(env: Record<string, string | undefined> = process.env): DemoOptions {
  const num = (k: string, d: number) => {
    const n = Number(env[k]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
  };
  return {
    perIpPerWindow: num("ATTIC_DEMO_PER_IP", DEMO_DEFAULTS.perIpPerWindow),
    windowMs: num("ATTIC_DEMO_WINDOW_MIN", DEMO_DEFAULTS.windowMs / 60_000) * 60_000,
    dailyCap: num("ATTIC_DEMO_DAILY_CAP", DEMO_DEFAULTS.dailyCap),
    maxConcurrent: num("ATTIC_DEMO_CONCURRENT", DEMO_DEFAULTS.maxConcurrent),
    maxPromptChars: num("ATTIC_DEMO_PROMPT_CHARS", DEMO_DEFAULTS.maxPromptChars),
    maxMessages: DEMO_DEFAULTS.maxMessages,
    maxTokens: num("ATTIC_DEMO_MAX_TOKENS", DEMO_DEFAULTS.maxTokens),
    trustProxy: env.ATTIC_TRUST_PROXY === "1",
  };
}

export type Admission = { ok: true; release: () => void } | { ok: false; status: 429; message: string; retryAfterSec: number };

export class DemoGuard {
  private hits = new Map<string, number[]>();
  private day = "";
  private today = 0;
  private active = 0;

  constructor(
    readonly opts: DemoOptions,
    private now: () => number = Date.now,
  ) {}

  /** Client IP: the trusted proxy header if configured, else the socket address, else "unknown". */
  clientIp(headers: { get(name: string): string | null }, socketIp?: string): string {
    if (this.opts.trustProxy) {
      const xff = headers.get("x-forwarded-for");
      const first = xff?.split(",")[0]?.trim();
      if (first) return first;
    }
    return socketIp ?? "unknown";
  }

  /** Checks every limit; on success the caller must call release() when the request is finished. */
  admit(ip: string): Admission {
    const t = this.now();
    const dayKey = new Date(t).toISOString().slice(0, 10);
    if (dayKey !== this.day) {
      this.day = dayKey;
      this.today = 0;
    }
    if (this.today >= this.opts.dailyCap) {
      const next = Date.parse(dayKey) + 86_400_000;
      return { ok: false, status: 429, message: "The public demo hit its daily limit. Try again tomorrow, or join the waitlist.", retryAfterSec: Math.ceil((next - t) / 1000) };
    }
    const recent = (this.hits.get(ip) ?? []).filter((h) => t - h < this.opts.windowMs);
    if (recent.length >= this.opts.perIpPerWindow) {
      const wait = Math.ceil((recent[0]! + this.opts.windowMs - t) / 1000);
      this.hits.set(ip, recent);
      return { ok: false, status: 429, message: `Demo limit reached (${this.opts.perIpPerWindow} requests per ${Math.round(this.opts.windowMs / 60_000)} minutes). Try again in ${Math.ceil(wait / 60)} min.`, retryAfterSec: wait };
    }
    if (this.active >= this.opts.maxConcurrent) {
      return { ok: false, status: 429, message: "The demo is busy right now. Try again in a few seconds.", retryAfterSec: 5 };
    }
    recent.push(t);
    this.hits.set(ip, recent);
    this.today++;
    this.active++;
    if (this.hits.size > 5000) this.sweep(t);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (!released) {
          released = true;
          this.active--;
        }
      },
    };
  }

  private sweep(t: number) {
    for (const [ip, hs] of this.hits) if (hs.every((h) => t - h >= this.opts.windowMs)) this.hits.delete(ip);
  }

  /** Rejects oversized requests and clamps output length. Returns an error message, or null if fine. */
  constrain(req: ChatRequest): string | null {
    if (req.messages.length > this.opts.maxMessages) return `The demo accepts at most ${this.opts.maxMessages} messages per request.`;
    const chars = req.messages.reduce((n, m) => n + m.content.length, 0);
    if (chars > this.opts.maxPromptChars) return `The demo accepts prompts up to ${this.opts.maxPromptChars} characters (yours is ${chars}).`;
    req.max_tokens = Math.min(req.max_tokens ?? this.opts.maxTokens, this.opts.maxTokens);
    return null;
  }

  describe() {
    const { perIpPerWindow, windowMs, maxPromptChars, maxTokens } = this.opts;
    return { perIpPerWindow, windowMinutes: Math.round(windowMs / 60_000), maxPromptChars, maxTokens };
  }
}
