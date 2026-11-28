// Benchmarks against mock providers only. Zero network, zero cost.
// Run: bun bench.ts   (writes BENCHMARK.md)
import { createApp } from "./src/index.ts";
import { MockProvider, tokenize, DEFAULT_SCRIPT, type MockOptions } from "./src/providers/mock.ts";
import { route } from "./src/router.ts";

const REQ = { messages: [{ role: "user" as const, content: "hi" }], stream: true };
const N = 200;

const pct = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))]!;
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const ms = (x: number) => x.toFixed(2);

/** Read an SSE response; returns arrival times (ms since request start) of content chunks. */
async function timeStream(url: string, body: object = REQ) {
  const t0 = performance.now();
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const arrivals: number[] = [];
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const ev = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (ev.includes('"content":"') && !ev.includes('"content":""')) arrivals.push(performance.now() - t0);
    }
  }
  return { arrivals, total: performance.now() - t0 };
}

function attic(primary: MockOptions, fallback: MockOptions = {}) {
  const app = createApp({
    primary: new MockProvider("gemini", primary),
    fallback: new MockProvider("claude", fallback),
    log: () => {},
  });
  return Bun.serve({ port: 0, fetch: app.fetch });
}

/** Baseline: bare Bun server streaming the same tokens as SSE, no router/monitor. */
function baseline(opts: MockOptions) {
  const toks = tokenize(DEFAULT_SCRIPT);
  return Bun.serve({
    port: 0,
    fetch() {
      const enc = new TextEncoder();
      const body = new ReadableStream({
        async start(c) {
          for (const t of toks) {
            if (opts.tokenDelayMs) await Bun.sleep(opts.tokenDelayMs);
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`));
          }
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
}

const out: string[] = [];
const log = (s = "") => {
  console.log(s);
  out.push(s);
};

// ---------- 1. Proxy overhead (no artificial delays) ----------
async function overhead() {
  const raw = baseline({});
  const att = attic({});
  const run = async (port: number) => {
    const ttft: number[] = [];
    const total: number[] = [];
    for (let i = 0; i < 20; i++) await timeStream(`http://localhost:${port}/v1/chat/completions`); // warmup
    for (let i = 0; i < N; i++) {
      const r = await timeStream(`http://localhost:${port}/v1/chat/completions`);
      ttft.push(r.arrivals[0]!);
      total.push(r.total);
    }
    return { ttft, total };
  };
  const b = await run(raw.port!);
  const a = await run(att.port!);
  raw.stop(true);
  att.stop(true);
  log("## 1. Proxy overhead (mock with 0ms delays, N=200, over local HTTP)");
  log("");
  log("| | TTFT p50 | TTFT p95 | Total p50 | Total p95 |");
  log("|---|---|---|---|---|");
  log(`| Bare SSE server (no router) | ${ms(pct(b.ttft, 50))} ms | ${ms(pct(b.ttft, 95))} ms | ${ms(pct(b.total, 50))} ms | ${ms(pct(b.total, 95))} ms |`);
  log(`| Attic (router + monitor) | ${ms(pct(a.ttft, 50))} ms | ${ms(pct(a.ttft, 95))} ms | ${ms(pct(a.total, 50))} ms | ${ms(pct(a.total, 95))} ms |`);
  log(`| **Added by Attic (p50)** | **${ms(pct(a.ttft, 50) - pct(b.ttft, 50))} ms** | | **${ms(pct(a.total, 50) - pct(b.total, 50))} ms** | |`);
  log("");
}

// ---------- 2. Realistic latency profile ----------
async function realistic() {
  const att = attic({ firstTokenDelayMs: 100, tokenDelayMs: 20 });
  const ttft: number[] = [];
  const gaps: number[] = [];
  const total: number[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await timeStream(`http://localhost:${att.port}/v1/chat/completions`);
    ttft.push(r.arrivals[0]!);
    total.push(r.total);
    for (let j = 1; j < r.arrivals.length; j++) gaps.push(r.arrivals[j]! - r.arrivals[j - 1]!);
  }
  att.stop(true);
  log("## 2. Normal stream (mock: 100ms first token, 20ms/token, N=20)");
  log("");
  log(`- TTFT: p50 ${ms(pct(ttft, 50))} ms (configured 100 ms)`);
  log(`- Inter-token latency: mean ${ms(mean(gaps))} ms, p95 ${ms(pct(gaps, 95))} ms (configured 20 ms; timer granularity dominates)`);
  log(`- Total generation: p50 ${ms(pct(total, 50))} ms for ${tokenize(DEFAULT_SCRIPT).length} tokens`);
  log("");
}

// ---------- 3. Failover ----------
async function failover() {
  log("## 3. Failover (mock Gemini fails after 10 tokens; N=20 each)");
  log("");
  log("| Failure kind | Detection | Recovery (to 1st fallback token) | Client-visible seam gap | Total |");
  log("|---|---|---|---|---|");
  const kinds: Array<["connection" | "interrupted" | "stall", string]> = [
    ["connection", "connection reset"],
    ["interrupted", "interrupted stream"],
    ["stall", "stall (800ms rule)"],
  ];
  for (const [kind, label] of kinds) {
    const det: number[] = [];
    const rec: number[] = [];
    const seam: number[] = [];
    const tot: number[] = [];
    const n = kind === "stall" ? 10 : 20;
    for (let i = 0; i < n; i++) {
      const primary = new MockProvider("gemini", { firstTokenDelayMs: 50, tokenDelayMs: 10, simulatedFailureKind: kind });
      const fb = new MockProvider("claude", { firstTokenDelayMs: 100, tokenDelayMs: 10 });
      const arrivals: number[] = [];
      const t0 = performance.now();
      const res = await route(
        { ...REQ, simulateFailAfterTokens: 10 },
        { primary, fallback: fb, stallMs: 800, firstTokenMs: 5000 },
        new AbortController().signal,
        () => arrivals.push(performance.now() - t0),
      );
      det.push(res.timing.failoverDetectionMs!);
      rec.push(res.timing.recoveryMs!);
      seam.push(arrivals[10]! - arrivals[9]!);
      tot.push(res.timing.totalMs!);
    }
    log(`| ${label} | ${ms(mean(det))} ms | ${ms(mean(rec))} ms | ${ms(mean(seam))} ms | ${ms(mean(tot))} ms |`);
  }
  log("");
  log("Recovery includes the router buffering the first ~60 chars of fallback output to trim overlap, so it exceeds the fallback's own first-token delay (100 ms here). Stall detection is bounded by the 800 ms timer by design.");
  log("");
}

// ---------- 4. Memory ----------
async function memory() {
  const att = attic({ tokenDelayMs: 5 });
  Bun.gc(true);
  const before = process.memoryUsage().rss;
  const C = 100;
  const peaks: number[] = [];
  const timer = setInterval(() => peaks.push(process.memoryUsage().rss), 20);
  await Promise.all(Array.from({ length: C }, () => timeStream(`http://localhost:${att.port}/v1/chat/completions`, { ...REQ, simulateFailAfterTokens: 20 })));
  clearInterval(timer);
  att.stop(true);
  Bun.gc(true);
  const after = process.memoryUsage().rss;
  log("## 4. Memory (100 concurrent streams, each with a failover; RSS includes the load-generating client in the same process)");
  log("");
  log(`- RSS before: ${(before / 1e6).toFixed(1)} MB, peak: ${(Math.max(...peaks) / 1e6).toFixed(1)} MB, after GC: ${(after / 1e6).toFixed(1)} MB`);
  log(`- Peak delta: ${((Math.max(...peaks) - before) / 1e6).toFixed(1)} MB for ${C} concurrent streams (~${((Math.max(...peaks) - before) / C / 1e3).toFixed(0)} KB per stream, upper bound)`);
  log("");
}

log("# Attic v1 benchmark");
log("");
log(`Bun ${Bun.version}, ${process.platform}/${process.arch}, ${new Date().toISOString().slice(0, 10)}. Mock providers only: numbers show Attic's own overhead and failover mechanics, **not** real Gemini/Claude latency.`);
log("");
await overhead();
await realistic();
await failover();
await memory();
await Bun.write(new URL("./BENCHMARK.md", import.meta.url), out.join("\n") + "\n");
console.log("\nWrote BENCHMARK.md");
