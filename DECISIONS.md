# Decisions made without asking (overnight rules)

Format: date, decision, why (safest default), how to reverse.

## 2026-11-20
1. **Research first, code second.** RESEARCH.md written before any code; no third-party code copied or added as a dependency.
2. **Git:** work stayed local; no history rewrites.

## Item 4 (rate limits and empty steps)
3. **Backoff:** retry only HTTP 429/503/529, only before any text arrived, up to 3 times per model. Wait = the provider's Retry-After (header or "try again in 19s" in the body) + 250 ms, else 1 s doubling with 20% jitter. A single wait over 30 s is not taken (the next model runs instead). One request may wait at most 90 s in total. Why: long silent waits feel like a hang; the status line shows each wait. Change: `retry` in RouterConfig, `maxWaitMs` in StepConfig.
4. **Empty answer = failure:** a model that finishes with only whitespace is treated as failed and hands off (cascade) or is retried (steps). Why: Groq's reasoning model can spend all its tokens thinking and return nothing.
5. **Step tries:** weak or empty output gets up to 3 tries (same model with a nudge, then the other model); an error gets 2 (the second resumes from any partial text). After that the request ends with an explicit error naming the step; no blank step and no dangling separator are ever shown. "Weak" = under 15 characters (configurable). No learned quality scorer yet.
6. **JSON-mode requests are never split into steps** (verified as one buffered answer).

## Context diet and "worth routing?" gate
7. **Diet is on by default** (`context.mode: "diet"`). A step sees the task, an extractive recap of older steps (first 240 characters, or "html block, N lines" for code; no model call, so it costs nothing and can't hallucinate), and the previous step's output whole up to 12,000 characters (longer ones keep their start and end). Why: input grew quadratically with steps; measured 40-56% fewer input tokens on synthetic runs. "full" is one config line away.
8. **413 "request too large"** is handled by squeezing the next try's context (halved, recap dropped) instead of retrying the same prompt.
9. **Savings from the diet are measured, not assumed:** each decision logs `ctx_sent_tokens` (reported input of its first call) and `ctx_if_full_tokens` (counterfactual: step 1's reported input plus earlier steps' reported visible output tokens = reported output minus reasoning). The counterfactual ignores small header differences, so a step can show a slightly negative saving. Live Groq result (one run each, outputs varied a lot, so cost is not comparable): last-step input 779 diet vs 954 full.
10. **Gate thresholds:** price gap (strong/cheap output price) >= 3x and predicted saving >= 15% after context re-send. When it says no, the whole task runs on the STRONG model, request untouched, which is exactly the baseline, so cost == baseline by construction (tested). Unknown prices also mean no routing. Why: "never cost more than the baseline, and say so plainly".
11. **The gate's prediction is a prediction**: prompt size from characters/4 and step output from the planner's priors. It is logged on the request (`gate_json`) so the benchmark can compare predicted and actual. It never feeds the savings numbers shown to users, which stay on reported tokens.
12. **Consequence to know:** with the current roles (gpt-oss-20b / 120b, 2x gap) the gate will always choose one model, so step switching only shows once a 3x+ pair (Gemini Flash or Haiku as cheap) is configured. To force routing for mechanics tests set `"gate": {"enabled": false}` in roles.json.

## Markdown rendering
13. **Own renderer, no dependency** (no marked/markdown-it/DOMPurify). It builds DOM nodes with textContent only, so model output can never inject HTML or scripts; raw `<b>` shows as literal text (tested). Why: CLAUDE.md says don't add dependencies without a reason, and a sanitizer would be needed with innerHTML. Covers headings, nested lists, tables (with alignment), blockquotes, rules, fenced code with a Copy button, bold/italic/inline code, https links only (Electron opens them in the browser; other schemes show as text), images shown as "[image: alt]" (never loaded). Not covered: nested blockquotes, task lists, footnotes, setext headings, indented code blocks.
14. **Model badges survive markdown:** every text piece keeps its character offset, so the badge and tint for the model that wrote it appear inside table cells, bold text and code blocks too.
15. **Mock ladder stays mock:** if the tier ladder is all mocks, roles.json is ignored, so a mock/demo config can never quietly call real (paid) models just because a key exists in `.env`. Found when the "attic-mock" preview answered from Groq in step mode.

## Item 5 (savings counter UI)
16. **Savings = baselineCostUSD - costUSD from the server summary, nothing else.** No new math, no character-count numbers. Always labeled "estimated" (the baseline is the strongest model's cost had it answered alone). Popover "How this is calculated" in the header spells out what is real (our cost) and what is estimated (the baseline).
17. **Gate chose one model -> $0 and a plain sentence.** Exact "Ran on one model: price gap too small to save" when the price ratio is the reason. Two variants so the text is never false: no listed price -> "no listed price, so no saving is claimed"; ratio fine but predicted saving under the threshold -> "predicted saving too small to be worth it". Safest default: say the true reason rather than reuse one sentence.
18. **Unknowns are left out, not zeroed.** A missing price, missing usage or incomplete cost shows "Saving unknown" on the answer and is excluded from the running total (the popover says how many). A routed answer that cost more than the baseline shows "Cost $X more", never a fake saving.
19. **Running total = the saved chat only** (localStorage keeps the last 60 messages), reset by New chat. It is not a bill or lifetime figure; the popover says so. Lifetime totals already exist on the inspector's stats band.
20. **Test reads the real code:** `savings.test.ts` extracts the `<savings>` block from chat.html and runs it, so the test can't drift from the UI. Visual check was DOM-only on the mock server (no screenshot, no live API calls).

## Step 1 (BYOK onboarding)
21. **Test connection = one 1-token streamed call** on a cheap default model per provider (groq openai/gpt-oss-20b, cerebras llama3.1-8b, gemini-2.5-flash-lite, anthropic claude-haiku-5-5), aborted after the first chunk, 10 s timeout. The probe is injectable (`createApp({probe})`) so tests never touch the network. Change: `TEST_MODELS` in `src/index.ts`.
22. **The key is used once and never stored, logged or echoed.** The route returns only `{ok, ms, error?}`; error text has the key replaced with `[key]` and is cut to 200 characters. 401/403 and 429 get plain sentences. Tested. The route is off in demo mode (403) and behind the existing loopback and Origin guards.
23. **Keys reach disk only through the existing `attic:save-settings` path** (safeStorage, encrypted). `attic:test-key` forwards the key to the local proxy and returns the same three fields; the page never reads a key back.
24. **`onboarded` flag** in the Electron config. Existing setups (flag set, or any tier or key already saved) skip the card, so nobody with a working install sees it again. The card also hides once dismissed (localStorage `attic.onboarded`).
25. **Plain-browser dev mode offers mock only**: keys there come from env, and a page must never hold one. The card shows only if some tier is a mock.
26. **"Try mock mode" = empty tiers** in Electron config (the proxy falls back to the mock ladder). Reversible in Inspector → Settings.
27. **Known limit:** saving a key does not choose the cheap/strong pair; that stays in Inspector → Settings. `openai` is omitted from the select because the proxy has no OpenAI adapter.

## Step 2 (router engine, keyless)
28. **Mock pair = `mock:cheap` / `mock:strong`, only with `ATTIC_MOCK_ROLES=1` on an all-mock ladder.** Relaxes #15 narrowly: it builds two mocks and never reads roles.json, so no paid model can be called. With any real tier in the ladder the flag is ignored. Reverse: unset the flag.
29. **Mock prices are illustrative:** cheap 0.10/0.40, strong 3.00/15.00 USD per 1M tokens (`MOCK_PRICES`, flagged `illustrative`). That is a 37x gap, so the gate passes. They are not any real model's price; every UI or doc number from them must say "mock prices, not real" and is never a claim.
30. **Scripted step text:** the mock reads `Stage i of n: title` from the step prompt. Cheap writes a long routine list, strong writes a short careful decision. This is so the demo shows the real cost shape (cheap does the bulk). Mock "tokens" are words, billed by the same reported-usage path as real models. Every step text is over the 15-character weak limit.
31. **Planner decides the pattern, not the mock:** a "design, build, review" prompt runs strong, cheap, strong via the existing rules planner and switch rule. Savings are the usual reported cost against the strongest-alone baseline, so they are an estimate on illustrative prices.

## Step 3 (live trace and receipt)
32. **Trace = pure reducer over the proxy's own events** (`traceReduce` in the `<trace>` block of chat.html): plan makes waiting rows, `step_start` running, `step_retry` counts retries, `step_end` fills tokens, cost and ms. Rows show only what providers reported; missing tokens or cost show "unreported" / "cost unknown", never 0. A gate-off run clears the plan rows, and a single row is not shown as a trace.
33. **Receipt = `receiptOf(meta, trace)`**, built from the server summary and reusing `savingsOf` for the numbers (no new math). Shown only for routed runs of 2+ steps; gate-off and single-step runs keep the one-line sentence. Unknown cost shows "Saving unknown", a routed run that cost more shows "Cost more". Per-step input tokens come from the live trace (the summary has output only), so they are blank after a reload.
34. **Honesty labels are always on the receipt:** the baseline row says "(estimate)" and the note says it is the strongest model answering alone. If any step or the baseline is a `mock*` model, `pricesIllustrative` is true and the note reads "Mock prices, not real" (#29). Derived client-side so the server shape is unchanged.
35. **`<trace>` is a marked block like `<savings>`;** `savings.test.ts` loads both from chat.html, so the tests run the real UI code.
