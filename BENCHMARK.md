# Attic v1 benchmark

Bun 1.4.4, darwin/arm64, 2026-11-17. Mock providers only: numbers show Attic's own overhead and failover mechanics, **not** real Gemini/Claude latency.

## 1. Proxy overhead (mock with 0ms delays, N=200, over local HTTP)

| | TTFT p50 | TTFT p95 | Total p50 | Total p95 |
|---|---|---|---|---|
| Bare SSE server (no router) | 0.07 ms | 0.12 ms | 0.08 ms | 0.14 ms |
| Attic (router + monitor) | 1.39 ms | 1.57 ms | 1.40 ms | 1.58 ms |
| **Added by Attic (p50)** | **1.32 ms** | | **1.32 ms** | |

## 2. Normal stream (mock: 100ms first token, 20ms/token, N=20)

- TTFT: p50 102.20 ms (configured 100 ms)
- Inter-token latency: mean 21.00 ms, p95 21.43 ms (configured 20 ms; timer granularity dominates)
- Total generation: p50 1676.47 ms for 76 tokens

## 3. Failover (mock Gemini fails after 10 tokens; N=20 each)

| Failure kind | Detection | Recovery (to 1st fallback token) | Client-visible seam gap | Total |
|---|---|---|---|---|
| connection reset | 0.21 ms | 189.06 ms | 189.31 ms | 967.09 ms |
| interrupted stream | 0.17 ms | 188.51 ms | 188.70 ms | 964.59 ms |
| stall (800ms rule) | 801.37 ms | 190.60 ms | 992.00 ms | 1766.09 ms |

Recovery includes the router buffering the first ~60 chars of fallback output to trim overlap, so it exceeds the fallback's own first-token delay (100 ms here). Stall detection is bounded by the 800 ms timer by design.

## 4. Memory (100 concurrent streams, each with a failover; RSS includes the load-generating client in the same process)

- RSS before: 17.8 MB, peak: 41.1 MB, after GC: 29.3 MB
- Peak delta: 23.3 MB for 100 concurrent streams (~233 KB per stream, upper bound)

