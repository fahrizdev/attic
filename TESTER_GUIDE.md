# Attic tester guide

Thanks for testing. Attic is a local, OpenAI-compatible proxy: it splits one prompt into steps, runs easy steps on a local Ollama model ($0) and hard ones on Groq, and shows a per-step trace and cost receipt. It runs on your machine; there's no Attic server and no account.

Time needed: about 15 minutes. Supported providers: **Groq** and **Ollama** only.

## 1. Install

**Mac app (Apple Silicon or Intel, macOS 13+):** download [Attic-mac.dmg](https://github.com/fahrizdev/attic/releases/latest/download/Attic-mac.dmg), open it and drag Attic into Applications. The build is unsigned, so macOS blocks the first launch: follow [MAC_INSTALL.md](MAC_INSTALL.md) (on macOS 15+ it's System Settings > Privacy & Security > **Open Anyway**; right-click > Open only works on macOS 13/14). Or in one line: `curl -fsSL https://raw.githubusercontent.com/fahrizdev/attic/main/install.sh | bash`. Settings walks you through Ollama or a Groq key and shows the `base_url`; skip to section 3.

**From source:** you need [Bun](https://bun.sh) 1.4+ (`bun --version`). Then, in the repo:

```bash
ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install   # proxy + web UI; skips the ~100 MB Electron download
bun run verify                                # optional: typecheck + tests, offline
```

Pick at least one provider:
- **Ollama (local, $0):** install from https://ollama.com, start it, then `ollama pull llama3.2`. For an Ollama-only ladder pull a second, larger model too (e.g. `ollama pull qwen2.5:7b`).
- **Groq (cloud):** create a key at https://console.groq.com/keys. Never paste it into an issue, a screenshot or a feedback form.

## 2. Start Attic

Pick the line that matches what you have. Put the key in `.env` (copy `.env.example`; it's gitignored) or export it in your shell.

```bash
# Ollama + Groq (recommended: shows real routing between $0 and paid steps)
GROQ_API_KEY=gsk_... ATTIC_ALLOW_REAL=1 ATTIC_TIERS=ollama:llama3.2,groq:openai/gpt-oss-120b bun start

# Groq only
GROQ_API_KEY=gsk_... ATTIC_ALLOW_REAL=1 ATTIC_TIERS=groq:openai/gpt-oss-20b,groq:openai/gpt-oss-120b bun start

# Ollama only (no key; everything is $0, so Attic won't split tasks)
ATTIC_TIERS=ollama:llama3.2,ollama:qwen2.5:7b bun start

# No providers at all: mock models, to check the UI
bun start
```

Attic prints the address it bound, e.g. `Attic listening on http://127.0.0.1:3000`. If port 3000 is taken it tells you to use another one: `PORT=3001 bun start`. Use whatever port it prints in every step below.

Or skip the env vars: open `http://127.0.0.1:3000/` and follow the 3-step setup card (Ollama, Groq, sample run).

## 3. Point an OpenAI-compatible client at Attic

Base URL: `http://127.0.0.1:3000/v1`. Use `127.0.0.1` in code: some clients resolve `localhost` to IPv6, where Attic doesn't listen. The client's API key is ignored; Attic uses its own.

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:3000/v1", api_key="unused")
r = client.chat.completions.create(model="any", messages=[{"role": "user", "content": "Explain HTTP caching in two sentences."}])
print(r.choices[0].message.content)
```

```bash
curl -N http://127.0.0.1:3000/v1/chat/completions -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"hi"}],"stream":true}'
```

Plain clients get cheapest-first failover. Step routing (one prompt split across models) is turned on by the header `x-attic-mode: steps`, which the chat window sends for you.

## 4. Run a multi-step prompt

Open `http://127.0.0.1:3000/` (chat) and send:

> Research three ways to cache API responses, then write a short summary, then review it for mistakes.

Or from a terminal:

```bash
curl -N http://127.0.0.1:3000/v1/chat/completions -H 'content-type: application/json' -H 'x-attic-mode: steps' \
  -d '{"messages":[{"role":"user","content":"Research three ways to cache API responses, then write a short summary, then review it for mistakes."}],"stream":true}'
```

Then open `http://127.0.0.1:3000/inspector` and look at **Routing runs**: each step's model, why it was picked, retries, tokens, time, cost, and the receipt.

To watch a failover on purpose, add `"simulateFailAfterTokens":12` to the JSON body of a non-step request.

## 5. Capture what happened

Save these to attach to your feedback (they contain no keys; check for anything private in your own prompts first):

```bash
curl -s http://127.0.0.1:3000/health > attic-health.json
curl -s http://127.0.0.1:3000/api/stats > attic-stats.json
curl -s "http://127.0.0.1:3000/api/decisions?format=jsonl" > attic-decisions.jsonl
```

Also note: OS and chip (e.g. macOS 15, M2), `bun --version`, which ladder you ran, how long setup took, and a screenshot of the Routing runs receipt.

## 6. Five questions

1. **Setup:** How long did it take from clone to first routed answer, and where did you get stuck or have to guess?
2. **Trust:** Looking at the trace and receipt, do you believe the per-step model, cost and latency numbers? What made you doubt any of them?
3. **Routing quality:** Did any step that ran on the cheap model give an answer you wouldn't accept? Which step, and what was wrong?
4. **Fit:** Would you point a real project at Attic? What's the one thing that stops you today?
5. **Value:** Which matters more to you: lower cost, the failover, or the per-step receipt? Why?

## If something breaks

The README's Troubleshooting table covers the common errors (busy port, Ollama not running, model not pulled, bad Groq key). If it isn't listed, send the terminal output from `bun start` plus the files from step 5.
