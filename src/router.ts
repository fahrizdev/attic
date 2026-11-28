import { DEFAULT_DETECTORS, detect, type Detector } from "./detectors.ts";
import { DEFAULT_INJECT_AFTER, injectFailure } from "./inject.ts";
import { monitor } from "./streamMonitor.ts";
import { verifierFor } from "./verify.ts";
import {
  ProviderError,
  type ChatRequest,
  type Provider,
  type RouteEvent,
  type RouteEventInput,
  type RouteResult,
  type TierUsage,
  type Timing,
  type Usage,
} from "./types.ts";

export interface RetryConfig {
  /** Retries per tier after a rate limit (HTTP 429/503/529) before any text arrived. Default 3. */
  maxRetries?: number;
  /** Longest single wait. If the provider asks for longer, the tier fails and the next one runs instead. Default 30 s. */
  maxWaitMs?: number;
  /** First backoff when the provider gave no wait time; doubles each retry, plus up to 20% jitter. Default 1 s. */
  baseMs?: number;
  /** Total waiting allowed across a whole request, shared by all its calls. */
  budget?: { remainingMs: number };
  /** Test hook. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      signal.removeEventListener("abort", done);
      clearTimeout(t);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

export const RETRYABLE_STATUS = new Set([429, 503, 529]);

export interface RouterConfig {
  /** Ordered cheapest -> strongest. Preferred. */
  tiers?: Provider[];
  /** Two-tier shorthand, kept for compatibility. */
  primary?: Provider;
  fallback?: Provider;
  stallMs: number;
  firstTokenMs: number;
  /** Buffer this many chars of escalated output before trimming overlap with delivered text. */
  headChars?: number;
  /** Quality checks run on each tier's own output. Defaults to the repetition-loop detector. */
  detectors?: Detector[];
  log?: (msg: string) => void;
  /** Backoff for rate limits. On by default. */
  retry?: RetryConfig;
}

export function tiersOf(cfg: Pick<RouterConfig, "tiers" | "primary" | "fallback">): Provider[] {
  if (cfg.tiers?.length) return cfg.tiers;
  if (cfg.primary && cfg.fallback) return [cfg.primary, cfg.fallback];
  throw new Error("router needs `tiers` or both `primary` and `fallback`");
}

const FILLER =
  /^\s*(?:sure|certainly|of course|okay|ok|alright)[,!.]?\s*(?:continuing|here(?:'s| is)[^:\n]*|picking up[^:\n]*)?[:,.—-]*\s*/i;

/**
 * Drop text at the start of `head` that repeats the end of `delivered`
 * (word-level overlap), and any "Sure, continuing:" style filler.
 * Limitation: only tail overlap is detected, not a restart from the beginning.
 */
export function cleanContinuation(delivered: string, head: string): string {
  let out = head.replace(FILLER, "");
  const words = [...out.matchAll(/\S+/g)];
  const tail = [...delivered.slice(-400).matchAll(/\S+/g)].map((m) => m[0]);
  const max = Math.min(words.length, tail.length, 20);
  for (let n = max; n >= 1; n--) {
    const a = tail.slice(tail.length - n);
    const b = words.slice(0, n).map((m) => m[0]);
    if (a.join(" ") !== b.join(" ")) continue;
    if (n === 1 && b[0]!.length < 4) continue; // too likely to be a legit short word
    const last = words[n - 1]!;
    out = out.slice(last.index! + last[0].length);
    break;
  }
  // Seam spacing.
  const endsWs = /\s$/.test(delivered);
  if (endsWs) out = out.replace(/^\s+/, "");
  else if (/[.!?]$/.test(delivered) && /^[A-Za-z]/.test(out)) out = " " + out;
  return out;
}

/** Makes a real provider fail after N deltas (mocks do this themselves). */
async function* failAfter(source: AsyncIterable<string>, n: number): AsyncGenerator<string> {
  let count = 0;
  for await (const d of source) {
    if (count >= n) throw new ProviderError("interrupted", `simulated failure after ${n} tokens`);
    count++;
    yield d;
  }
  if (count >= n) throw new ProviderError("interrupted", `simulated failure after ${n} tokens`);
}

export async function route(
  req: ChatRequest,
  cfg: RouterConfig,
  clientSignal: AbortSignal,
  /** `tier` is the index of the tier that produced this text (0 = cheapest). */
  emit: (delta: string, tier: number) => void,
  /** Live timeline: called synchronously for each event, in order. */
  onEvent?: (e: RouteEvent) => void,
): Promise<RouteResult> {
  const tiers = tiersOf(cfg);
  const log = cfg.log ?? (() => {});
  const detectors = cfg.detectors ?? DEFAULT_DETECTORS;
  const headChars = cfg.headChars ?? 60;
  const timing: Timing = { startedAt: performance.now(), interTokenMs: [] };
  let accumulatedText = "";
  let lastTokenAt = timing.startedAt;
  const result: RouteResult = {
    text: "",
    provider: tiers[0]!.name,
    handedOff: false,
    timing,
    tierUsage: [],
    failures: [],
    events: [],
  };

  const ev = (tier: number | undefined, e: RouteEventInput) => {
    const full = { ...e, t: Math.round((performance.now() - timing.startedAt) * 10) / 10, ...(tier !== undefined && { tier }) } as RouteEvent;
    result.events.push(full);
    onEvent?.(full);
  };

  const finish = (): RouteResult => {
    timing.totalMs = performance.now() - timing.startedAt;
    result.text = accumulatedText;
    if (clientSignal.aborted) result.aborted = true;
    ev(undefined, { type: "finish", status: result.aborted ? "aborted" : result.error ? "error" : "ok", chars: accumulatedText.length });
    return result;
  };

  // Injection (demo) only ever targets the cheapest tier.
  const injection = { fired: false };
  const openOnce = (
    p: Provider,
    tierUsage: TierUsage,
    continuation?: string,
    failAfterTokens?: number,
    inject?: ChatRequest["simulateFailure"],
  ) => {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    clientSignal.addEventListener("abort", onAbort, { once: true });
    const onUsage = (u: Usage) => {
      tierUsage.reported = u;
    };
    let src: AsyncIterable<string> = p.stream(req, { signal: controller.signal, continuation, failAfterTokens, onUsage });
    if (failAfterTokens !== undefined && !p.handlesSimulatedFailure) src = failAfter(src, failAfterTokens);
    if (inject) src = injectFailure(src, inject, controller.signal, injection);
    src = detect(src, detectors);
    const it = monitor(src, {
      controller,
      stallTimeoutMs: cfg.stallMs,
      firstTokenTimeoutMs: cfg.firstTokenMs,
    });
    return { it, dispose: () => clientSignal.removeEventListener("abort", onAbort) };
  };

  // Rate limits: wait and retry the same model before giving up on it. Only before any text arrived (after that
  // the normal handoff continues the answer), and only for HTTP 429/503/529.
  const rc = cfg.retry ?? {};
  const maxRetries = rc.maxRetries ?? 3;
  const maxWaitMs = rc.maxWaitMs ?? 30_000;
  const baseMs = rc.baseMs ?? 1000;
  const sleepFor = rc.sleep ?? defaultSleep;
  const retryWait = (err: unknown, retriesDone: number): number | null => {
    if (!(err instanceof ProviderError) || err.kind !== "http" || !RETRYABLE_STATUS.has(err.status ?? 0)) return null;
    if (retriesDone >= maxRetries) return null;
    const wait = err.retryAfterMs !== undefined ? err.retryAfterMs + 250 : baseMs * 2 ** retriesDone * (1 + Math.random() * 0.2);
    if (wait > Math.min(maxWaitMs, rc.budget ? rc.budget.remainingMs : Infinity)) return null;
    if (rc.budget) rc.budget.remainingMs -= wait;
    return Math.round(wait);
  };
  const open = (
    p: Provider,
    tierUsage: TierUsage,
    tierIdx: number,
    continuation?: string,
    failAfterTokens?: number,
    inject?: ChatRequest["simulateFailure"],
  ) => {
    let current: { dispose: () => void } | undefined;
    async function* retrying(): AsyncGenerator<string> {
      for (let retries = 0; ; retries++) {
        const h = openOnce(p, tierUsage, continuation, failAfterTokens, inject);
        current = h;
        let yielded = false;
        try {
          for await (const d of h.it) {
            yielded = true;
            yield d;
          }
          return;
        } catch (err) {
          const wait = !yielded && !clientSignal.aborted ? retryWait(err, retries) : null;
          if (wait === null) throw err;
          const reason = err instanceof ProviderError ? `HTTP ${err.status}` : "rate limit";
          ev(tierIdx, { type: "retry", attempt: retries + 1, waitMs: wait, reason });
          log(`[retry] ${p.name}${p.model ? `(${p.model})` : ""} ${reason}; waiting ${wait} ms (retry ${retries + 1}/${maxRetries})`);
          await sleepFor(wait, clientSignal);
          if (clientSignal.aborted) return;
        } finally {
          h.dispose();
        }
      }
    }
    return { it: retrying(), dispose: () => current?.dispose() };
  };

  let detectedAt = 0;

  // Structured output (JSON mode): buffer each tier's whole answer and verify it before sending anything.
  // Broken JSON can't be "continued", so a failed tier is discarded and the next tier starts fresh.
  const verify = verifierFor(req);
  if (verify) {
    for (let i = 0; i < tiers.length; i++) {
      const p = tiers[i]!;
      const next = tiers[i + 1];
      const usage: TierUsage = { tier: i, provider: p.name, model: p.model, outChars: 0 };
      result.tierUsage.push(usage);
      result.provider = p.name;
      if (i > 0) result.handedOff = true;
      ev(i, { type: "tier_start", provider: p.name, model: p.model, mode: "json" });
      if (i === 0 && req.simulateFailure) ev(i, { type: "inject", failure: req.simulateFailure.type, afterTokens: req.simulateFailure.afterTokens ?? DEFAULT_INJECT_AFTER });
      const h = open(p, usage, i, undefined, i === 0 ? req.simulateFailAfterTokens : undefined, i === 0 ? req.simulateFailure : undefined);
      let text = "";
      let problem: ProviderError | null = null;
      try {
        for await (const d of h.it) {
          if (clientSignal.aborted) return finish();
          if (!text) ev(i, { type: "first_token" });
          text += d;
          usage.outChars += d.length;
        }
        if (clientSignal.aborted) return finish();
        const bad = verify(text);
        if (bad) problem = new ProviderError("invalid_output", bad);
      } catch (err) {
        if (clientSignal.aborted) return finish();
        problem = err instanceof ProviderError ? err : new ProviderError("connection", String(err));
      } finally {
        h.dispose();
      }
      if (!problem) {
        const now = performance.now();
        timing.ttftMs ??= now - timing.startedAt;
        if (i > 0) timing.recoveryMs ??= now - detectedAt;
        accumulatedText = text;
        if (i > 0) ev(i, { type: "resumed" });
        emit(text, i);
        if (i > 0) log(`[handoff] ${p.name} produced valid output after ${i} discarded tier(s)`);
        return finish();
      }
      const injected = i === 0 && (injection.fired || req.simulateFailAfterTokens !== undefined);
      const failure = { provider: p.name, kind: problem.kind, message: problem.message + (injection.fired && i === 0 ? " [injected]" : "") };
      usage.delivered = false;
      result.failures.push(failure);
      if (!result.failure) result.failure = failure;
      ev(i, { type: "failure", kind: failure.kind, message: failure.message, ...(injected && { injected }) });
      if (next) {
        ev(i, { type: "handoff", from: i, to: i + 1, chars: 0, discarded: true });
        detectedAt = performance.now();
        timing.failoverDetectionMs ??= detectedAt - timing.startedAt;
        log(`[handoff] ${p.name} -> ${next.name} (${problem.kind}: ${problem.message}); JSON mode, discarding output and restarting`);
      } else {
        result.error = `${p.name} failed: ${problem.kind}: ${problem.message}`;
        log(`[handoff] fallback failed: ${result.error}`);
        return finish();
      }
    }
    return finish();
  }

  for (let i = 0; i < tiers.length; i++) {
    const p = tiers[i]!;
    const next = tiers[i + 1];
    const usage: TierUsage = { tier: i, provider: p.name, model: p.model, outChars: 0 };
    result.tierUsage.push(usage);
    result.provider = p.name;
    if (i > 0) result.handedOff = true;
    ev(i, { type: "tier_start", provider: p.name, model: p.model, mode: i === 0 ? "stream" : "continue" });
    if (i === 0 && req.simulateFailure) ev(i, { type: "inject", failure: req.simulateFailure.type, afterTokens: req.simulateFailure.afterTokens ?? DEFAULT_INJECT_AFTER });

    const h = open(p, usage, i, i === 0 ? undefined : accumulatedText || undefined, i === 0 ? req.simulateFailAfterTokens : undefined, i === 0 ? req.simulateFailure : undefined);
    let sawToken = false;
    let hasContent = false; // this tier produced something other than whitespace

    // Escalated tiers buffer their first chars so overlap/filler can be trimmed.
    let head = "";
    let headDone = i === 0;
    const deliver = (text: string) => {
      if (!text) return;
      const now = performance.now();
      if (i === 0) {
        if (timing.ttftMs === undefined) timing.ttftMs = now - timing.startedAt;
        else timing.interTokenMs.push(now - lastTokenAt);
      } else if (timing.recoveryMs === undefined) {
        timing.recoveryMs = now - detectedAt;
        if (timing.ttftMs === undefined) timing.ttftMs = now - timing.startedAt;
        ev(i, { type: "resumed" });
      }
      lastTokenAt = now;
      accumulatedText += text;
      emit(text, i);
    };
    // Hold back the trailing partial word so a handoff always lands on a word boundary
    // (otherwise "retrieval" + "of rows" glues into "retrievalof rows").
    let held = "";
    const send = (text: string) => {
      const buf = held + text;
      const m = /^[\s\S]*\s/.exec(buf);
      if (!m) {
        held = buf;
        return;
      }
      held = buf.slice(m[0].length);
      deliver(m[0]);
    };
    const flushHead = () => {
      headDone = true;
      send(accumulatedText ? cleanContinuation(accumulatedText, head) : head);
      head = "";
    };

    try {
      for await (const delta of h.it) {
        if (clientSignal.aborted) return finish();
        if (!sawToken) {
          sawToken = true;
          ev(i, { type: "first_token" });
        }
        usage.outChars += delta.length;
        if (!hasContent && /\S/.test(delta)) hasContent = true;
        if (headDone) send(delta);
        else {
          head += delta;
          if (head.length >= headChars) flushHead();
        }
      }
      if (clientSignal.aborted) return finish();
      if (!headDone) flushHead();
      deliver(held); // clean finish: the last word is complete
      held = "";
      // A model that answers 200 OK with nothing is a failure, not an answer: hand off, or report it.
      if (!hasContent) throw new ProviderError("empty", `${p.name}${p.model ? `(${p.model})` : ""} returned an empty answer`);
      if (i > 0) log(`[handoff] ${p.name} completed, total ${accumulatedText.length} chars`);
      return finish();
    } catch (err) {
      if (clientSignal.aborted) return finish();
      const e = err instanceof ProviderError ? err : new ProviderError("connection", String(err));
      if (!headDone) flushHead();
      if (!next) deliver(held); // nobody continues after us: don't lose the last word
      held = "";
      const injected = i === 0 && (injection.fired || req.simulateFailAfterTokens !== undefined);
      const failure = { provider: p.name, kind: e.kind, message: e.message + (injection.fired && i === 0 ? " [injected]" : "") };
      result.failures.push(failure);
      if (!result.failure) result.failure = failure;
      ev(i, { type: "failure", kind: failure.kind, message: failure.message, ...(injected && { injected }) });
      if (next) {
        ev(i, { type: "handoff", from: i, to: i + 1, chars: accumulatedText.length, discarded: false });
        detectedAt = performance.now();
        if (timing.failoverDetectionMs === undefined) timing.failoverDetectionMs = detectedAt - lastTokenAt;
        log(
          `[handoff] ${p.name} -> ${next.name} after ${accumulatedText.length} chars ` +
            `(${e.kind}: ${e.message}); detected in ${(detectedAt - lastTokenAt).toFixed(0)}ms`,
        );
      } else {
        result.error = `${p.name} failed: ${e.kind}: ${e.message}`;
        log(`[handoff] fallback failed: ${result.error}`);
        return finish();
      }
    } finally {
      h.dispose();
    }
  }
  return finish();
}
