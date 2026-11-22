# AGENTS.md

Delphi is a single-user, self-hosted Perplexity-style Q&A app over Exa's `/answer` endpoint: Node 22 + Fastify + better-sqlite3 backend, vanilla HTML/CSS/JS frontend (no bundler, no build step, no frontend npm deps). `PLAN.md` is the authoritative product spec — read it before making product/design decisions.

## Commands

```bash
npm install
npm run dev      # node --watch src/server.js — dev server on 127.0.0.1:8585
npm start        # production start
npm test         # node --test (built-in runner; no jest/vitest, no extra deps)
docker compose up -d --build   # deploy (home server; binds 127.0.0.1:8585 only)
```

- Node >= 22 required (`engines` field). Tests run with plain `npm test`; there is no lint/format config.
- No `.env` in the repo — copy `.env.example` and set `EXA_API_KEY` to run against real Exa. Tests never need a key.
- Git repo (github.com/eteitaxiv/Delphi). Deploy on hel: `cd /home/gerge/docker/compose/delphi && git pull && docker compose up -d --build`. The Dockerfile uses `npm ci`, so `package-lock.json` must exist and stay in sync.

## The one hard product rule: NO MONEY UI

Never add budget, credit, balance, spend, or cost concepts anywhere — not in the GUI, API responses, DB schema, config, or logs. This is deliberate (see PLAN.md §6.5 and the 2026-09-30 product rule). Enforced in code:

- `Db.removeFinancialFields()` (src/lib/db.js) runs at every startup and strips the legacy `cost_usd` column and financial `meta` keys from existing databases.
- `test/config.test.js` and `test/exa.test.js` assert financial config fields/cost fields do **not** exist.
- Exa account/billing errors (402 etc.) must surface only as a generic "Exa could not complete this request" card — never balance/top-up details.

## Architecture

```
src/server.js            composition root: loadConfig → Db → ExaClient → registerRoutes
src/lib/config.js        hand-rolled dotenv reader + env validation (no dotenv dep)
src/lib/db.js            better-sqlite3 wrapper: schema, migrations, all queries
src/lib/exa.js           Exa /answer client: retries, SSE chunk classification, citation normalization, followups()
src/lib/routes.js        all API routes + the SSE relay
src/public/              vanilla frontend (app.js ~500 lines, served by @fastify/static)
test/                    node:test unit + integration tests (fake Exa server)
```

**The SSE relay is the core pattern.** The ask route (`POST /api/threads/:id/messages`) calls `reply.hijack()` and writes raw SSE by hand — this is intentional, not idiomatic Fastify. The server translates Exa's raw chunk shapes into its **own** event vocabulary so the frontend never parses Exa wire formats:

- `question`, `delta` (`{text}`), `citations` (`{items}`), `followups` (`{items}`), `done`, `interrupted`, `error`
- All Exa-shape knowledge is quarantined in `src/lib/exa.js` (`parseSseLine`, `classifyExaChunk`). If Exa's streaming format drifts, fix it there only.
- Frontend consumes the stream with `fetch` + `response.body.getReader()` (app.js ~line 300), parsing `event:`/`data:` blocks manually — not `EventSource`, because it's a POST.

**Flow for asking a question:** frontend `POST /api/threads` (creates thread, 201) → `POST /api/threads/:id/messages` → SSE stream. Follow-up questions in an existing thread get context composed server-side (`threadHistoryQuery` in routes.js: previous question ≤500 chars + answer ≤1500 chars prepended to the query, since Exa `/answer` is stateless).

**Agent API:** `POST /api/ask` is the non-streaming twin of the SSE ask route — one JSON in (`{question, threadId?}`), one JSON out (answer, citations with ordinals, follow-ups, and an `askFollowUp` link for the next round). Both routes share the `runExaStream` pipeline helper and the single `activeStream` mutex. No auth: the tailnet is the auth layer, same as the UI.

**Node version trap:** client-disconnect detection must hook `request.raw.socket.on('close')`, NOT `request.raw.on('close')`. On Node >= 24 `IncomingMessage` emits `'close'` when the request body is consumed (~30 ms in), which instantly aborts every ask; the socket keeps the real connection-close semantics on all versions. Docker runs Node 22 (where either works), so this only bites on newer hosts — it did, on Node 26.

**Concurrency:** a single module-level `activeStream` mutex in `registerRoutes` allows one question in flight; a second gets `409 BUSY`. Upstream fetch has a 90s timeout (`UPSTREAM_TIMEOUT_MS`) via AbortController; client disconnect aborts upstream too. On abort, the partial answer is **not** saved — the question is marked `status='interrupted'` (and interrupted questions are excluded from follow-up context in `threadHistoryForContext`).

## Backend conventions

- **ESM everywhere** (`"type": "module"`) — no `__dirname`; use `fileURLToPath(import.meta.url)` (see routes.js).
- `ExaClient` takes an injectable `fetchImpl` as its 2nd constructor arg — this is the seam for all testing (see Tests below).
- `postWithRetries`: up to 3 attempts total, retrying only 429/503/5xx and `RATE_LIMIT_EXCEEDED`/`SERVICE_OVERLOADED` tags, honoring `Retry-After`, backoff `500ms * 2^attempt`. Network failures become `ExaError` with `tag: 'NETWORK'`.
- `normalizeCitation` rejects any non-`http(s)` URL (returns `null`) — keep this guard; it blocks `javascript:` injection.
- Follow-up generation failures are swallowed silently in routes.js — nice-to-haves never raise user-facing errors.
- `requestId` from Exa is currently never captured from the stream — the `request_id` column exists but stays `null`.
- Security headers set in an `onRequest` hook in server.js; `/api/*` responses get `Cache-Control: no-store`. Fastify logger redacts auth headers.
- Limits: question body ≤ 2000 chars (`MAX_QUESTION_LENGTH`), Fastify `bodyLimit` 8192.
- The `version` string is hardcoded in server.js and passed to routes — it is NOT read from package.json, so bump both manually.

## Configuration (src/lib/config.js)

Everything lives in `.env` / Docker env vars — **there is no settings UI and there must never be one.** Precedence: `DEFAULTS < .env file < process.env`. Unknown env keys (except `npm_*` and `TZ`) produce startup warnings as typo protection. Keys: `EXA_API_KEY`, `EXA_MODEL` (enum: `exa`, `exa-fast`, `exa-pro`, `exa-research`), `SYSTEM_PROMPT`, `USER_LOCATION`, `INCLUDE_SOURCE_TEXT`, `FOLLOWUP_SUGGESTIONS`, `FOLLOWUP_MODEL`, `PORT`, `DATA_DIR`, `LOG_LEVEL`.

- An empty `EXA_API_KEY` does not crash the server: `/api/health` reports unhealthy and the ask route returns 503.
- Key validity is lazy: `keyVerified` flips only after the first real question succeeds/fails with 401 (Exa has no free ping endpoint) — persisted in the `meta` table.
- `.env` parser quirk: inline comments require a space before `#` (values are split on `' #'`).

## Database (src/lib/db.js)

- better-sqlite3 is **synchronous**; pragmas: WAL, `foreign_keys=ON`, `busy_timeout=5000`. The constructor mkdirs the data dir and self-migrates (`CREATE TABLE IF NOT EXISTS`) — no migration tooling.
- Tables: `threads`, `messages` (role CHECK `question`/`answer`; `status` only used for `'interrupted'`), `citations` (1-based `ordinal`, `UNIQUE(message_id, ordinal)`), `meta` (kv store).
- IDs are `nanoid(12)`; timestamps are ISO 8601 strings. Thread title = first 60 chars of the first question.
- Answers + citations are written atomically in one transaction only when the stream ends — never mid-stream.
- DB file lives at `$DATA_DIR/delphi.db` (host `./data` bind-mounted to `/app/data` in Docker).

## Frontend (src/public/)

- Vanilla ES module, zero dependencies, no framework, no build step — do not introduce one.
- **Light mode only, forever.** `color-scheme: light only` in styles.css; `prefers-color-scheme: dark` is deliberately ignored. The sepia palette is the identity (CSS vars in `:root`: `--paper #F7F1E5`, `--ink #4A3B2E`, `--accent #A2543F`, etc.). No pure black, no saturated hues, 1px `--line` borders instead of shadows.
- Inline `[n]` citation markers are **model behavior, not API contract** — the renderer must degrade gracefully when absent (source cards still render standalone). Regex is `\[(\d{1,2})\]`.
- All interpolated content goes through the `esc()` helper (HTML-escape) — keep it that way.
- Routing is manual: `?q=` in the URL via `history.replaceState` + `URLSearchParams`.
- Font stacks reference Fraunces/Literata, but `src/public/fonts/` is **empty** — self-hosted woff2 was planned (PLAN §6.2) and never added; current rendering falls back to system serifs.
- `fixture/` at the repo root is empty leftover scaffolding.
- **PWA**: `manifest.webmanifest` is served by an explicit route in routes.js (for the `application/manifest+json` content-type; the static plugin's MIME is not trusted). `sw.js` precaches the shell under cache name `delphi-shell-v1` — bump that name whenever shell assets change; `/api/*` and non-GET requests are never intercepted. Icons in `src/public/icons/` (192/512/180) are generated drawings of the oracle mark, not design assets.
- **Search-engine integration**: `/opensearch.xml` is a route that builds its URL template from the request host (works on any origin: localhost, tailnet). Browsers offer "add as search engine" via the `<link rel="search">` tag in index.html. The template targets `/?ask={searchTerms}`, which app.js boot **auto-submits**; `?q=` only prefills the ask box — keep the two semantics separate.

## Testing patterns

- `node:test` + `node:assert/strict`. Temp resources via `fs.mkdtempSync(path.join(os.tmpdir(), 'delphi-*'))`.
- **Never call api.exa.ai from tests.** Integration tests (test/integration.test.js) spin up a fake Exa as a plain `http` server emitting scripted SSE lines, then inject it via `new ExaClient(config, fakeFetch)` plus overriding `exa.endpoint` to `http://127.0.0.1:<port>/answer`. Follow this pattern for any new Exa-dependent coverage.
- `test/db.test.js` shows the DB-layer style: instantiate `Db` on a tmp path, exercise methods directly.

## Deployment context

- Binds `127.0.0.1:8585` only; exposed to the tailnet via `tailscale serve --bg --set-path / http://127.0.0.1:8585`. The app has **no auth of its own** — the tailnet is the auth layer. Don't add auth without checking PLAN.md §9.
- Dockerfile is multi-stage `node:22-alpine`; the build stage installs `python3 make g++` for the better-sqlite3 native build. Node is pinned deliberately — better-sqlite3 breaks on new Node majors, so upgrades are conscious decisions.
- Health: `GET /api/health` (DB writable + key present) — used by both the Docker healthcheck (`wget`) and compose.
- Update flow on the server: edit files → `docker compose up -d --build`.
