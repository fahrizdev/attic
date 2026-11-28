import { ProviderError } from "./types.ts";

export interface MonitorOptions {
  /** Max wait for the first token. */
  firstTokenTimeoutMs: number;
  /** Max gap between tokens after the first. */
  stallTimeoutMs: number;
  /** Aborts the upstream request when the monitor gives up or the consumer stops. */
  controller: AbortController;
}

export const DEFAULT_STALL_MS = 800;
export const DEFAULT_FIRST_TOKEN_MS = 5000;

/**
 * Wraps an upstream text stream. Yields deltas; throws ProviderError on
 * stall / first-token timeout; normalizes unknown errors to "connection".
 * Always aborts the upstream when finished, failed, or closed early.
 */
export async function* monitor(
  source: AsyncIterable<string>,
  { firstTokenTimeoutMs, stallTimeoutMs, controller }: MonitorOptions,
): AsyncGenerator<string> {
  const it = source[Symbol.asyncIterator]();
  let first = true;
  try {
    while (true) {
      const limit = first ? firstTokenTimeoutMs : stallTimeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), limit);
      });
      let next: IteratorResult<string> | "timeout";
      try {
        next = await Promise.race([it.next(), timeout]);
      } catch (err) {
        throw toProviderError(err);
      } finally {
        clearTimeout(timer);
      }
      if (next === "timeout") {
        throw first
          ? new ProviderError("timeout", `no first token within ${limit}ms`)
          : new ProviderError("stall", `no token for ${limit}ms`);
      }
      if (next.done) return;
      first = false;
      yield next.value;
    }
  } finally {
    controller.abort();
    // Don't await: a stalled upstream may never settle. Abort + best-effort close.
    void Promise.resolve(it.return?.()).catch(() => {});
  }
}

/**
 * POST and parse an SSE response into data payload strings. Maps HTTP errors and
 * network failures to ProviderError. Used by the real (opt-in) provider adapters.
 */
export async function* fetchSSE(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): AsyncGenerator<string> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal });
  } catch (err) {
    if (signal.aborted) return;
    throw new ProviderError("connection", err instanceof Error ? err.message : String(err));
  }
  if (!res.ok || !res.body) {
    const body = (await res.text().catch(() => "")).replace(/\s+/g, " ");
    const detail = body.slice(0, 300);
    throw new ProviderError("http", `HTTP ${res.status}${detail ? `: ${detail}` : ""}`, res.status, retryAfterMs(res.headers, body));
  }
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
        const data = raw
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data) yield data;
      }
    }
  } catch (err) {
    if (signal.aborted) return;
    throw new ProviderError("connection", err instanceof Error ? err.message : String(err));
  }
}

/**
 * How long a provider asked us to wait, in ms, or undefined. Reads the Retry-After header (seconds or a date),
 * then phrases like "try again in 19.32s" / "in 250ms" / "in 2m3s" in the error body (Groq words it this way).
 */
export function retryAfterMs(headers: Headers | undefined, body = ""): number | undefined {
  const ms = headers?.get("retry-after-ms");
  if (ms && /^\d+(\.\d+)?$/.test(ms)) return Math.round(Number(ms));
  const h = headers?.get("retry-after");
  if (h) {
    if (/^\d+(\.\d+)?$/.test(h)) return Math.round(Number(h) * 1000);
    const t = Date.parse(h);
    if (!Number.isNaN(t)) return Math.max(0, t - Date.now());
  }
  const m = /try again in\s+(?:(\d+(?:\.\d+)?)\s*m(?!s))?\s*(?:(\d+(?:\.\d+)?)\s*(ms|s))?/i.exec(body);
  if (m && (m[1] || m[2])) {
    const min = m[1] ? Number(m[1]) * 60_000 : 0;
    const rest = m[2] ? Number(m[2]) * (m[3]!.toLowerCase() === "ms" ? 1 : 1000) : 0;
    return Math.round(min + rest);
  }
  return undefined;
}

function toProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  return new ProviderError("connection", msg);
}
