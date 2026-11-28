# Attic

A small OpenAI-compatible proxy that streams from a primary model (Gemini) and, if it fails mid-answer, continues the **same SSE connection** with a fallback (Claude).

Tiers are ordered cheapest to strongest (any number). Detects stalls, errors, dropped streams and repetition loops. Handoffs land on a word boundary.

## Run

```bash
bun install
bun run start          # http://localhost:3000  (PORT to change) -> dashboard at /
bun run test           # offline, no network
bun run typecheck
bun run bench          # writes BENCHMARK.md
```

With no config, Attic runs on **mock providers** (no keys, $0). To use real models, set these in `.env` (gitignored):

```bash
ATTIC_ALLOW_REAL=1
ATTIC_TIERS=groq:openai/gpt-oss-20b,groq:openai/gpt-oss-120b   # cheapest first, any number of tiers
GROQ_API_KEY=...
ATTIC_DB=attic.db                       # request log (SQLite)
# optional: ATTIC_PRICES="model=in/out,..."  (USD per million tokens)
```

Tier format is `provider:model`. Providers: `groq`, `gemini`, `cerebras`, `anthropic` (plus `ollama` for local testing). OpenAI and xAI models are not supported yet.
Hosted providers need `ATTIC_ALLOW_REAL=1`. Only Groq has been run against the real API; the others are untested.

## Use

Point any OpenAI-compatible client at `http://localhost:3000/v1`. Open `http://localhost:3000/` for the dashboard
(live playground, handoff highlighting, estimated savings, request log).

```bash
# force the cheapest tier to die after 12 tokens; the next tier finishes the answer
curl -N localhost:3000/v1/chat/completions -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"hi"}],"stream":true,"simulateFailAfterTokens":12}'
```

Stream chunks carry an extra `attic: {tier, model}` field (ignored by OpenAI clients). `GET /api/stats`, `GET /api/requests`, `GET /health`.
Cost is computed from the token counts each provider **reports** (reasoning tokens included) at its listed price. The savings baseline is an **estimate**: the strongest model on your keys at its listed price, assuming it would use the same token counts. A call with no reported usage is shown as unknown, never as a saving.

## How failover works

1. Primary streams through a monitor: **800 ms max gap between tokens**, separate **5 s first-token timeout** (real models often exceed 800 ms to first token).
2. Every delta is appended to `accumulatedText` and forwarded.
3. On HTTP error, connection failure, stall, or a stream that ends without a completion marker, the primary is aborted and the fallback is started with the original messages plus the delivered text and an instruction to continue.
4. The fallback's first ~60 chars are buffered so repeated words and filler ("Sure, continuing:") can be trimmed before the client sees them.
5. Attic emits exactly one final `finish_reason: "stop"` chunk and one `[DONE]`. If the fallback also fails, the client gets the partial text, one `error` event, and `[DONE]` (no `stop`).
6. Client disconnect aborts whichever upstream is active; no failover is attempted.

## What counts as a failure

Checked on every tier while it streams (cheap, no extra model calls):

| Signal | Detail |
|---|---|
| Stall / first-token timeout | 800 ms gap between tokens; 5 s to first token |
| Connection error, HTTP error, stream ends without a finish signal | any provider failure |
| Truncation | provider stopped at its length limit and the client set no `max_tokens` (a stop at the client's own `max_tokens` is expected, not a failure) |
| Repetition loop | the same 15-200 char chunk 3x in a row |
| Repeated sentences | same 30+ char sentence 3x in the last ~1500 chars, or a 40+ char sentence twice in a row |
| Garbled output | 3+ replacement characters, or one character repeated 40+ times (separators and digits excluded) |

Not escalated, on purpose: **refusals** (it would turn Attic into a way to shop models until one stops refusing) and **wrong answers** (no judge model yet).

## JSON mode

If the request has `response_format` of `json_object` or `json_schema`, Attic **buffers** each tier's answer and verifies it before sending anything:
valid JSON (an object for `json_object`), and for `json_schema` a light check of top-level `type`, `required` keys and property `type`s (not a full JSON Schema validator).
Invalid output is discarded and the next tier starts fresh (broken JSON can't be "continued"). If every tier fails you get a 502 (or an SSE `error` event), never malformed JSON.
Trade-off: JSON-mode answers are not streamed; a streaming client receives the whole answer as one chunk. `response_format` is forwarded to Groq, Cerebras and Ollama (OpenAI-style APIs).

## Limitations (tested, not hand-waved)

- **Claude cannot resume Gemini's state.** Continuation is a best-effort prompt. With real models expect style drift or an occasional awkward seam. The mock fallback is scripted, so tests prove the plumbing, not real continuation quality.
- Overlap trimming only catches repeats of the **tail** of delivered text (word-level). A fallback that restarts from the beginning is not detected (there's a test documenting this).
- Single-word overlaps under 4 characters are kept, since they're likely legitimate.
- Text already sent can't be retracted; Attic only appends.
- Fallback recovery adds buffering latency (~60 chars) on top of the fallback's own time to first token. See `BENCHMARK.md`.
- Token usage and `n > 1` are not implemented.

## Older notes: connecting paid providers

Both adapters use plain `fetch`; no SDKs. They require **all** of:

```bash
# put these in .env (gitignored; Bun loads it automatically)
ATTIC_ALLOW_REAL=1
ATTIC_PRIMARY=gemini     GEMINI_API_KEY=...     GEMINI_MODEL=<model id>
ATTIC_FALLBACK=anthropic ANTHROPIC_API_KEY=...  ANTHROPIC_MODEL=<model id>
```

Without `ATTIC_ALLOW_REAL=1`, startup refuses. Check current model IDs and free-tier terms in each provider's docs first; Gemini for Education and Claude Pro do not necessarily include API access. Verify the adapters with one tiny request before relying on them.

## Layout

```
src/index.ts          Hono app, SSE layer, provider selection
src/router.ts         failover loop, overlap trimming, timing
src/streamMonitor.ts  stall/first-token timeouts, SSE fetch helper
src/providers/        mock.ts (default), gemini.ts, anthropic.ts
src/types.ts          shared types, continuation prompt
router.test.ts        bun:test suite (bun run verify = typecheck + all tests)     bench.ts  benchmarks
```


## Step mode (one prompt, several models)

Send `x-attic-mode: steps` (the chat does) and Attic plans the request into steps, picks a model per step, and streams one answer.
- **Roles:** `roles.json` says which model is `cheap` and which is `strong` (`provider:model`). Edit two lines to swap models. `ATTIC_ROLES_FILE` points at another file.
- **Planner:** rules, not a model: numbered lists, "then/finally", "plan, build and review X". Research, drafts, boilerplate and polish go to cheap; architecture, core logic and review go to strong.
- **Switching rule:** strong steps always run on the strong model. Moving down to cheap happens only if the step is expected to write more than 1,500 tokens, or the cheap model is 3x+ cheaper per output token; otherwise it stays, because each switch re-sends the whole context at full price (no cache carries across models).
- **Decision log:** every step is stored (step, model, reason, tokens, cost, latency): `GET /api/decisions` (add `?format=jsonl` for training data).
- **Context diet:** each step is sent the task, a one-line recap of older steps, and the previous step's output (long ones keep their start and end), not the whole transcript. `context.mode: "full"` in `roles.json` restores the old behavior. Measured with reported tokens on a synthetic 6-step run: 56% fewer input tokens than re-sending everything; 4 steps: 40%. On a short live Groq run the saving was 8-18% on the last step, because outputs were small.
- **"Worth routing?" gate:** before running a multi-step plan, Attic predicts the cost routed vs one call to the strong model. If the price gap is under 3x, or the predicted saving after re-sending context is under 15%, the whole task runs on the strong model (the baseline, so it never costs more) and the chat says why. Tune in `roles.json` (`gate`).
- **Rate limits and empty answers:** HTTP 429/503/529 are retried with backoff (honoring the provider's wait, capped per wait and per request, shown in the status line). An empty answer is treated as a failure and retried or handed off. If a step still can't produce output the request ends with an explicit error, never a blank step.
- **Known limits:** each step re-reads earlier work, so input tokens grow per step (less with the diet). The gate's prediction uses planner priors and a rough prompt-size estimate; real costs always come from reported tokens. On Groq's free tier gpt-oss-120b is capped at 8,000 tokens per minute and gpt-oss-20b can stop at a length limit mid-answer; both were seen in live runs. With only a 2x price gap (gpt-oss-20b vs 120b) the gate runs everything on the strong model.
