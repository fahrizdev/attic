# Research: what could speed Attic up (checked 2026-11-20)

Rule followed: licenses were read from the repos (GitHub license API or the raw LICENSE file) before anything below was rated. **No code from any project was copied or added as a dependency.** Ideas only.

| Project | What it does | License (checked) | How Attic could use it | Saves time this week? |
|---|---|---|---|---|
| [RouteLLM](https://github.com/lm-sys/RouteLLM) (LMSYS, last push 2024-08) | Trained classifiers that route each prompt to a strong or weak model; OpenAI-compatible server. | Apache-2.0 | Idea: calibrate a cost/quality threshold. It routes per prompt, not per step, needs Python and trained weights. | No. Different shape from our per-step planner. |
| [FrugalGPT](https://github.com/stanford-futuredata/FrugalGPT) (paper + code) | Cascades models cheapest-first with a learned scorer that decides whether to accept an answer. | Apache-2.0 | Idea behind item 4's weak-output check: score, accept or escalate. We already have the cascade. | No. A learned scorer is out of scope; rule-based checks first. |
| [RouterBench](https://github.com/withmartian/routerbench) (2024) | 405k pre-computed outcomes for 11 older models; measures routers on cost vs quality. | MIT | Method only: report quality vs cost, include a "best single model" baseline. Data is for models and prices we don't use. | No (data), yes (method, already adopted). |
| [LLMRouterBench](https://github.com/ynulihao/LLMRouterBench) ([paper, Jan 2026](https://arxiv.org/abs/2601.07206)) | 400k+ instances, 21 datasets, 33 models. Finding: several published routers, including a commercial one, do not beat the best single model. | MIT | Strongest argument for our "worth routing?" gate and for always benchmarking against a single-model baseline. | Idea only, already used in the gate design. |
| [TwinRouterBench](https://github.com/CommonstackAI/TwinRouterBench) (2026) | Step-level routing benchmark for agent workloads; logistic router trained on step labels. | Apache-2.0 | Closest prior art to per-step routing. Read for how it labels steps and charges re-read cost. | No. Reading only. |
| AgentRouter ([arXiv 2609.22951](https://arxiv.org/abs/2609.22951), ICML 2026) | Small per-step classifier over four model tiers; reports ~72% lower cost at under 3% quality loss (authors' benchmarks, Feb 2026 prices). | Paper only; no code license found | Validates the idea; numbers are not ours to quote. | No. |
| [LiteLLM](https://github.com/BerriAI/litellm) price file `model_prices_and_context_window.json` | Community-maintained price/context table for most models. | MIT outside `litellm/enterprise/` (read from LICENSE). The data file's own license was not stated separately. | Cross-check for model IDs and for a price we have not verified. Third-party, can lag providers, so it never replaces our raw-page-verified book. | Marginal. Our book already has the four providers we support. |
| [promptfoo](https://github.com/promptfoo/promptfoo) | Eval harness: test cases, rubric/LLM-judge assertions, any HTTP endpoint as a provider, result viewer. | MIT | Could run the item 7 benchmark against our proxy with assertions and caching. Run via `bunx` (not a project dependency). Check its telemetry setting before first use. | Maybe, for item 7. Our own Bun script is ~150 lines already; decide when the Gemini key arrives. |
| [Langfuse](https://github.com/langfuse/langfuse) | Hosted/self-hosted tracing, evals, prompt management. | MIT outside `ee/` directories | Our SQLite decision log already covers what we need. Self-hosting needs Postgres and ClickHouse. | No. Too heavy. |
| MCP connectors / Claude skills | Not investigated beyond noting that nothing on this week's list needs one. | n/a | n/a | No. |

## What I am borrowing (ideas, not code)
1. **A single-model baseline must always be in the comparison** (RouterBench, LLMRouterBench). Already how Attic computes savings.
2. **A gate before routing**: if routing cannot beat the single model after re-read cost, do not route (LLMRouterBench's finding). Built as the "worth routing?" gate.
3. **Accept-or-escalate on a quality check** (FrugalGPT). Built as rule-based checks (empty, too short, truncated, looping, failed schema) in item 4. No learned scorer.

## Open items
- Verify promptfoo's telemetry opt-out and a safe install path before using it for item 7.
- Confirm LiteLLM's price-file license by asking the maintainers or reading its repo notice if we ever copy values from it.
