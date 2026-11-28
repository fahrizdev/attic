# Attic

Bun + TypeScript (strict). Bun, not Node/npm/pnpm.

## Commands
- Install: `bun install`
- Run proxy: `bun start` (dev/hot: `bun run dev`)
- Run proxy, no API keys: `PORT=3055 ATTIC_PRIMARY=mock ATTIC_FALLBACK=mock ATTIC_TIERS= ATTIC_DB=:memory: bun src/index.ts`
- Typecheck: `bun check`
- Test: `bun test`
- Typecheck + test: `bun run verify`
- Lint: none configured
- Desktop app: `bun run app` (smoke: `bun run app:smoke`)
- Build proxy binary: `bun run build:proxy`
- Build DMG: `bun run dist`
- Marketing site: `python3 -m http.server 3060 --directory site`

## Architecture
- Proxy/router (Bun + Hono): `src/*.ts`; entry `src/index.ts`
- Providers: `src/providers/`
- UIs served by proxy: `src/chat.html`, `src/dashboard.html`
- Tests: `*.test.ts` in repo root
- Desktop app (Electron): `app/main.cjs`, `app/preload.cjs`
- Wallpaper module: does not exist in this repo

## Hard constraints
- No new dependencies unless requested.
- Run `bun run verify` before finishing any change; report what ran.

## Product & Demo Scope
- Attic is a BYOK intra-prompt AI router (Ollama-style desktop app + local OpenAI/Anthropic-compatible proxy).
- MVP scope ONLY: BYOK key setup, 3-step intra-prompt decomposition pipeline, live per-step model/cost/latency trace, and local proxy endpoint.
- Do not build auth, cloud accounts, billing, or custom rule editors.
