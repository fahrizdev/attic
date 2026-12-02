# Attic

A small OpenAI-compatible proxy that splits a prompt into steps, runs easy steps on a local **Ollama** model ($0) and hard ones on **Groq**, and, if a model fails mid-answer, continues the **same SSE connection** on the next tier. Groq and Ollama are the only supported providers.

Tiers are ordered cheapest to strongest (any number). Detects stalls, errors, dropped streams and repetition loops. Handoffs land on a word boundary.

## Prerequisites

- **Bun 1.4+** (tested on 1.4.4); install from https://bun.sh, check with `bun --version`.
- **Ollama** (optional, local $0 tier): install from https://ollama.com, start the app (or `ollama serve`), then pull a model, e.g. `ollama pull llama3.2`.
- **Groq API key** (optional, hosted strong tier): https://console.groq.com/keys.
- Neither is needed to try it: with no config Attic runs on mock providers.

## Run

```bash
bun install                                  # includes Electron (~100 MB) for the desktop app
ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install  # proxy + web UI only: skips the Electron download
bun run start          # chat at http://127.0.0.1:3000/, inspector at /inspector, API at /v1
PORT=3001 bun start    # if 3000 is taken (another dev server, or a running Attic)
bun run verify         # typecheck + tests, offline, no network
bun run bench          # writes BENCHMARK.md
bun run app            # desktop app (needs the Electron binary); picks a free port itself
```

The server binds `127.0.0.1` only and prints the address it actually bound. `http://127.0.0.1:<port>` and `http://localhost:<port>` both work in a browser; other hostnames and cross-origin pages are refused (403). For SDKs and scripts use `127.0.0.1`: some clients resolve `localhost` to IPv6 `::1` first, where nothing listens.

**Ports:** `bun start` uses `PORT` (default 3000) and exits with a one-line fix if it is taken. The desktop app tries 3000 and otherwise picks a free port; Settings (the **Models** button in the chat, or **Settings** in the inspector) shows the exact `base_url`.

With no config, Attic runs on **mock providers** (no keys, $0). To use real models, copy `.env.example` to `.env` (gitignored) and fill it in:

```bash
ATTIC_ALLOW_REAL=1
ATTIC_TIERS=groq:openai/gpt-oss-20b,groq:openai/gpt-oss-120b   # cheapest first, any number of tiers
GROQ_API_KEY=...
ATTIC_DB=attic.db                       # request log (SQLite)
# optional: ATTIC_PRICES="model=in/out,..."  (USD per million tokens)
```

Tier format is `provider:model`. Supported providers: **`groq`** (hosted) and **`ollama`** (local). Any other provider name is refused at startup with a clear error.
Groq needs `ATTIC_ALLOW_REAL=1` and `GROQ_API_KEY`. Ollama needs neither; point it at your server with `OLLAMA_HOST` (the variable Ollama itself reads; `127.0.0.1:11434` by default). `OLLAMA_URL` still works but is deprecated. Ollama models are priced at $0.

## Use

Point any OpenAI-compatible client at `http://127.0.0.1:3000/v1` (your `PORT`; the desktop app shows its port in Settings). Open `http://127.0.0.1:3000/` for the chat and `/inspector` for the dashboard
(live playground, handoff highlighting, estimated savings, request log).

```bash
# force the cheapest tier to die after 12 tokens; the next tier finishes the answer
curl -N http://127.0.0.1:3000/v1/chat/completions -H 'content-type: application/json' \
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
Trade-off: JSON-mode answers are not streamed; a streaming client receives the whole answer as one chunk. `response_format` is forwarded to Groq and Ollama (OpenAI-style APIs).

## Limitations (tested, not hand-waved)

- **One model cannot resume another's internal state.** Continuation is a best-effort prompt. With real models expect style drift or an occasional awkward seam. The mock fallback is scripted, so tests prove the plumbing, not real continuation quality.
- Overlap trimming only catches repeats of the **tail** of delivered text (word-level). A fallback that restarts from the beginning is not detected (there's a test documenting this).
- Single-word overlaps under 4 characters are kept, since they're likely legitimate.
- Text already sent can't be retracted; Attic only appends.
- Fallback recovery adds buffering latency (~60 chars) on top of the fallback's own time to first token. See `BENCHMARK.md`.
- Responses carry no OpenAI `usage` block (costs are in the inspector and `/api/stats`), and `n > 1` is not implemented.

## Layout

```
src/index.ts          Hono app, SSE layer, provider selection
src/router.ts         failover loop, overlap trimming, timing
src/streamMonitor.ts  stall/first-token timeouts, SSE fetch helper
src/providers/        mock.ts (default), groq + ollama (OpenAI-compatible); gemini.ts, anthropic.ts kept but not wired
src/types.ts          shared types, continuation prompt
router.test.ts        bun:test suite (bun run verify = typecheck + all tests)     bench.ts  benchmarks
```


## Step mode (one prompt, several models)

Send `x-attic-mode: steps` (the chat does) and Attic plans the request into steps, picks a model per step, and streams one answer.
- **Models:** the cheap model is your first tier and the strong model your last (`ATTIC_TIERS`, or Settings in the app). Nothing overrides that choice. `roles.json` (or `ATTIC_ROLES_FILE`) only tunes switching, the gate and context; an old `roles` block in it is ignored with a warning.
- **Planner:** rules, not a model: numbered lists, "then/finally", "plan, build and review X". Research, drafts, boilerplate and polish go to cheap; architecture, core logic and review go to strong.
- **Switching rule:** strong steps always run on the strong model. Moving down to cheap happens only if the step is expected to write more than 1,500 tokens, when prices and context size are known, only if the cheap model (re-reading the context included) is actually cheaper than staying; with unknown context, only if it is 2x+ cheaper per output token; otherwise it stays, because each switch re-sends the whole context at full price (no cache carries across models).
- **Decision log:** every step is stored (step, model, reason, tokens, cost, latency): `GET /api/decisions` (add `?format=jsonl` for training data).
- **Context diet:** each step is sent the task, a one-line recap of older steps, and the previous step's output (long ones keep their start and end), not the whole transcript. `context.mode: "full"` in `roles.json` restores the old behavior. Measured with reported tokens on a synthetic 6-step run: 56% fewer input tokens than re-sending everything; 4 steps: 40%. On a short live Groq run the saving was 8-18% on the last step, because outputs were small.
- **"Worth routing?" gate:** before running a multi-step plan, Attic predicts the cost routed vs one call to the strong model. If the price gap is under 2x, the strong model is free (local), or the predicted saving after re-sending context is under 15%, the whole task runs on the strong model (the baseline, so it never costs more) and the chat says why. Tune in `roles.json` (`gate`).
- **Rate limits and empty answers:** HTTP 429/503/529 are retried with backoff (honoring the provider's wait, capped per wait and per request, shown in the status line). An empty answer is treated as a failure and retried or handed off. If a step still can't produce output the request ends with an explicit error, never a blank step.
- **Known limits:** each step re-reads earlier work, so input tokens grow per step (less with the diet). The gate's prediction uses planner priors and a rough prompt-size estimate; real costs always come from reported tokens. On Groq's free tier gpt-oss-120b is capped at 8,000 tokens per minute and gpt-oss-20b can stop at a length limit mid-answer; both were seen in live runs. gpt-oss-20b vs 120b is exactly a 2x gap: it clears the price check, but on short tasks the predicted saving is often under 15%, so the gate may still run everything on the strong model. An all-Ollama ladder never routes (nothing to save).

## Desktop app (macOS)

- **Install:** download [Attic-mac.dmg](https://github.com/fahrizdev/attic/releases/latest/download/Attic-mac.dmg) from the latest GitHub release, open it and drag Attic into Applications. Or one line: `curl -fsSL https://raw.githubusercontent.com/fahrizdev/attic/main/install.sh | bash`. Full first-launch steps, including macOS Sequoia's **Open Anyway**: [MAC_INSTALL.md](MAC_INSTALL.md).
- `bun run app` runs it from source; `bun run app:smoke` is a headless check.
- **Release build:** `bun run dist` builds a universal (Apple Silicon + Intel), ad-hoc-signed `release/Attic-mac.dmg` and `release/Attic-mac.zip`; `bun run dist:verify` checks them. Pushing a `v*` tag runs `.github/workflows/release.yml`, which builds, verifies and attaches both files to a GitHub Release. Pre-release checks: [MAC_TEST_CHECKLIST.md](MAC_TEST_CHECKLIST.md).
- The app is **not signed or notarized** (free beta, ad-hoc signature only), so macOS blocks the first launch; see MAC_INSTALL.md. Requires macOS 13+.
- The app starts the proxy on `127.0.0.1`, port 3000 if free, otherwise a free port. Settings shows the `base_url` to use. Keys are encrypted with the macOS Keychain (`safeStorage`).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Attic can't start: port 3000 is already in use` | Stop the other process (`lsof -i :3000`) or run `PORT=3001 bun start`. |
| `groq needs GROQ_API_KEY` at startup | Set `GROQ_API_KEY` in `.env`, or use only `ollama:` tiers. |
| `Hosted providers requested but ATTIC_ALLOW_REAL=1 is not set` | Add `ATTIC_ALLOW_REAL=1` to `.env` to allow billed calls. |
| `can't reach Ollama at http://127.0.0.1:11434` | Start the Ollama app or `ollama serve`; set `OLLAMA_HOST` if it runs elsewhere. |
| `<model> isn't installed in Ollama` | `ollama pull <model>` (`ollama list` shows what's installed). |
| `Groq rejected the API key` (HTTP 401) | Create a new key at console.groq.com/keys and update `GROQ_API_KEY` (or Settings in the app). |
| Chat says `Can't reach the Attic server` | The proxy stopped; re-run `bun start` (desktop app: quit and reopen). |
| `bun install` is slow or fails downloading Electron | `ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install` if you only need the proxy. |

## Guided setup (chat window)

The first-run card walks through three steps, each checked by `POST /api/setup-check` on the local proxy (disabled in demo mode):
1. **Ollama:** host (`OLLAMA_HOST`, default `127.0.0.1:11434`) and a model; checks the server answers and the model is in `/api/tags`. Failures say what to do (`ollama serve`, `ollama pull <model>`, fix the host).
2. **Groq:** API key and strong model; checks Groq accepts the key and lists the model. The key is used only for the check and never echoed. In a browser, an empty key checks the proxy's `GROQ_API_KEY`.
3. **Sample run:** in the desktop app, saves the ladder (Ollama first, Groq last) and sends a multi-step sample prompt. In a browser it prints the `ATTIC_TIERS=... bun start` line to restart with (never containing a key) and runs the sample on whatever the server runs now.

Either step can be skipped (Groq-only or Ollama-only ladders), or use mock mode.

## Routing runs (dashboard)

The dashboard's **Routing runs** panel shows real multi-step requests from the local log: each step's model and target (Ollama · local · $0 or Groq · cloud), why it was picked, retries (count, reason, which model finished it), tokens, cost and time. A receipt appears only when every call reported usage, every model has a listed price and a baseline price exists; otherwise it says why there is none. The baseline is an estimate (that model was never run). With no runs it shows an empty state. **Show a sample** displays one clearly bannered illustrative run; it is never mixed with your data.

## Marketing site + waitlist (Vercel)

`site/` is a static page; `api/waitlist.ts` is a single Bun function. `vercel.json` sets `framework: null`, `bunVersion: "1.x"`, `outputDirectory: "site"` and `buildCommand: "bun run build:web"` (bundles the function as a check). `.vercelignore` keeps `.env*`, `src/`, `app/`, tests and local databases out of the upload.

Deploy: import the repo in Vercel, or from a linked checkout run `bunx vercel --prod`. Then set one environment variable:

```bash
WAITLIST_WEBHOOK_URL=https://...   # any https endpoint that accepts a JSON POST {email, source, createdAt}
```

Without it the form honestly answers "isn't accepting signups right now" (503) and nothing is stored. Signups are "saved" only when the webhook answers 2xx. The email is never logged; bots that fill the hidden `website` field get a 200 and nothing is forwarded. Preview locally: `python3 -m http.server 3060 --directory site` (the form then reports that signups aren't accepted, since there's no function).
