# Sprint 3: setup errors, launch polish, external testing

Goal: a developer who has never seen Attic can install it, connect Groq and/or Ollama, run a multi-step prompt, and read a trustworthy per-step trace and cost receipt, without asking us for help.

## Done (verified with `bun run verify`: typecheck + 329 tests, 0 failures)

### Setup and errors
- [x] Provider errors rewritten into next steps: start Ollama / `ollama serve`, `ollama pull <model>`, fix `OLLAMA_HOST`, check `GROQ_API_KEY` (401). Retry rules unchanged (`errors.test.ts`).
- [x] Busy port: one-line `PORT=<n> bun start` hint instead of a stack trace; invalid `PORT` rejected; startup prints the address actually bound.
- [x] Missing `GROQ_API_KEY` / `ATTIC_ALLOW_REAL` errors say how to fix them.
- [x] Chat, setup check and inspector say "Can't reach the Attic server at <host>" instead of "Failed to fetch".
- [x] Browser setup step 3 keeps a non-default port in the restart line (`PORT=3001 ATTIC_TIERS=... bun start`), so the restart lands on the page you're on.

### Host and port consistency
- [x] Canonical client address is `http://127.0.0.1:<port>/v1` everywhere (README, site, desktop Settings, startup log). `localhost` is documented as working in browsers; SDKs are told to prefer `127.0.0.1` (IPv6 `::1` pitfall).
- [x] Dynamic port documented: `bun start` uses `PORT` (default 3000); the desktop app uses 3000 or a free port and shows the `base_url` in Settings.
- [x] Smoke-checked on a mock proxy: `/health` is 200 on both `127.0.0.1` and `localhost`; foreign `Origin` and foreign `Host` are 403; busy port prints the hint.

### Site and docs
- [x] Link previews (`og:url`, `og:image`, `twitter:image`) point at `https://attic-pi.vercel.app`; tests guard against `attic-site.vercel.app` coming back.
- [x] Site copy: `127.0.0.1:3000` default with a "port may differ" note; DMG limits stated (unsigned, Apple Silicon only, first-launch confirmation). No Intel or signed-build promises.
- [x] README: prerequisites, port/host notes, desktop app + DMG section, troubleshooting table, `bunx vercel --prod`, clarified "no `usage` block / no `n > 1`".
- [x] `.env.example` tracked (`!.env.example`); `.env`, `.env.local` and all other `.env*` ignored by git and by `.vercelignore`.
- [x] `TESTER_GUIDE.md` for external developers.

## Remaining: needs a human, a real browser, or another machine

### Deploy
- [ ] `bunx vercel --prod` from a linked checkout; set `WAITLIST_WEBHOOK_URL` in the Vercel project first.
- [ ] After deploy: paste `https://attic-pi.vercel.app` into the LinkedIn Post Inspector and X/Slack to confirm the preview card shows `og.png`.
- [ ] Submit a real email on the live form; confirm it reaches the webhook and the page says "You're on the list".

### Real-browser UI/UX review (desktop width and ~375px mobile)
For each item: Chrome and Safari, both `http://127.0.0.1:3000` and `http://localhost:3000`.
- [ ] Onboarding card: Ollama check (running / stopped / model missing), Groq check (good key / bad key / skipped), mock mode, step 3 restart line.
- [ ] Live trace: step rows fill in while streaming; retry and handoff rows read clearly; model badges land on the right text.
- [ ] Cost receipts: per-answer receipt and "Saving unknown" case; Routing runs receipt vs "no receipt because…" text.
- [ ] Empty states: fresh DB in chat, inspector request log ("No requests yet."), Routing runs ("No multi-step runs yet."), Show a sample banner.
- [ ] Error paths: stop the proxy mid-session and confirm the "Can't reach the Attic server" copy in chat, setup and inspector.
- [ ] Marketing site at 375px: nav scroll, preview table, savings estimator, workflow tabs, waitlist form, no horizontal scroll.
- [ ] Keyboard and reduced motion: tab order, focus rings, workflow tab arrows, `prefers-reduced-motion`.

### Off-machine testing
- [ ] Clean Mac (no Bun, no Ollama): follow `TESTER_GUIDE.md` verbatim; note every place you had to guess.
- [ ] Desktop DMG on a second Apple Silicon Mac: install, Gatekeeper "Open", first-run setup, port shown in Settings with 3000 busy.
- [ ] Linux or Intel Mac: proxy only (`bun start`), not the DMG.

### External developer feedback
- [ ] 5+ developers run `TESTER_GUIDE.md` with Groq and/or Ollama.
- [ ] Collect: setup time, OS/chip, ladder used, `/api/stats` and `/api/decisions?format=jsonl` output, and answers to the 5 questions.
- [ ] Triage into: setup blockers, trust issues (receipts, trace), routing quality, requests outside MVP scope (park those).
