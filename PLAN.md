# PLAN — "Delphi": a self-hosted, Exa-powered Q&A web app

> A GUI-first, Perplexity-style question-and-answer app for one user (Muratcan), running in Docker
> on the home server ("pi"), reachable only over Tailscale. Sepia and faded pastels. Light mode
> forever. No settings screens — everything lives in `.env`.
>
> **Product rule (2026-09-30): no budget, credit, balance, or spend UI.** Do not add money
> counters anywhere. Exa account status belongs to dashboard.exa.ai, not Delphi.
>
> **Status (2026-09-30): v1 shipped.** Milestones M1–M8 are complete, plus the post-plan
> rounds listed in §13 (design detail passes, PWA, OpenSearch, citation UX, scroll fix).
> The next round of development is **R2, specified in §11**: search/reasoning modes,
> per-question filters, and requestId capture.

---

## 1. Vision

The app opens directly into a **large, centered question box** with the placeholder "Ask
anything". You type a question and press Enter. Delphi asks Exa's `/answer` endpoint, which
searches the web and writes a cited answer in one call. The answer streams in token by token;
inline `[1]`-style markers become clickable footnote chips; sources render as a row of citation
cards (favicon, title, domain, date); and the sidebar keeps every past question so you can reopen
any thread later. Follow-up questions are suggested under each answer, one tap away.

It is **not** a search engine UI, a billing dashboard, or an accounting tool. There is no results
list, no settings page, and **no money UI**. It answers, it cites, and it remembers. That's the
whole product.

**Name:** *Delphi* (the oracle you consult). Working directory and Docker folder name:
`delphi`. Rename freely — nothing else depends on the name.

---

## 2. Exa API — what we learned (research summary)

### 2.1 The engine: `POST https://api.exa.ai/answer`

This is the endpoint the app is built around. It performs an Exa search **and** generates an LLM
answer informed by the results — a direct answer for specific queries ("capital of France" →
"Paris") or a cited summary for open-ended ones. One request = search + synthesis + citations. No client-side web search anywhere, which matches
the requirement exactly.

**Auth:** `Authorization: Bearer $EXA_API_KEY` or `x-api-key: $EXA_API_KEY` header.
Key created at https://dashboard.exa.ai/api-keys.

**Request parameters (all we need):**

| Param | Type | Notes |
|---|---|---|
| `query` | string (required) | The natural-language question. |
| `stream` | boolean | `true` → server-sent events, tokens as they generate. We want this. |
| `text` | boolean | `true` → include full source text in citations. We keep `false` (citations only) by default to keep payloads lean; a `.env` flag can enable it. |
| `model` | enum | `exa` (default), `exa-pro`, `exa-research`, `exa-fast`. Set via `.env`. |
| `systemPrompt` | string | Behavior guidance. Set via `.env` (e.g. "Prefer official and primary sources; be concise; cite densely."). |
| `userLocation` | string | Two-letter ISO country code. Set via `.env` (default `TR`) so answers are region-aware. |
| `outputSchema` | JSON Schema | Structured output — used internally for follow-up suggestion generation (§6.3). |

**Non-streaming response shape:**

```jsonc
{
  "requestId": "b5947044c4b78efa9552a7c89b306d95",
  "answer": "…text…",
  "citations": [
    { "title": "…", "url": "…", "id": "…", "author": "…",
      "publishedDate": "2024-12-11T00:00:00Z", "favicon": "…", "image": "…", "text": "…" }
  ],
  "costDollars": { "total": 0.006, … }   // IGNORE — product rule: never store, never render
}
```

**Streaming shape (SSE, `data: <json>` lines, four chunk kinds):**
1. OpenAI-style deltas: `{ "choices": [{ "index": 0, "delta": { "content": "…" } }] }`
2. Citations chunk: `{ "citations": [ …same shape as above… ] }` (usually near the end)
3. Cost chunk: `{ "costDollars": { … }, "requestId": "…" }` — the relay keeps dropping the
   money fields (product rule), but this chunk is the only place a streamed request exposes
   its id: harvesting `requestId` from it is the sanctioned use (§11, R2-4).
4. Error chunk: `{ "tag": "ERROR", "payload": { "error": { "code": 429, "message": "…" }, "requestId": "…" } }`

**Error tags worth handling specially** (all arrive as proper HTTP codes on non-stream calls, or
as ERROR chunks mid-stream):
- `RATE_LIMIT_EXCEEDED` (429) → honor `Retry-After` / exponential backoff, max 2 retries, then
  show a soft "Exa is throttling us, try again in a moment" message
- `INVALID_API_KEY` (401) → startup-time check + in-app banner (see §8)
- `SERVICE_OVERLOADED` (503) → retry once

**Rate limits:** `/answer` is 10 QPS on the free/pay-as-you-go tiers — irrelevant for a
single-user app, but the backend still queues one in-flight question at a time (see §5.3).

### 2.2 Follow-ups — `/answer` is stateless

The endpoint takes a bare `query`; there is no conversation object. Two consequences, both solved
in §6.3: (a) follow-up context must be composed into the query server-side; (b) suggested
follow-up questions must be generated explicitly (one cheap structured call).

### 2.3 What we deliberately did *not* use

- **`/responses` (OpenAI Responses-compatible, model `exa-agent`)** — note: although the request
  said "responses endpoint," the linked doc (`/docs/reference/answer.md`) is the `/answer`
  endpoint, and that's the right tool here. Exa's `/responses` routes to their **Agent API**:
  asynchronous, multi-step deep-research runs with reasoning-effort levels. Great as a future
  "Deep Research" mode (§11), wrong as the default engine — slower, pricier, no simple
  token-streaming answer loop.
- **`/search`, `/contents`, Websets, Monitors, MCP** — all unnecessary for this app. `/answer`
  bundles search + content + synthesis. Keep the surface area tiny.
- **Billing/account APIs** — deliberately not part of Delphi. Account state is managed at
  dashboard.exa.ai, not in this GUI.

### 2.4 Search & reasoning modes — verified against the 2026-09-30 spec

The "reasoning levels" (auto / deep-lite / deep / deep-reasoning …) live on **`/search`**,
not `/answer`. `/answer`'s only effort knob is its `model` enum. Both are mode-picker
candidates for R2 (§11):

**`/answer` models (the current engine):** `exa-fast` → `exa` (default) → `exa-pro` →
`exa-research`, increasing depth and latency. All four stream the same chunk kinds, so a
mode picker over this enum is a request-body change plus UI — no relay changes.

**`/search` `type` (the reasoning ladder):** `instant` → `fast` → `auto` (default) →
`deep-lite` (lightweight research, synthesized results, ~4s consistent latency) → `deep`
(multi-step research with synthesis) → `deep-reasoning` (strongest reasoning for analysis
and decision-making). `additionalQueries` (1–10 query variants) only works on deep types.

**`/search` synthesis (new since this plan was written):** with `outputSchema`
(root `"text"` or `"object"`) the response carries a synthesized `output.content` plus
**field-level `grounding`** (per-field citations and `confidence: low|medium|high`). With
`stream: true` it emits a *different* chunk vocabulary: `text-delta`, `grounding`,
`results`, `stream-reset`, `done`, `error`, terminated by `data: [DONE]`. The `results`
chunk arrives before synthesis starts — source cards can render early in a Deep mode.
`stream-reset` means "discard accumulated synthesis and start over" — the relay must handle
it or a Deep mode will render ghost prose.

**Filters available on `/search` (R2-3 candidates):** `includeDomains` / `excludeDomains`
(hostname, hostname/path, or `*.host` wildcard; ≤1200 entries), `startPublishedDate` /
`endPublishedDate` (ISO 8601), `category` (`company | publication | news | personal site |
financial report | people`; note `company` and `people` reject date and `excludeDomains`
filters with 400), `numResults` (≤100), `moderation`, and `contents.*`: `text`
(maxCharacters / verbosity / section filters), `highlights`, `summary`, `extras`
(links / imageLinks / codeBlocks …), `maxAgeHours` freshness (0 = live fetch),
`snapshotAsOf` (point-in-time cache), `subpages`.

### 2.5 Deprecated or beta-gated — do not implement

Deprecated: `includeText` / `excludeText`, `context`, `livecrawl` (use `maxAgeHours`),
`crawledBeforeDate` (use `snapshotAsOf`), `startCrawlDate` / `endCrawlDate` (ignored by the
API), `highlights.numSentences` / `highlightsPerUrl`, and `resolvedSearchType` (may be an
empty string; never branch on it). Beta-gated behind the
`Exa-Beta: dynamic-highlights-2026-08-28` header: `highlights.verbosity` and
`highlights.dynamic` — skip until GA.

---

## 3. Architecture

**One container, one process, no build step.**

```
┌───────────────────────── delphi (Docker) ─────────────────────────┐
│                                                                   │
│  Node.js 22 (Fastify)                                             │
│  ├── serves static frontend (vanilla HTML/CSS/JS — no bundler)    │
│  ├── /api/*  → Exa /answer (server holds the API key)             │
│  ├── SSE relay: Exa stream → browser                              │
│  └── better-sqlite3 → ./data/delphi.db (threads, messages,        │
│       citations)                                                  │
│                                                                   │
│  volume: ./data   ·   .env file or docker environment vars        │
└───────────────────────────────────────────────────────────────────┘
        binds 127.0.0.1:8585  →  exposed via Tailscale only
```

**Why this shape:**
- **Single container** matches every other stack in `/opt/docker/` (Shareboard, Pathweaver,
  Lorebook-Studio…). No reverse proxy, no sidecars, no Redis. SQLite in a bind-mounted `./data`
  folder, exactly like Shareboard.
- **Vanilla frontend, no build step**: the app is one page. A bundler would be pure ceremony.
  Plain `<script type="module">`, hand-written CSS, zero npm deps in the frontend. This also keeps
  the Docker image ~150 MB and rebuilds instant.
- **Node over Python:** the rest of the self-built stack on this box is Node; one runtime to rule
  them all. (Fastify chosen over Express for built-in SSE friendliness and sane defaults;
  `better-sqlite3` over an ORM because the schema is five tables and we want sync simplicity.)
- **The API key never reaches the browser.** The frontend only ever talks to the local server.
  This matters even on a tailnet — keys in JS get scraped by every browser extension eventually.

---

## 4. Data model (SQLite)

```sql
threads(
  id          TEXT PRIMARY KEY,        -- nanoid
  title       TEXT NOT NULL,           -- auto: first 60 chars of first question
  created_at  TEXT NOT NULL,           -- ISO 8601
  updated_at  TEXT NOT NULL
);

messages(
  id          TEXT PRIMARY KEY,        -- nanoid
  thread_id   TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  role        TEXT NOT NULL,           -- 'question' | 'answer'
  content     TEXT NOT NULL,           -- markdown-ish answer text (answers), plain text (questions)
  request_id  TEXT,                    -- Exa requestId, for debugging
  model       TEXT,                    -- model used
  created_at  TEXT NOT NULL
);

citations(
  id           INTEGER PRIMARY KEY,
  message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL,       -- 1-based, position in the answer's citation list
  title        TEXT,
  url          TEXT NOT NULL,
  author       TEXT,
  published    TEXT,                   -- publishedDate, normalized to YYYY-MM-DD
  favicon      TEXT,
  snippet      TEXT                    -- first ~200 chars of citation text, if present
);

```

No cost, balance, or spend fields. Do not reintroduce money counters to the schema.

---

## 5. Backend design

### 5.1 Routes

| Route | Method | Purpose |
|---|---|---|
| `/` | GET | The app (single HTML page). |
| `/api/threads` | GET | List threads (sidebar): id, title, updated_at, message count. |
| `/api/threads/:id` | GET | Full thread: messages + citations (for reopening history). |
| `/api/threads/:id` | DELETE | Delete thread (and children, cascade). |
| `/api/threads/:id/messages` | POST | **Ask.** Body: `{ "question": "…" }`. Returns SSE stream. |
| `/api/ask` | POST | **Ask, non-streaming (agent API).** Body: `{ "question": "…", "threadId": "…" }` — `threadId` omitted for a new thread, passed for a follow-up. Returns one JSON: answer, citations, follow-ups, and the `askFollowUp` link. Shares the single in-flight stream with the UI (409 BUSY). |
| `/api/status` | GET | Key validity and version only (no financial data). |
| `/api/health` | GET | Liveness for Docker healthcheck (checks DB writable + key present). |

That's all. No settings route, no auth route — Tailscale *is* the auth layer.

### 5.2 The ask flow (server-side)

1. Receive question. Create/reuse thread; insert `question` message.
2. If the thread has prior Q/A pairs, compose an enriched query (§6.3).
3. Build the Exa request: `query`, `stream: true`, `model`, `systemPrompt`, `userLocation` from
   config; `text: INCLUDE_SOURCE_TEXT`.
4. `fetch('https://api.exa.ai/answer', …)` and relay the upstream SSE to the client **verbatim but
   normalized** — we re-emit our own event types so the frontend never parses Exa's raw shapes:
   - `event: delta` → `{ "text": "…" }`
   - `event: citations` → `{ "items": [ …cards… ] }`
   - upstream cost chunks are consumed and dropped: `requestId` harvested, money fields
     discarded (product rule)
   - `event: done` → `{ "messageId": "…" }` (after DB write completes)
   - `event: error` → `{ "code": 402, "tag": "NO_MORE_CREDITS", "message": "…" }`
5. As chunks arrive, accumulate answer text; on the `citations` chunk, persist citation rows.
   When the stream ends, insert the `answer` message + citations, update thread
   `updated_at`/title, and emit `done`.
6. If `FOLLOWUP_SUGGESTIONS=true`, fire the follow-up generator after the answer as a final
   `event: followups` → `{ "items": ["…", "…", "…"] }`. Cost is never stored or displayed.

**Crash-safety:** if the server dies mid-stream, the client shows the partial answer with a
"stream interrupted" note; on reload the thread shows whatever was persisted. Answers are written
atomically at stream end (single transaction), so no half-rows.

### 5.3 Concurrency guard

A single in-memory mutex: one Exa question in flight at a time. A second question while one is
streaming gets an immediate gentle 409 → frontend shows "one question at a time" (and disables
the ask button while streaming anyway). Single user, no queue complexity, no accidental spend.

### 5.4 Startup validation

On boot: check `EXA_API_KEY` present (fail fast with a loud log line if not — container will
still start so you can read the error in logs, but `/api/health` reports unhealthy). Optionally
(`KEY_CHECK_ON_START=true`) fire a 1-token-cheap validation… actually Exa has no free "ping"
endpoint, so instead: mark the key "unverified" until the first real question succeeds or fails
with `INVALID_API_KEY`.

---

## 6. Frontend design

### 6.1 Layout

```
┌──────────┬─────────────────────────────────────────────┐
│          │                                             │
│ sidebar  │              conversation                   │
│ (past    │   ┌─────────────────────────────────────┐   │
│  threads,│   │ Q: What changed in EU AI Act …      │   │
│  newest  │   │ A: ▍streaming answer text with [1]  │   │
│  first,  │   │    clickable markers …              │   │
│  search  │   │    [source cards row: ① ② ③ ④]     │   │
│  box,    │   │    $0.006 · exa · 4 sources         │   │
│  delete  │   │    ➜ suggested follow-ups (chips)    │   │
│  on hover│   └─────────────────────────────────────┘   │
│  )       │                                             │
│          │   ┌─────────────────────────────────────┐   │
│ ──────── │   │  ask box (auto-growing textarea)    │   │
│          │   └─────────────────────────────────────┘   │
└──────────┴─────────────────────────────────────────────┘
```

- **Desktop:** fixed 300px sidebar, conversation column max-width ~760px centered in the
  remaining space (Perplexity/Kagi-style reading measure — long lines are ugly).
- **Mobile (<768px):** sidebar becomes a slide-in drawer with a hamburger; ask box docks to the
  bottom; source cards become a horizontal scroll row.
- **Empty state (the home screen):** one large, centered question box is the primary interface.
  It is clearly a form (parchment panel, focus ring, visible send button), uses the placeholder
  **"Ask anything"**, and starts roughly 3–4 text rows tall. Above it sit only the small oracle
  mark and "Delphi" wordmark; below it only the keyboard hint. **No example-question chips, no
  feature tour, no sidebar footer, and no money information.** After submission, this box moves
  to the bottom composer while the conversation appears above it.
- **New question from anywhere:** the "Delphi" wordmark at the sidebar top is the new-thread
  button (like Perplexity's logo). Also `Ctrl/Cmd-K`.

### 6.2 The look — sepia, faded pastel, light-only

No dark mode. Not hidden, not optional — absent. `@media (prefers-color-scheme: dark)` is
deliberately ignored; the palette is the identity.

**Palette (draft, to be tuned during implementation):**

| Role | Color | Note |
|---|---|---|
| Background | `#F7F1E5` | warm cream paper |
| Panel / cards | `#FDFAF3` | slightly lifted cream |
| Sidebar wash | `#EFE7D6` | one step deeper sepia |
| Text primary | `#4A3B2E` | dark sepia ink |
| Text secondary | `#8A7660` | faded ink |
| Accent (links, active) | `#A2543F` | faded terracotta |
| Citation chip bg | `#E9DDC9` | parchment chip |
| Focus/accent | `#7A8B6F` | dusty sage |
| Warning (rate limit etc.) | `#B08968` | muted caramel |
| Thread hover | `#EAE0CC` | |
| Focus ring | `#C89B7B` | soft, 2px |

Rules: no pure black anywhere (darkest is the sepia ink), no saturated hues, generous whitespace,
1px `#E3D9C6` borders instead of shadows, and shadows — where unavoidable (drawer, dropdown) —
kept as faint warm `rgba(74,59,46,0.08)`.

**Typography:**
- Display/wordmark/questions: **Fraunces** (self-hosted woff2, variable, optical sizing — has
  exactly the right old-book warmth without being a costume).
- Body/answers: **Literata** or **Source Serif 4** — comfortable serif reading at 17px/1.65.
  (Answers are prose; prose deserves a serif. UI chrome can fall back to the system sans for
  tiny labels.)
- Code/URLs/monospace bits: system mono at 0.9em.
- Self-host the fonts in the container (privacy: no Google Fonts calls from a tailnet-only app).

**Texture (one subtle signature touch):** a very faint paper-grain SVG noise overlay at ~3%
opacity on the background, plus the citation chips getting a slight "torn edge" asymmetric
border-radius. Enough to feel crafted, invisible enough to stay minimal.

**Motion:** answers fade in line-by-line as tokens arrive (opacity only, cheap); source cards
stagger in; nothing bounces, nothing slides more than 150ms. `prefers-reduced-motion` respected.

### 6.2 Conversations & follow-ups

**Context composition for follow-up questions.** When a thread already has Q/A pairs and the user
asks something short ("what about Germany?"), the backend builds the Exa query as:

```
[Conversation context]
Previous question: <q1, truncated to 500 chars>
Previous answer: <a1, truncated to 1500 chars>

[Follow-up question]
what about Germany?
```

Truncation keeps request size bounded and avoids dumping the whole thread into every call. The `systemPrompt`
from `.env` can additionally instruct Exa to resolve pronouns against the context.

**Suggested follow-ups.** After `done`, if enabled, one extra `/answer` call:

```jsonc
{
  "model": "exa-fast",
  "query": "Given this question and answer, what are the 3 most natural follow-up questions a curious reader would ask? Reply only with the questions.\n\nQ: …\nA: …(truncated)",
  "outputSchema": {
    "type": "object",
    "properties": { "followUps": { "type": "array", "items": { "type": "string" } } },
    "required": ["followUps"]
  }
}
```

Rendered as three ghost chips under the answer; tapping one fills the ask box (editable — never
auto-submits, the user stays in control) and Enter asks it. If the call fails, the chips simply
don't appear — never an error for a nice-to-have.

### 6.4 Citations, clickable

- The answer text arrives as plain prose that *usually* contains `[1]`-style markers. Frontend
  post-processes on render: regex `\[(\d{1,2})\]` → a `<sup class="cite" data-n="$1">` chip.
  Chip click → smooth-scrolls to / opens the matching source card (and on mobile, flashes it).
- **Source cards:** one row under the answer, each card shows favicon (from Exa's `favicon` field,
  with a fallback to a first-letter monogram tile in the accent color), title (2-line clamp),
  domain, and `published` date as "Dec 2024". Whole card is an `<a target="_blank" rel="noopener">`.
- Cards beyond the first four collapse into a `+3 more sources` expander.
- **In history view** (reopened thread) everything renders identically from SQLite — including
  the inline markers, since citations and ordinals are persisted.

### 6.5 No money UI

- There is **no** per-answer dollar badge, thread total, sidebar footer, popover, balance estimate,
  or exhausted-ledger state.
- `/api/status` does not expose financial fields. Exa account and billing issues are handled in
  dashboard.exa.ai.
- If Exa returns an account/billing error, show only a generic warm error card: "Exa could not
  complete this request. Check your Exa account and try again." No balance, credit, or top-up
  instructions in the GUI.

### 6.6 Interaction details

- `/` focuses the ask box; `Enter` asks (Shift+Enter = newline); `Esc` stops the stream
  (client aborts; server aborts the upstream fetch — partial answer is *not* saved as a message,
  but the question is, marked "interrupted").
- Ask button morphs into a stop button while streaming (terracotta square-in-circle, like a
  cassette player — the one playful flourish).
- Copy button on each answer (copies clean markdown with a numbered source list appended).
- Thread delete: hover trash icon → inline "delete? yes / no" confirmation, no modal.
- Sidebar search box filters threads by title/question text (client-side; there will be hundreds
  of threads at most).
- Sidebar threads show: title and relative timestamp. Grouped by
  Today / Yesterday / This week / Older. No cost figures.

---

## 7. Configuration — everything in `.env`

No settings UI, no config endpoint. One `.env`, fully overridable by Docker `environment:` entries
(same names — `env_file:` + pass-through so both styles work, per the requirement).

```bash
# ── required ─────────────────────────────────────────────
EXA_API_KEY=            # from dashboard.exa.ai/api-keys

# ── Exa behavior ─────────────────────────────────────────
EXA_MODEL=exa           # exa | exa-fast | exa-pro | exa-research
SYSTEM_PROMPT=          # e.g. "Prefer primary and official sources. Be concise and precise. Always cite."
USER_LOCATION=TR        # ISO 3166-1 alpha-2
INCLUDE_SOURCE_TEXT=false   # citation full text (bigger payload, enables snippets)

# ── follow-ups ───────────────────────────────────────────
FOLLOWUP_SUGGESTIONS=true   # false kills the extra call entirely
FOLLOWUP_MODEL=exa-fast     # cheap generator for suggestions

# ── round 2 (specified in §11, not implemented yet) ──────
# EXA_DEFAULT_MODE, EXA_DEEP_TYPE, EXA_DEEP_TIMEOUT
# (register any new key in KNOWN_KEYS in src/lib/config.js or startup warns it as a typo)

# ── server ───────────────────────────────────────────────
PORT=8585
DATA_DIR=/app/data         # inside container; maps to ./data on host
TZ=Europe/Istanbul
```

Validation at startup: unknown keys are warned (typo protection) and `EXA_MODEL` is checked against
the enum. No balance-related variables exist.

---

## 8. Error handling matrix

| Situation | User sees |
|---|---|
| 401 `INVALID_API_KEY` | Warm banner: "API key rejected — fix EXA_API_KEY in .env and restart." |
| Exa account/billing errors (402, etc.) | Generic card: "Exa could not complete this request. Check your Exa account and try again." |
| 429 `RATE_LIMIT_EXCEEDED` | Auto-retry ×2 with backoff; then "Exa is throttling — try again in a minute." |
| 503 overloaded | One silent retry; then soft error card with the question preserved in the ask box. |
| Network fail (Exa unreachable) | "Couldn't reach Exa" card; question stays in the input, one click to retry. |
| SSE ERROR chunk mid-stream | Partial answer kept + inline error note at the cut point. |
| Server restart mid-stream | On reload: question shown, answer marked "interrupted". |
| DB write failure | 500 + log; stream already shown to user is not lost visually. |

All errors render as *cards inside the conversation flow*, never as browser alerts, never as
toasts that vanish before you read them.

---

## 9. Docker & Tailscale deployment

Follows the exact `/opt/docker/<name>/` convention of the existing stacks (Shareboard pattern).

```
/opt/docker/delphi/
├── docker-compose.yml
├── Dockerfile
├── .env                # chmod 600; git-ignored if a repo appears later
├── src/
│   ├── server.js       # Fastify app, routes, SSE relay
│   ├── exa.js          # Exa client: ask(), followups()
│   ├── db.js           # schema and queries
│   └── public/
│       ├── index.html
│       ├── app.js      # frontend logic (fetch-stream SSE consumption)
│       ├── styles.css
│       └── fonts/      # Fraunces + Literata woff2, self-hosted
└── data/               # bind mount → SQLite + nothing else
```

**docker-compose.yml (sketch):**

```yaml
services:
  delphi:
    build: .
    container_name: Delphi
    ports:
      - 127.0.0.1:8585:8585      # localhost-only, like every other stack here
    volumes:
      - ./data:/app/data
    env_file:
      - .env                      # style 1: file
    environment:                  # style 2: inline overrides — both supported
      - TZ=Europe/Istanbul
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8585/api/health"]
      interval: 30s
```

**Dockerfile:** `node:22-alpine` → `npm ci --omit=dev` (only `fastify` + `better-sqlite3` +
`nanoid`; sqlite native build needs `python3/make/g++` in a build stage, runtime stays slim) →
non-root `node` user → `CMD ["node","src/server.js"]`. Multi-stage, final image ~150 MB.

**Tailscale exposure — two supported options, pick at install time:**

1. **`tailscale serve` (recommended):** on the pi:
   `tailscale serve --bg --set-path / http://127.0.0.1:8585`
   → every tailnet device gets `https://delphi.<tailnet>.ts.net` with automatic TLS, works on
   phone (reno15) and both Windows boxes, no port fiddling. Matches the localhost-only binding
   convention already used by all ~25 containers.
2. **Direct tailnet binding:** change the port mapping to `100.124.124.101:8585:8585` — plain
   HTTP but zero extra moving parts. Fine for a trust-the-tailnet single user.

Either way: no port is ever published beyond loopback/tailnet; the app has no auth of its own and
doesn't need one (tailnet identity is the auth). If a shared tailnet ever becomes a concern, a
v2 can add a single `ACCESS_TOKEN` env check — one line of middleware, kept out of v1 to honor
"no clutter."

**Ops notes:** data backup rides the existing nightly Backup.sh (it zips `/opt/docker` stacks);
restore = copy folder back + `docker compose up -d`. Log format kept one-line-JSON for easy
`docker logs` reading. Update flow: edit files → `docker compose up -d --build`.

---

## 10. Build order (milestones)

**M1–M8 all shipped 2026-09-30**, together with the post-plan rounds in §13. Keep the same
discipline for R2 (§11): every R2 item is independently shippable and testable with `curl`
plus the browser before the next one starts.

1. **M1 — Walking skeleton:** Dockerfile + compose + Fastify serving the static page + `/api/health`
   + SQLite schema + empty state UI. Container up over `tailscale serve`. *No Exa yet.*
2. **M2 — One question works:** `/api/threads/:id/messages` POST → Exa non-streaming call → answer
   + citations persisted and rendered (no streaming, no chips). Validate the whole data path.
3. **M3 — Streaming:** switch to `stream:true`, SSE relay, token-by-token render, stop button,
   interrupted-answer handling. *This is where it starts feeling alive.*
4. **M4 — Citations & polish:** inline `[n]` markers → chips, source cards, expander, favicons,
   copy button, typography + full palette pass.
5. **M5 — Memory:** sidebar (list/reopen/delete/search, date grouping), thread titles, context
   composition for follow-ups.
6. **M6 — Follow-up suggestions:** outputSchema call and chips.
7. **M7 — Home-screen GUI pass:** large centered question box, no examples, no money UI.
8. **M8 — Hardening & mobile:** error matrix end-to-end, responsive drawer, keyboard shortcuts,
   `prefers-reduced-motion`, favicon/OG title, final sepia tuning.

Each milestone is independently shippable and testable with `curl` + the browser. M2 is the
natural "did I understand the API" checkpoint.

**Testing approach:** a tiny `test/` folder with node's built-in test runner — DB layer unit
tests, SSE relay tested against a scripted fake Exa server (so tests cost $0), and one manual
smoke script (`smoke.sh`) that asks one real question for ~half a cent when you want an
end-to-end check.

---

## 11. Round 2 — search & reasoning modes (the next round)

v1 answers every question with `/answer` at the single `.env`-chosen model. R2 exposes the
API's depth ladder (§2.4) without breaking the one-box interface or the no-clutter rule.

### R2-1 — Mode picker over `/answer` models (ship first)

One row of ghost chips beside the composer: **Fast · Standard · Pro · Research**, mapping to
`exa-fast | exa | exa-pro | exa-research`. Default comes from a new `EXA_DEFAULT_MODE`
(`EXA_MODEL` keeps working as its alias). The per-question choice needs no schema work:
`messages.model` already persists it, so reopened threads can badge the mode for free.
No relay changes — all four models speak the same chunk kinds. Acceptance: the chip row
disables while streaming; the `.answer-meta` prefix shows the chosen mode instead of the
hardcoded `exa ·`.

### R2-2 — Deep mode via `/search` synthesis (the reasoning ladder)

A fifth chip, **Deep**, switches that one question to `POST /search` with
`type: deep-reasoning` (tunable down via `EXA_DEEP_TYPE`, e.g. `deep-lite`), `stream: true`,
`outputSchema: { "type": "text" }`. Relay mapping onto the existing event vocabulary so the
frontend never learns a second chunk language: `results` → `event: citations` (cards render
before prose starts), `text-delta` → `event: delta`, `grounding` → confidence stored per
citation and rendered as a faint sage dot on the card (never as prose, never as a score
list), `stream-reset` → clear the accumulated answer and restart the node, `done` / `error`
→ current paths. Persist `messages.model` as e.g. `search:deep-reasoning` so history knows
which engine produced a turn. Latency: deep-lite ≈ 4s, deep/deep-reasoning can run minutes —
the upstream timeout becomes per-mode (`EXA_DEEP_TIMEOUT`, default 240s) and the stop button
must abort deep streams too.

### R2-3 — Per-question focus filters

A collapsible "focus" row under the composer (collapsed by default; open/closed state in
`localStorage`): domain include/exclude as a comma list, plus an optional published-after
date. Maps to `includeDomains` / `excludeDomains` / `startPublishedDate`. `/answer` does not
accept these, so whenever any filter is set the question routes through the R2-2 `/search`
synthesis path with `type: auto` — one engine switch, no second answer renderer. Gate the
known-bad combos client-side (`category` company/people + date or exclude filters = 400) if
categories are ever added.

### R2-4 — requestId for debugging

Harvest `requestId` from the stream cost chunk (and from non-stream responses) into
`messages.request_id`, which is currently always NULL. Take the id, drop the `costDollars`
that sits next to it; log-only, never rendered.

### Parked (still out of scope)

- **Agent Deep Research** via `/responses` (`exa-agent`, reasoning effort): async job + poll,
  "researching…" thread. Revisit only if R2-2's streamed deep modes feel too shallow.
- **Monitors integration** — "watch this topic" and get a new thread when Exa's scheduled
  search finds changes.
- **Markdown export** of a thread (trivial — data's already there).
- **`ACCESS_TOKEN` guard** if the tailnet ever grows guests.
- **Full-text search** over past answers (SQLite FTS5 — one afternoon, when the thread count
  justifies it).
- **Category search** (`news`, `publication`, `people`, …) and `contents.highlights` snippets
  on source cards.

---

## 12. Risks & honest caveats

- **Citation markers are not contractually guaranteed.** Exa answers *usually* contain `[n]`
  markers, but the format is model behavior, not API spec. Mitigation: the renderer treats
  markers as optional — if absent, source cards still render standalone; nothing breaks, it just
  looks less Perplexity. (A `systemPrompt` nudge like "cite sources inline using [n] markers
  matching the source list" improves the odds — include it in the default prompt.)
- **Money UI must not return.** Earlier versions tried local ledgers and balance estimates, but
  they did not match Exa's authoritative account state. The GUI now deliberately excludes all
  budget/credit/balance/spend concepts.
- **Streaming chunk shapes** (OpenAI-style deltas) could drift. The SSE relay normalizes at the
  boundary (§5.2) precisely so a change on Exa's side is a one-file fix.
- **`better-sqlite3` native build** occasionally breaks on new Node majors — pin the Node
  version in the Dockerfile (done) and upgrades become deliberate.
- **Single-flight mutex** means a hung Exa request blocks the next question; mitigate with a
  90s server-side timeout on the upstream fetch.
- **Deep-mode latency vs the mutex:** a minutes-long deep question holds the single-flight
  lock; the per-mode timeout (R2-2) and the stop button are the only releases. Do not add a
  queue to "fix" this — one question at a time is the product.
- **Two engines, one renderer:** `/search` synthesis chunks differ from `/answer` chunks and
  `stream-reset` can invalidate already-rendered prose. Keep the normalization boundary in
  `exa.js`; if the frontend ever needs to know which engine answered, the design has leaked.
- **Mode-picker clutter:** four or five ghost chips in one row is the ceiling. If a popover,
  dropdown, or settings-style surface ever feels necessary, the mode idea has failed the
  no-clutter rule — cut it instead of building it.

---

## 13. Shipped after the plan (2026-09-30)

- **Design detail passes** — ghost-chip styling for follow-ups and the source toggle;
  numbered citation tiles (1, 2, 3…) replacing first-letter monograms; cite chips as real
  external links (`target=_blank`, rewired to citation URLs when the citations chunk lands —
  this also fixed a 0-based ordinal bug that mis-anchored `#source-N`); domain + date on one
  card footer line with the duplicated-domain case suppressed; symmetric composer paddings;
  sepia scrollbars; follow-up chips de-indented to the column edge; `scrollbar-gutter` so the
  centered column and the composer stay aligned; and the `min-height: 0` grid fix without
  which tall threads could not scroll at all.
- **PWA** — `manifest.webmanifest` (served by an explicit route for the correct MIME),
  generated oracle-mark icons (192 / 512 / 180 apple-touch, maskable entry), `sw.js` shell
  cache (`delphi-shell-v1` — bump the name when shell assets change; `/api/*` and non-GET
  requests are never intercepted), iOS home-screen meta tags.
- **Search-engine integration** — `/opensearch.xml` generated from the request host so any
  origin works; its template targets `/?ask={searchTerms}`, which auto-submits on boot,
  while `?q=` remains prefill-only.
- **Keyboard** — the `/` shortcut now ignores any focused INPUT/TEXTAREA (it used to swallow
  slashes typed in the home ask box).
- **Repo layout** — the live stack builds from `/opt/docker/delphi` (compose file and the
  bind-mounted `./data` SQLite); this working copy is the editing surface. Sync `src/`
  across, then `docker compose up -d --build` there. The `test/` suite was removed from both
  copies on 2026-09-30; if tests matter again, rewrite them with `node:test` against a
  scripted fake-Exa SSE server (the pattern described in §10's testing approach), never
  against api.exa.ai.

---

*Plan written 2026-09-28. Research sources: exa.ai/docs/reference/answer.md (endpoint, schemas,
SSE, error tags), 
exa.ai/docs/reference/openai-sdk.md (the /responses vs /answer clarification),
 Deployment conventions matched to the live `/opt/docker/` stacks and
Tailscale state on the pi.*

*Re-researched 2026-09-30 against the live OpenAPI spec (`exa-spec.yaml` v2.0.0 via
exa.ai/docs/reference/answer.md and /search.md): the model enum, the `/search` type ladder,
synthesis grounding, the cost chunk, and the deprecation list in §2.5 are current as of that
date.*
